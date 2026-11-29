// Builds the pill's native input helper and stages the executable as an Electron resource.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const crate = fileURLToPath(new URL('../native/input-helper/', import.meta.url))
const name = process.platform === 'win32' ? 'mousse-input.exe' : 'mousse-input'
const output = join(crate, 'target', 'release', name)
const packageDir = join(crate, 'target', 'package')
const packaged = join(packageDir, name)

rmSync(packaged, { force: true })
const build = spawnSync('cargo', ['build', '--release', '--locked'], {
  cwd: crate,
  stdio: 'inherit',
  windowsHide: true,
})
if (build.status !== 0 || !existsSync(output)) {
  const reason = build.error?.message ?? 'Cargo did not produce the release executable'
  if (process.argv.includes('--require')) {
    console.error(`input helper: ${reason}`)
    process.exit(1)
  }
  console.log(`input helper: ${reason}. The pill can still copy dictation to the clipboard.`)
  process.exit(0)
}

mkdirSync(packageDir, { recursive: true })
copyFileSync(output, packaged)
console.log(`input helper: ${packaged}`)
