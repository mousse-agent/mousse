/**
 * Development orchestrator: live MMS daemon + Electron GUI (electron-vite).
 *
 * - Builds/watches `out/cli/index.js` (CLI + MMS entry)
 * - Runs `mousse-cli service run` under Electron (sole daemon owner)
 * - Restarts the daemon when the CLI bundle rebuilds
 * - Runs `electron-vite dev --watch` for main/preload rebuilds and renderer HMR
 * - Sets MOUSSE_DEV_MANAGED_DAEMON so the GUI connects instead of spawning a second daemon
 *
 * Usage: npm run dev
 * Env:   MOUSSE_HOME (defaults to this worktree's .mousse-dev/runtime)
 *        MOUSSE_RENDERER_PORT, MOUSSE_ELECTRON_USER_DATA (optional overrides)
 *        MOUSSE_DEV_USE_GLOBAL=1 shares ~/.mousse with the installed app (0 forces isolation;
 *        `.mousse-dev/dev.json` `{ "useGlobalHome": true }` makes it this checkout's default)
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDeps } from './ensure-deps.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
try {
  ensureDeps(root)
} catch (err) {
  console.error(`[dev] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

const [
  { linuxGuiLaunchArgs, linuxGuiLaunchEnv },
  { buildCli },
  { ensureNodePty },
  { probeMmsActiveTurn },
  { default: electronPath },
  { developmentDaemonInvocation, developmentEnv }
] = await Promise.all([
  import('./linux-gui-launch.mjs'),
  import('./build-cli.mjs'),
  import('./ensure-node-pty.mjs'),
  import('./mms-dev-probe.mjs'),
  import('electron'),
  import('./development-runtime.mjs')
])

const nodeCmd = process.execPath
const cliEntry = resolve(root, 'out/cli/index.js')
const electronViteEntry = resolve(root, 'node_modules/electron-vite/bin/electron-vite.js')
const daemonInvocation = developmentDaemonInvocation(root)
const runtime = daemonInvocation.runtime
const homeDir = runtime.homeDir

const READY_TIMEOUT_MS = 45_000
const READY_POLL_MS = 200
const RESTART_DEBOUNCE_MS = 400
const RESTART_BUSY_POLL_MS = 1_000
const RESTART_TURN_DRAIN_MS = 750
// Verified-handoff stop timeouts: how long to wait for the replaced daemon pid
// after SIGTERM before escalating to SIGKILL, and after SIGKILL before giving
// up. Starting a replacement while the old daemon is still alive splits MMS
// clients across two same-home daemons (dev GUI tools time out), so the stop
// path verifies death by pid instead of sleeping a fixed beat.
const STOP_TERM_WAIT_MS = 3_000
const STOP_KILL_WAIT_MS = 2_000
const STOP_POLL_MS = 100

const baseEnv = {
  ...developmentEnv(runtime),
  MOUSSE_RENDERER_PORT: String(runtime.rendererPort),
  // GUI must not spawn a competing Electron dual-mode daemon while we own it.
  MOUSSE_DEV_MANAGED_DAEMON: '1'
}

let daemon = null
let daemonStartedByUs = false
let electron = null
let shuttingDown = false
let restartTimer = null
let cliContext = null
let restartGeneration = 0
let restartInFlight = false
let restartRequested = false
let waitingForActiveTurn = false
let activeTurnIdleAt = null

function log(msg) {
  console.log(`[dev] ${msg}`)
}

function logErr(msg) {
  console.error(`[dev] ${msg}`)
}

function runCli(args, opts = {}) {
  return spawnSync(nodeCmd, [cliEntry, ...args], {
    cwd: root,
    encoding: 'utf-8',
    env: baseEnv,
    ...opts
  })
}

function daemonStatus() {
  if (!existsSync(cliEntry)) return { running: false, ready: false }
  const res = runCli(['service', 'status', '--mode', 'json'])
  try {
    return JSON.parse((res.stdout || '').trim() || '{}')
  } catch {
    return { running: false, ready: false }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitUntilReady(timeoutMs = READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (shuttingDown) return false
    const status = daemonStatus()
    if (status.ready && status.running) return true
    // Child already exited → fail fast
    if (daemon && daemon.exitCode !== null && daemon.exitCode !== undefined) {
      return false
    }
    await sleep(READY_POLL_MS)
  }
  return false
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readOwnerPid() {
  try {
    const owner = JSON.parse(readFileSync(join(homeDir, 'mms.owner.json'), 'utf-8'))
    return typeof owner?.pid === 'number' ? owner.pid : null
  } catch {
    return null
  }
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await sleep(STOP_POLL_MS)
  }
  return !isPidAlive(pid)
}

/** Signal the replaced daemon via the child handle and/or by pid. */
function signalDaemon(signal, targetPid) {
  let signaled = false
  if (daemon && daemon.exitCode === null) {
    try {
      daemon.kill(signal)
      signaled = true
    } catch {
      /* already gone */
    }
  }
  if (targetPid !== null && (!daemon || daemon.pid !== targetPid)) {
    // No live child handle (e.g. pre-existing daemon on this home): signal by
    // pid. This session owns this home's daemon, so the owner pid is ours to stop.
    // (Pid read moments ago; negligible reuse risk for a dev script.)
    try {
      process.kill(targetPid, signal)
      signaled = true
    } catch {
      /* already gone */
    }
  }
  return signaled
}

