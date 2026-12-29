# tinyasr WebAssembly module

`tinyasr.wasm` is [tinyasr](https://github.com/dkaraush/tinyasr) (speech recognition, Apache-2.0; licence text in
`LICENSE`), built for dictation's Web Worker from `native/tinyasr-wasm` at upstream revision
`c2e03f26442ab2e4b9e14c3919a85eede2f86d84` (feature `c-api`), unmodified.

- Size: 869392 bytes
- sha256: `4a54f4e2832eae13452105c7dddaecb16e8f473e3dc35f59c00d81d20d3c8e6b`
- Built with Rust 1.96.0: `wasm32-unknown-unknown`, SIMD128, single-threaded, fat LTO, panic abort

Rebuild it with `node scripts/build-tinyasr-wasm.mjs`, and check that it matches its source with
`node scripts/build-tinyasr-wasm.mjs --check`. Both need Rust 1.96.0 with the `wasm32-unknown-unknown` target.

The module imports one function, `env.now` (`performance.now()` in seconds), and exports its `memory`, the C API of
`include/tinyasr.h` and `include/tinylid.h` upstream, and:

- `tinyasr_alloc(n)`, `tinyasr_dealloc(p, n)`: buffers of n bytes, 16-byte aligned, for audio, model bytes and strings
- `tinyasr_clock()`: the clock to pass to `tinyasr_session_new`
