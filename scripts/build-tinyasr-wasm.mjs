// Builds the WebAssembly module of tinyasr (speech recognition) that dictation's worker loads, from
// `native/tinyasr-wasm`, and puts it at `src/renderer/dictation/tinyasr/tinyasr.wasm`, which is committed.
//
//   node scripts/build-tinyasr-wasm.mjs           build it and replace the committed module
//   node scripts/build-tinyasr-wasm.mjs --check   build it in a temporary folder and fail when its bytes differ from
//                                                 the committed module (nothing in the checkout changes)
//
// The build is single-threaded: wasm32-unknown-unknown with SIMD128, stable Rust, `--locked` (tinyasr is pinned to a
// git revision in Cargo.lock). The same Rust version gives the same bytes: the checkout, Cargo home and target paths
// are kept out of the module by remapping every source path to a fixed one (stable Cargo has no trim-paths), with `/`
// separators on every system. Another Rust version gives other bytes, so the build stops unless rustc is RUST_VERSION.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The rustc version the committed module was built with. */
const RUST_VERSION = '1.96.0'
const TARGET = 'wasm32-unknown-unknown'

const HELP = `Usage:
  node scripts/build-tinyasr-wasm.mjs           build native/tinyasr-wasm into src/renderer/dictation/tinyasr/tinyasr.wasm
  node scripts/build-tinyasr-wasm.mjs --check   rebuild in a temporary folder; fail when it differs from the committed file

Needs Rust ${RUST_VERSION} with the wasm32-unknown-unknown target (rustup target add wasm32-unknown-unknown).
Exit codes: 0 ok, 1 build failed or bytes differ, 2 usage error.`

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const crate = join(project, 'native', 'tinyasr-wasm')
const committed = join(project, 'src', 'renderer', 'dictation', 'tinyasr', 'tinyasr.wasm')

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log(HELP)
  process.exit(0)
}
const unknown = args.filter((arg) => arg !== '--check')
if (unknown.length > 0) {
  console.error(`tinyasr wasm: unknown argument ${unknown[0]}\n\n${HELP}`)
  process.exit(2)
}
const check = args.includes('--check')

/** Before the build starts (nothing to clean up). */
function stop(message) {
  console.error(`tinyasr wasm: ${message}`)
  process.exit(1)
}

class BuildError extends Error {}

function fail(message) {
  throw new BuildError(message)
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// Prerequisites first: the exact Rust version and its wasm target.
const rustc = spawnSync('rustc', ['-vV'], { encoding: 'utf8', windowsHide: true })
if (rustc.status !== 0) stop('Rust was not found (install it from https://rustup.rs)')
const version = /^release: (.+)$/m.exec(rustc.stdout)?.[1]?.trim()
if (version !== RUST_VERSION) {
  stop(`rustc is ${version ?? 'unknown'}; the module is built with ${RUST_VERSION} (RUSTUP_TOOLCHAIN=${RUST_VERSION})`)
}
const sysroot = spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8', windowsHide: true }).stdout?.trim()
if (!sysroot || !existsSync(join(sysroot, 'lib', 'rustlib', TARGET))) {
  stop(`the ${TARGET} target is not installed (rustup target add ${TARGET})`)
}
if (check && !existsSync(committed)) stop(`there is no committed ${relative(project, committed)} to check`)

// Fetches the pinned tinyasr revision when needed and says where Cargo checked it out.
const metadata = spawnSync('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', TARGET], {
  cwd: crate,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
})
if (metadata.status !== 0) stop(`cargo metadata failed:\n${metadata.stderr}`)
const tinyasr = JSON.parse(metadata.stdout).packages.find((pkg) => pkg.name === 'tinyasr')
if (!tinyasr) stop('Cargo.lock has no tinyasr package')

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  )
}

/**
 * --remap-path-prefix for every source file of the two crates, to `/<name>/<path with />`. Remapping only the folders
 * would keep the separators of the system it was built on (`src\onnx.rs` on Windows) in the panic locations.
 */
function remaps(root, name) {
  const flags = [`--remap-path-prefix=${root}=/${name}`]
  for (const file of files(join(root, 'src'))) {
    flags.push(`--remap-path-prefix=${file}=/${name}/${relative(root, file).split(sep).join('/')}`)
  }
  return flags
}

const targetDir = check ? mkdtempSync(join(tmpdir(), 'tinyasr-wasm-')) : join(crate, 'target')
try {
  const rustflags = [
    '-C',
    'target-feature=+simd128',
    ...remaps(dirname(tinyasr.manifest_path), 'tinyasr'),
    ...remaps(crate, 'mousse-tinyasr-wasm'),
  ]
  const env = {
    ...process.env,
    // Takes precedence over RUSTFLAGS and Cargo config, so neither changes the bytes.
    CARGO_ENCODED_RUSTFLAGS: rustflags.join('\x1f'),
    CARGO_TARGET_DIR: targetDir,
    CARGO_INCREMENTAL: '0',
  }
  delete env.RUSTFLAGS
  console.log(`tinyasr wasm: building with rustc ${version}${check ? ' (check)' : ''}`)
  const built = spawnSync('cargo', ['build', '--release', '--locked', '--target', TARGET], {
    cwd: crate,
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (built.status !== 0) fail('the build failed')
  const output = join(targetDir, TARGET, 'release', 'mousse_tinyasr_wasm.wasm')
  if (!existsSync(output)) fail(`the build left no ${output}`)

  const hash = sha256(output)
  const size = statSync(output).size
  if (check) {
    const expected = sha256(committed)
    if (hash !== expected) {
      fail(`the rebuilt module (sha256 ${hash}, ${size} bytes) differs from the committed one (sha256 ${expected})`)
    }
    console.log(`tinyasr wasm: the committed module matches the build (sha256 ${hash}, ${size} bytes)`)
  } else {
    mkdirSync(dirname(committed), { recursive: true })
    copyFileSync(output, committed)
    console.log(`tinyasr wasm: ${relative(project, committed)} (sha256 ${hash}, ${size} bytes)`)
  }
} catch (error) {
  if (!(error instanceof BuildError)) throw error
  console.error(`tinyasr wasm: ${error.message}`)
  process.exitCode = 1
} finally {
  if (check) rmSync(targetDir, { recursive: true, force: true })
}
