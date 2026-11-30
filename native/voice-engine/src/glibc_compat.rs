//! ONNX Runtime's prebuilt Linux library was compiled against glibc 2.38 or newer, whose headers turn `strtol`,
//! `strtoll` and `strtoull` into their C23 forms, `__isoc23_*`. glibc has those only from 2.38. Defined here, they
//! no longer come from glibc, so the engine also starts on Ubuntu 22.04 (glibc 2.35). The C23 forms differ only in
//! also reading a `0b` prefix when the base is 0 or 2; ONNX Runtime parses no such numbers.
use std::ffi::{c_char, c_int, c_long, c_longlong, c_ulonglong};

extern "C" {
    fn strtol(text: *const c_char, end: *mut *mut c_char, base: c_int) -> c_long;
    fn strtoll(text: *const c_char, end: *mut *mut c_char, base: c_int) -> c_longlong;
    fn strtoull(text: *const c_char, end: *mut *mut c_char, base: c_int) -> c_ulonglong;
}

/// # Safety
/// As `strtol`.
#[no_mangle]
pub unsafe extern "C" fn __isoc23_strtol(text: *const c_char, end: *mut *mut c_char, base: c_int) -> c_long {
    strtol(text, end, base)
}

/// # Safety
/// As `strtoll`.
#[no_mangle]
pub unsafe extern "C" fn __isoc23_strtoll(text: *const c_char, end: *mut *mut c_char, base: c_int) -> c_longlong {
    strtoll(text, end, base)
}

/// # Safety
/// As `strtoull`.
#[no_mangle]
pub unsafe extern "C" fn __isoc23_strtoull(text: *const c_char, end: *mut *mut c_char, base: c_int) -> c_ulonglong {
    strtoull(text, end, base)
}
