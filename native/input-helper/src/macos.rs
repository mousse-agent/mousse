use std::{
    ffi::{c_char, c_void, CStr},
    ptr::null,
};

use objc2::rc::autoreleasepool;
use objc2_app_kit::NSWorkspace;

use crate::{check_target, Chord, Refusal};

const SESSION_EVENT_TAP: u32 = 1;
const COMMAND: u64 = 1 << 20;
const MODIFIERS: u64 = COMMAND | (1 << 17) | (1 << 18) | (1 << 19);
const ON_SCREEN_WINDOWS: u32 = 1;
const UTF8: u32 = 0x0800_0100;
const CF_NUMBER_SINT64: isize = 4;
const AX_POINT: u32 = 1;
const AX_SIZE: u32 = 2;

#[repr(C)]
#[derive(Default, PartialEq)]
struct Bounds {
    origin: [f64; 2],
    size: [f64; 2],
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightPostEventAccess() -> bool;
    fn CGEventSourceFlagsState(state_id: i32) -> u64;
    fn CGEventCreateKeyboardEvent(source: *const c_void, key: u16, down: bool) -> *mut c_void;
    fn CGEventSetFlags(event: *mut c_void, flags: u64);
    fn CGEventPost(tap: u32, event: *mut c_void);
    fn CGWindowListCopyWindowInfo(options: u32, relative_to: u32) -> *const c_void;
    fn CGRectMakeWithDictionaryRepresentation(dict: *const c_void, bounds: *mut Bounds) -> bool;
    static kCGWindowOwnerPID: *const c_void;
    static kCGWindowNumber: *const c_void;
    static kCGWindowBounds: *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: *const c_void);
    fn CFStringCreateWithCString(
        allocator: *const c_void,
        string: *const c_char,
        encoding: u32,
    ) -> *const c_void;
    fn CFArrayGetCount(array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
    fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
    fn CFNumberGetValue(number: *const c_void, kind: isize, value: *mut i64) -> u8;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> *const c_void;
    fn AXUIElementCopyAttributeValue(
        element: *const c_void,
        attribute: *const c_void,
        value: *mut *const c_void,
    ) -> i32;
    fn AXValueGetValue(value: *const c_void, kind: u32, output: *mut c_void) -> u8;
}

struct CfValue(*const c_void);

impl CfValue {
    fn owned(value: *const c_void) -> Option<Self> {
        if value.is_null() {
            return None;
        }
        Some(Self(value))
    }
}

impl Drop for CfValue {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) };
    }
}

fn ax_attribute(element: &CfValue, name: &CStr) -> Option<CfValue> {
    let name = CfValue::owned(unsafe { CFStringCreateWithCString(null(), name.as_ptr(), UTF8) })?;
    let mut value = null();
    if unsafe { AXUIElementCopyAttributeValue(element.0, name.0, &mut value) } != 0 {
        return None;
    }
    CfValue::owned(value)
}

fn focused_bounds(pid: i32) -> Option<Bounds> {
    let app = CfValue::owned(unsafe { AXUIElementCreateApplication(pid) })?;
    let window = ax_attribute(&app, c"AXFocusedWindow")?;
    let position = ax_attribute(&window, c"AXPosition")?;
    let size = ax_attribute(&window, c"AXSize")?;
    let mut bounds = Bounds::default();
    if unsafe { AXValueGetValue(position.0, AX_POINT, bounds.origin.as_mut_ptr().cast()) } == 0
        || unsafe { AXValueGetValue(size.0, AX_SIZE, bounds.size.as_mut_ptr().cast()) } == 0
    {
        return None;
    }
    Some(bounds)
}

fn window_number_property(dict: *const c_void, key: *const c_void) -> Option<i64> {
    let number = unsafe { CFDictionaryGetValue(dict, key) };
    let mut value = 0;
    if number.is_null() || unsafe { CFNumberGetValue(number, CF_NUMBER_SINT64, &mut value) } == 0 {
        return None;
    }
    Some(value)
}

fn focused_window_id(pid: i32) -> Option<i64> {
    let focused = focused_bounds(pid)?;
    let windows = CfValue::owned(unsafe { CGWindowListCopyWindowInfo(ON_SCREEN_WINDOWS, 0) })?;
    let mut match_id = None;
    // Accessibility identifies the focused window. Its bounds locate the window-server ID
    // without relying on a private AX API or window titles. Refuse ambiguous matches.
    for i in 0..unsafe { CFArrayGetCount(windows.0) } {
        let window = unsafe { CFArrayGetValueAtIndex(windows.0, i) };
        if window_number_property(window, unsafe { kCGWindowOwnerPID }) != Some(i64::from(pid)) {
            continue;
        }
        let bounds_data = unsafe { CFDictionaryGetValue(window, kCGWindowBounds) };
        let mut bounds = Bounds::default();
        if bounds_data.is_null()
            || !unsafe { CGRectMakeWithDictionaryRepresentation(bounds_data, &mut bounds) }
            || bounds != focused
        {
            continue;
        }
        if match_id.is_some() {
            return None;
        }
        match_id = Some(window_number_property(window, unsafe { kCGWindowNumber })?);
    }
    match_id
}

struct KeyEvent(*mut c_void);

impl KeyEvent {
    fn new(key: u16, down: bool) -> Result<Self, Refusal> {
        let event = unsafe { CGEventCreateKeyboardEvent(null(), key, down) };
        if event.is_null() {
            return Err(Refusal::InputUnavailable);
        }
        unsafe { CGEventSetFlags(event, COMMAND) };
        Ok(Self(event))
    }
}

impl Drop for KeyEvent {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) };
    }
}

fn front_pid() -> Option<i32> {
    autoreleasepool(|_| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map(|app| app.processIdentifier())
            .filter(|pid| *pid > 0)
    })
}

fn front_target() -> Option<(i32, i64)> {
    let pid = front_pid()?;
    let window = focused_window_id(pid)?;
    (front_pid() == Some(pid)).then_some((pid, window))
}

pub fn press(chord: Chord, expected: Option<&str>) -> Result<String, Refusal> {
    if !unsafe { CGPreflightPostEventAccess() } {
        return Err(Refusal::Accessibility);
    }
    let (pid, window) = front_target().ok_or(Refusal::NoTarget)?;
    let target = format!("{pid}:{window}");
    check_target(&target, expected)?;
    // State 1 reads the hardware modifier keys, independently of posted events.
    if unsafe { CGEventSourceFlagsState(1) } & MODIFIERS != 0 {
        return Err(Refusal::ModifiersHeld);
    }
    let key = match chord {
        Chord::Paste => 0x09, // kVK_ANSI_V
        Chord::Undo => 0x06,  // kVK_ANSI_Z
    };
    let down = KeyEvent::new(key, true)?;
    let up = KeyEvent::new(key, false)?;
    if front_target() != Some((pid, window)) {
        return Err(Refusal::TargetChanged);
    }
    unsafe {
        CGEventPost(SESSION_EVENT_TAP, down.0);
        CGEventPost(SESSION_EVENT_TAP, up.0);
    }
    Ok(target)
}
