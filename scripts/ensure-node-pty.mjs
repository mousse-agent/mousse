import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recordNodePtyTarget } from './ensure-deps.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function nativeProbe(projectRoot = root) {
  return spawnSync(process.execPath, ['-e', "require('node-pty')"], {
    cwd: projectRoot,
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  })
}

/** Restore node-pty's native binding when npm skipped its install script or Electron rebuilt it. */
export function ensureNodePty(projectRoot = root) {
  if (nativeProbe(projectRoot).status === 0) return
  console.log('[dev] node-pty native binding is missing or built for another ABI; rebuilding for the current Node.js…')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const rebuilt = spawnSync(npm, ['rebuild', 'node-pty', '--foreground-scripts'], {
    cwd: projectRoot,
    stdio: 'inherit',
    // Windows cannot launch a .cmd file directly through CreateProcess.
    // The command and arguments are fixed here; no user input enters the shell.
    shell: process.platform === 'win32',
    env: { ...process.env, npm_config_ignore_scripts: 'false' }
  })
  if (rebuilt.error || rebuilt.status !== 0 || nativeProbe(projectRoot).status !== 0) {
    throw new Error(`node-pty could not be rebuilt for Node.js ${process.version}. Run npm rebuild node-pty --foreground-scripts and retry.`)
  }
  recordNodePtyTarget(projectRoot, {
    target: 'node',
    nodeVersion: process.version,
    nodeAbi: String(process.versions.modules),
    arch: process.arch
  })
}
