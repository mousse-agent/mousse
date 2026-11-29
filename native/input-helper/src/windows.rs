use std::{mem::size_of, ptr::null_mut};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, HWND},
    Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY},
    System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
            KEYEVENTF_KEYUP, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VK_V, VK_Z,
        },
        WindowsAndMessaging::{
            GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
        },
    },
};

use crate::{check_target, Chord, Refusal};

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn is_elevated(process: HANDLE) -> Option<bool> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let token = Handle(token);
    let mut elevation = TOKEN_ELEVATION::default();
    let mut length = 0;
    let ok = unsafe {
        GetTokenInformation(
            token.0,
            TokenElevation,
            (&mut elevation as *mut TOKEN_ELEVATION).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut length,
        )
    };
    (ok != 0).then_some(elevation.TokenIsElevated != 0)
}

fn target_is_elevated(pid: u32) -> bool {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return false;
    }
    let process = Handle(process);
    is_elevated(process.0) == Some(true)
        && is_elevated(unsafe { GetCurrentProcess() }) == Some(false)
}

fn focus(thread: u32) -> HWND {
    let mut info = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetGUIThreadInfo(thread, &mut info) } == 0 {
        return null_mut();
    }
    info.hwndFocus
}

fn key(vk: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

pub fn press(chord: Chord, expected: Option<&str>) -> Result<String, Refusal> {
    let window = unsafe { GetForegroundWindow() };
    if window.is_null() {
        return Err(Refusal::NoTarget);
    }
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(window, &mut pid) };
    let focused = focus(thread);
    let target = format!("{pid}:{}:{}", window as usize, focused as usize);
    check_target(&target, expected)?;
    if target_is_elevated(pid) {
        return Err(Refusal::ElevatedWindow);
    }
    if [VK_CONTROL, VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN]
        .into_iter()
        .any(|vk| unsafe { GetAsyncKeyState(vk.into()) } < 0)
    {
        return Err(Refusal::ModifiersHeld);
    }
    if unsafe { GetForegroundWindow() } != window || focus(thread) != focused {
        return Err(Refusal::TargetChanged);
    }

    let vk = match chord {
        Chord::Paste => VK_V,
        Chord::Undo => VK_Z,
    };
    let inputs = [
        key(VK_CONTROL, 0),
        key(vk, 0),
        key(vk, KEYEVENTF_KEYUP),
        key(VK_CONTROL, KEYEVENTF_KEYUP),
    ];
    let input_size = size_of::<INPUT>() as i32;
    let sent = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), input_size) };
    if sent != inputs.len() as u32 {
        // A partial send may leave a key down. Send only the missing releases.
        let releases = match sent {
            1 | 3 => &inputs[3..],
            2 => &inputs[2..],
            _ => &[],
        };
        if !releases.is_empty() {
            unsafe { SendInput(releases.len() as u32, releases.as_ptr(), input_size) };
        }
        return Err(Refusal::InputUnavailable);
    }
    Ok(target)
}
