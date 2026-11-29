use std::{ffi::c_void, ptr::null};

use objc2::rc::autoreleasepool;
use objc2_app_kit::NSWorkspace;

use crate::{check_target, Chord, Refusal};

const SESSION_EVENT_TAP: u32 = 1;
const COMMAND: u64 = 1 << 20;
const MODIFIERS: u64 = COMMAND | (1 << 17) | (1 << 18) | (1 << 19);

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightPostEventAccess() -> bool;
    fn CGEventSourceFlagsState(state_id: i32) -> u64;
    fn CGEventCreateKeyboardEvent(source: *const c_void, key: u16, down: bool) -> *mut c_void;
    fn CGEventSetFlags(event: *mut c_void, flags: u64);
    fn CGEventPost(tap: u32, event: *mut c_void);
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: *const c_void);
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

pub fn press(chord: Chord, expected: Option<&str>) -> Result<String, Refusal> {
    if !unsafe { CGPreflightPostEventAccess() } {
        return Err(Refusal::Accessibility);
    }
    let pid = front_pid().ok_or(Refusal::NoTarget)?;
    let target = pid.to_string();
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
    if front_pid() != Some(pid) {
        return Err(Refusal::TargetChanged);
    }
    unsafe {
        CGEventPost(SESSION_EVENT_TAP, down.0);
        CGEventPost(SESSION_EVENT_TAP, up.0);
    }
    Ok(target)
}