/**
 * Stop the current home daemon and VERIFY it died before returning.
 *
 * Returns true when no daemon was running or the replaced pid exited.
 * Returns false when the old pid is still alive after SIGTERM + SIGKILL —
 * callers must NOT start a replacement in that case: two live same-home
 * daemons split MMS clients (GUI polls the owner, pinned sessions queue on
 * the orphan) and dev GUI tools time out with no useful error.
 */
async function stopDaemonSync() {
  if (!existsSync(cliEntry)) return true
  const targetPid =
    daemon && daemon.exitCode === null && typeof daemon.pid === 'number'
      ? daemon.pid
      : (readOwnerPid() ?? null)
  // Prefer owner-token stop (works for our child and a pre-existing daemon on this home).
  runCli(['service', 'stop', '--mode', 'json'], { stdio: 'pipe' })
  if (targetPid === null) {
    if (signalDaemon('SIGTERM', null)) await sleep(500)
    daemon = null
    return true
  }
  signalDaemon('SIGTERM', targetPid)
  if (await waitForPidExit(targetPid, STOP_TERM_WAIT_MS)) {
    daemon = null
    return true
  }
  signalDaemon('SIGKILL', targetPid)
  if (await waitForPidExit(targetPid, STOP_KILL_WAIT_MS)) {
    daemon = null
    return true
  }
  logErr(
    `MMS daemon (pid ${targetPid}) refused to stop — NOT starting a replacement. ` +
      `Kill it manually (kill ${targetPid}) or restart this dev session; ` +
      `a second same-home daemon would split MMS clients and dev GUI tools would time out.`
  )
  daemon = null
  return false
}

function startDaemonProcess() {
  if (!existsSync(cliEntry)) {
    throw new Error(`CLI entry missing: ${cliEntry}`)
  }
  log(`starting MMS daemon (home=${homeDir})`)
  daemon = spawn(electronPath, [...daemonInvocation.argsPrefix, 'service', 'run', '--home', homeDir], {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: baseEnv,
    // Keep attached so we can stop on exit; not detached.
    windowsHide: true
  })
  daemonStartedByUs = true
  daemon.on('exit', (code, signal) => {
    if (shuttingDown) return
    logErr(`MMS daemon exited (code=${code} signal=${signal ?? ''})`)
    daemon = null
  })
  daemon.on('error', (err) => {
    logErr(`MMS daemon failed to spawn: ${err.message}`)
  })
}

async function ensureDaemonRunning() {
  // Always run a daemon from this workspace's freshly built CLI so dev matches the branch.
  const status = daemonStatus()
  if (runtime.sharedGlobalHome && (status.running || status.ready)) {
    // Never stop the installed app's daemon: its GUI would respawn one and split clients.
    logErr(
      `Mousse is already running on the shared home (MMS pid ${status.pid ?? '?'}). ` +
        'Quit Mousse (stable or nightly) first, or set MOUSSE_DEV_USE_GLOBAL=0 for an isolated session.'
    )
    process.exit(1)
  }
  if (status.running || status.ready || existsSync(join(homeDir, 'mms.owner.json'))) {
    log(
      status.running
        ? `stopping existing MMS (pid ${status.pid ?? '?'}) so this session owns a live daemon…`
        : 'clearing stale MMS ownership so this session can start a live daemon…'
    )
    if (!(await stopDaemonSync())) {
      logErr('existing MMS daemon would not stop — refusing to start a second one; see above')
      return false
    }
  }

  startDaemonProcess()
  const ok = await waitUntilReady()
  if (!ok) {
    logErr('MMS daemon did not become ready in time')
    const after = daemonStatus()
    logErr(`status: ${JSON.stringify(after)}`)
    return false
  }
  const ready = daemonStatus()
  log(`MMS ready (pid ${ready.pid ?? '?'})`)
  return true
}

function scheduleDaemonRestart(delayMs = RESTART_DEBOUNCE_MS) {
  if (shuttingDown) return
  restartRequested = true
  if (restartTimer) clearTimeout(restartTimer)
  restartTimer = setTimeout(() => {
    restartTimer = null
    void restartDaemon()
  }, delayMs)
}

