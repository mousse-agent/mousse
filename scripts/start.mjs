/**
 * Open the Electron app against the user's shared Mousse installation.
 *
 * Unlike `npm run dev`, this launcher never uses the repository-local
 * `.mousse-dev` runtime. The GUI starts or connects to the MMS daemon itself.
 */

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDeps } from './ensure-deps.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
try {
  ensureDeps(root)
} catch (err) {
  console.error(`[start] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

const [{ linuxGuiLaunchArgs, linuxGuiLaunchEnv }, { buildCli }] = await Promise.all([
  import('./linux-gui-launch.mjs'),
  import('./build-cli.mjs')
])

const electronViteEntry = resolve(root, 'node_modules/electron-vite/bin/electron-vite.js')
const homeDir = join(homedir(), '.mousse')

const buildStartedAt = performance.now()
const builds = await buildCli({ watch: false, log: false, reuse: true })
console.log(`[start] CLI ${builds.cliReused ? 'reused' : 'built'}; browser worker ${builds.workerReused ? 'reused' : 'built'} (${Math.round(performance.now() - buildStartedAt)}ms)`)

const env = { ...process.env }

// An unset MOUSSE_HOME means the normal global ~/.mousse home. It also lets
// Electron keep its standard userData directory, which safeStorage-backed
// credentials depend on. Clear development overrides inherited from a shell.
delete env.ELECTRON_RUN_AS_NODE
delete env.MOUSSE_CLI
delete env.MOUSSE_HOME
delete env.MOUSSE_ELECTRON_USER_DATA
delete env.MOUSSE_BROWSER_ROOT
delete env.MOUSSE_ARTIFACT_ROOT
delete env.MOUSSE_DEV_MANAGED_DAEMON

console.log(`[start] Opening Mousse (home=${homeDir})`)

const electronArgs = linuxGuiLaunchArgs(['dev'])
const electron = spawn(process.execPath, [electronViteEntry, ...electronArgs], {
  cwd: root,
  env: linuxGuiLaunchEnv(electronArgs, process.platform, env),
  stdio: 'inherit'
})

electron.once('error', (error) => {
  console.error(`[start] Failed to open Mousse: ${error.message}`)
  process.exitCode = 1
})

electron.once('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exitCode = code ?? 1
})
