use std::{os::raw::c_int, ptr::null};

use x11_dl::{keysym, xlib, xtest};

use crate::{check_target, Chord, Refusal};

struct Display<'a> {
    x: &'a xlib::Xlib,
    ptr: *mut xlib::Display,
}

impl Display<'_> {
    fn focus(&self) -> xlib::Window {
        let (mut window, mut revert) = (0, 0);
        unsafe { (self.x.XGetInputFocus)(self.ptr, &mut window, &mut revert) };
        window
    }

    fn modifiers_held(&self, window: xlib::Window) -> bool {
        let (mut root, mut child, mut mask) = (0, 0, 0);
        let (mut root_x, mut root_y, mut x, mut y) = (0, 0, 0, 0);
        unsafe {
            (self.x.XQueryPointer)(
                self.ptr,
                window,
                &mut root,
                &mut child,
                &mut root_x,
                &mut root_y,
                &mut x,
                &mut y,
                &mut mask,
            )
        };
        mask & (xlib::ShiftMask | xlib::ControlMask | xlib::Mod1Mask | xlib::Mod4Mask) != 0
    }
}

impl Drop for Display<'_> {
    fn drop(&mut self) {
        unsafe { (self.x.XCloseDisplay)(self.ptr) };
    }
}

pub fn press(chord: Chord, expected: Option<&str>) -> Result<String, Refusal> {
    if std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
        || std::env::var("XDG_SESSION_TYPE")
            .is_ok_and(|value| value.eq_ignore_ascii_case("wayland"))
    {
        return Err(Refusal::Wayland);
    }
    let x = xlib::Xlib::open().map_err(|_| Refusal::InputUnavailable)?;
    let test = xtest::Xf86vmode::open().map_err(|_| Refusal::InputUnavailable)?;
    let ptr = unsafe { (x.XOpenDisplay)(null()) };
    if ptr.is_null() {
        return Err(Refusal::InputUnavailable);
    }
    let display = Display { x: &x, ptr };
    let (mut event, mut error, mut major, mut minor) = (0, 0, 0, 0);
    if unsafe { (test.XTestQueryExtension)(ptr, &mut event, &mut error, &mut major, &mut minor) }
        == 0
    {
        return Err(Refusal::InputUnavailable);
    }
    let window = display.focus();
    // 0 is None and 1 is PointerRoot. Neither identifies an undo target.
    if window <= 1 {
        return Err(Refusal::NoTarget);
    }
    let target = window.to_string();
    check_target(&target, expected)?;
    if display.modifiers_held(window) {
        return Err(Refusal::ModifiersHeld);
    }
    let symbol = match chord {
        Chord::Paste => keysym::XK_v,
        Chord::Undo => keysym::XK_z,
    };
    let ctrl = unsafe { (x.XKeysymToKeycode)(ptr, keysym::XK_Control_L.into()) };
    let key = unsafe { (x.XKeysymToKeycode)(ptr, symbol.into()) };
    if ctrl == 0 || key == 0 {
        return Err(Refusal::InputUnavailable);
    }
    if display.focus() != window {
        return Err(Refusal::TargetChanged);
    }
    let mut all_sent = true;
    for (code, down) in [(ctrl, true), (key, true), (key, false), (ctrl, false)] {
        all_sent &=
            unsafe { (test.XTestFakeKeyEvent)(ptr, code.into(), c_int::from(down), 0) } != 0;
    }
    unsafe { (x.XSync)(ptr, 0) };
    if !all_sent {
        return Err(Refusal::InputUnavailable);
    }
    Ok(target)
}
