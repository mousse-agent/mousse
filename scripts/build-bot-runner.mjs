// Builds the Windows helper of bots' command runner, `native/bot-runner` -> `native/bot-runner/target/release/mousse-bot-run.exe`,
// which the Windows package carries as `resources/bot-runner/mousse-bot-run.exe` (package.json "build.win.extraResources").
//
//   node scripts/build-bot-runner.mjs            build it on Windows; elsewhere, or without Rust, say so and do nothing
//   node scripts/build-bot-runner.mjs --require  the same, but fail on Windows when it cannot be built (packaging)
//
// The crate depends on `windows-sys` alone, pinned in Cargo.lock, and is built with `--locked`. Without the helper a
// Windows computer runs a bot's background commands as before: a stop ends the command's process tree, and a program it
// detached is not tracked (`src/mms/bots/sandbox/commandRunner.ts`).
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const crate = join(project, 'native', 'bot-runner')
const output = join(crate, 'target', 'release', 'mousse-bot-run.exe')
const required = process.argv.includes('--require')

function stop(message) {
  if (required) {
    console.error(`bot runner: ${message}`)
    process.exit(1)
  }
  console.warn(`bot runner: ${message}; bots' background commands will run without their Job object.`)
  process.exit(0)
}

if (process.platform !== 'win32') {
  console.log('bot runner: only built on Windows.')
  process.exit(0)
}
if (spawnSync('cargo', ['--version'], { stdio: 'ignore', windowsHide: true }).status !== 0)
  stop('cargo was not found (install Rust from https://rustup.rs)')

const built = spawnSync(
  'cargo',
  ['build', '--release', '--locked'],
  // From the crate's folder, so its `.cargo/config.toml` (the C runtime linked in) applies.
  { cwd: crate, stdio: 'inherit', windowsHide: true }
)
if (built.status !== 0) stop('the build failed')
if (!existsSync(output)) stop(`the build left no ${output}`)
const size = statSync(output).size
// A helper this size is far too large for what it does: something unexpected was linked in.
if (size > 1024 * 1024) stop(`${output} is ${size} bytes`)
console.log(`bot runner: ${output} (${Math.round(size / 1024)} KiB)`)
