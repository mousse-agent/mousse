//! tinyasr for Mousse's dictation worker: the C API of the tinyasr crate (tinyasr_load, tinyasr_session_*,
//! tinyasr_file_*, tinylid_*) plus buffers JavaScript can fill (audio, model bytes, NUL-terminated strings) and the
//! clock sessions take. Mirrors the single-threaded build of upstream's `web/wasm/src/lib.rs`.
#![allow(unsafe_code)]

// Links the crate so its `#[no_mangle]` C API is exported from this module.
pub use tinyasr;

/// n bytes, 16-byte aligned (f32 audio and model files fit). Null when out of memory.
#[unsafe(no_mangle)]
pub extern "C" fn tinyasr_alloc(n: usize) -> *mut u8 {
    let Ok(l) = core::alloc::Layout::from_size_align(n.max(1), 16) else {
        return core::ptr::null_mut();
    };
    // SAFETY: the layout has a nonzero size.
    unsafe { std::alloc::alloc(l) }
}

/// # Safety
/// p came from tinyasr_alloc(n) and is not used afterwards.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_dealloc(p: *mut u8, n: usize) {
    if p.is_null() {
        return;
    }
    let Ok(l) = core::alloc::Layout::from_size_align(n.max(1), 16) else {
        return;
    };
    // SAFETY: p was allocated with this layout (tinyasr_alloc(n)).
    unsafe { std::alloc::dealloc(p, l) }
}

#[link(wasm_import_module = "env")]
unsafe extern "C" {
    /// performance.now() in seconds, given by the worker (imports.env.now).
    fn now() -> f64;
}

extern "C" fn clock() -> f64 {
    // SAFETY: a plain JavaScript function without arguments.
    unsafe { now() }
}

/// The clock to pass to tinyasr_session_new (a function pointer: its table index in wasm).
#[unsafe(no_mangle)]
pub extern "C" fn tinyasr_clock() -> extern "C" fn() -> f64 {
    clock
}