async function restartDaemon() {
  if (shuttingDown || restartInFlight || !restartRequested) return
  restartInFlight = true
  restartRequested = false
  try {
    const status = daemonStatus()
    if (status.running && status.ready) {
      try {
        const activity = await probeMmsActiveTurn(homeDir)
        if (activity.active) {
          if (!waitingForActiveTurn) {
            log(
              `CLI rebuilt — deferring MMS restart until active turn ${activity.threadId ?? ''} finishes…`
            )
          }
          waitingForActiveTurn = true
          activeTurnIdleAt = null
          scheduleDaemonRestart(RESTART_BUSY_POLL_MS)
          return
        }

        // isTurnActive flips to false just before orchestrator.send's final
        // response is written. Leave one quiet window so that response and its
        // last events reach GUI clients before replacing the server.
        if (waitingForActiveTurn) {
          if (activeTurnIdleAt === null) activeTurnIdleAt = Date.now()
          const remaining = RESTART_TURN_DRAIN_MS - (Date.now() - activeTurnIdleAt)
          if (remaining > 0) {
            scheduleDaemonRestart(remaining)
            return
          }
        }
      } catch (error) {
        // A failed probe is not proof that stopping is safe. Retry instead of
        // gambling with an in-flight coding turn.
        if (!waitingForActiveTurn) {
          logErr(
            `cannot verify that MMS is idle; deferring restart (${error instanceof Error ? error.message : String(error)})`
          )
        }
        waitingForActiveTurn = true
        activeTurnIdleAt = null
        scheduleDaemonRestart(RESTART_BUSY_POLL_MS)
        return
      }
    }

    const gen = ++restartGeneration
    log(
      waitingForActiveTurn
        ? 'active MMS turn finished — restarting daemon with rebuilt CLI…'
        : 'CLI rebuilt — restarting MMS daemon…'
    )
    waitingForActiveTurn = false
    activeTurnIdleAt = null
    if (!(await stopDaemonSync())) {
      // Old daemon still alive: starting a replacement would split MMS clients
      // across two same-home daemons. Retry shortly (the user may have cleared
      // it); the next rebuild also retries.
      logErr('MMS restart deferred — old daemon still alive; will retry')
      scheduleDaemonRestart(RESTART_BUSY_POLL_MS)
      return
    }
    if (shuttingDown || gen !== restartGeneration) return
    startDaemonProcess()
    const ok = await waitUntilReady()
    if (gen !== restartGeneration) return
    if (ok) {
      log('MMS restarted and ready (GUI will reconnect)')
    } else {
      logErr('MMS failed to become ready after rebuild')
    }
  } finally {
    restartInFlight = false
    if (restartRequested && !restartTimer && !shuttingDown) {
      scheduleDaemonRestart()
    }
  }
}

function startElectron() {
  if (!existsSync(electronViteEntry)) {
    throw new Error('electron-vite not found — run npm ci')
  }
  log('starting electron-vite dev…')
  const electronArgs = linuxGuiLaunchArgs(['dev', '--watch'])
  electron = spawn(nodeCmd, [electronViteEntry, ...electronArgs], {
    cwd: root,
    stdio: 'inherit',
    env: linuxGuiLaunchEnv(electronArgs, process.platform, baseEnv)
  })
  electron.on('exit', (code) => {
    electron = null
    if (!shuttingDown) {
      log(`electron-vite exited (code=${code ?? 0})`)
      void shutdown(code ?? 0)
    }
  })
  electron.on('error', (err) => {
    logErr(`electron-vite failed: ${err.message}`)
    void shutdown(1)
  })
}

async function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  log('shutting down…')
  if (restartTimer) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  if (electron && electron.exitCode === null) {
    try {
      electron.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  if (daemonStartedByUs) {
    await stopDaemonSync()
  }
  if (cliContext) {
    try {
      await cliContext.dispose()
    } catch {
      /* ignore */
    }
    cliContext = null
  }
  // Give children a beat, then exit hard so npm doesn't hang on Windows.
  setTimeout(() => process.exit(code), 200).unref?.()
}

process.on('SIGINT', () => void shutdown(0))
process.on('SIGTERM', () => void shutdown(0))
// Windows Ctrl+Break
process.on('SIGHUP', () => void shutdown(0))

// --- main ---
log(`MOUSSE_HOME=${homeDir}`)
log(`Renderer port=${runtime.rendererPort}; Electron userData=${runtime.electronUserData ?? 'installed app default'}`)
if (runtime.sharedGlobalHome) {
  logErr(
    'WARNING: sharing your real Mousse profile (chats, sign-ins, schedules). Branch code can change ' +
      'or migrate this data, and stable may not read it afterwards. Only one Mousse can run at a time.'
  )
}
try {
  ensureNodePty(root)
} catch (err) {
  logErr(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
log('building CLI/MMS bundle…')

try {
  // Initial one-shot so we can start the daemon immediately, then watch.
  await buildCli({ watch: false, log: true })
} catch (err) {
  logErr(`CLI build failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

const ready = await ensureDaemonRunning()
if (!ready) {
  logErr(
    'Could not start MMS. Fix startup errors above (often bad thread/project data under MOUSSE_HOME), then retry.'
  )
  process.exit(1)
}

// Watch CLI/MMS sources; rebuild restarts the daemon for a live MMS loop.
// Skip the first onEnd (initial watch build) — we already started from the one-shot build.
let skipWatchKickoff = true
cliContext = await buildCli({
  watch: true,
  log: true,
  onRebuild: (err) => {
    if (err) return
    if (skipWatchKickoff) {
      skipWatchKickoff = false
      return
    }
    scheduleDaemonRestart()
  }
})

startElectron()
