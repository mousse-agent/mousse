import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { CdpConnection } from './connection'
import { processRecordPath } from '../lifecycle/paths'
import {
  consumeInjectedStopFailureForTests,
  captureOwnedProcessTree,
  rootOnlyTree,
  stopOwnedProcessTree,
  type OwnedProcessTree
} from '../lifecycle/ownedTree'
import { fail } from '../errors'
import { reducedChromeUserAgent } from '../../shared/browser/chromeIdentity'

/** How long a browser asked to close has to end by itself before its processes are stopped. */
const GRACEFUL_EXIT_MS = 3_000

export interface LaunchedChrome {
  pid: number
  process: ChildProcess
  cdp: CdpConnection
  userDataDir: string
  executablePath: string
  tree: OwnedProcessTree
  stop: () => Promise<void>
}

export interface LaunchChromeOptions {
  executablePath: string
  userDataDir: string
  headless?: boolean
  windowSize?: { width: number; height: number }
  deviceScaleFactor?: number
  extraArgs?: string[]
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** The browser's version (`153.0.8010.36`): without a window it still reports the user agent it has with one. */
  browserVersion?: string
}

/**
 * The user agent this Chrome reports when it has a window: Chrome's reduced user agent, whose
 * platform and minor version are frozen. Without a window Chrome says `HeadlessChrome`, which sites
 * read as a robot even when a person is the one clicking.
 */
export function windowedChromeUserAgent(browserVersion: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  return reducedChromeUserAgent(browserVersion, platform)
}

/**
 * Past about 240 characters, Chrome on Windows exits as it starts on a profile folder (the paths it makes inside go past
 * Windows' 260), and a deep home (a worktree's dev home) puts a bot's profile there. Longer than this, Chrome is given
 * a short junction to the folder instead; the folder itself stays where it is.
 */
const WINDOWS_PROFILE_PATH_MAX = 160

/** The short name Chrome is given for a long profile folder on Windows (under LOCALAPPDATA), or undefined when it needs none. */
export function profileAliasPath(userDataDir: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (platform !== 'win32' || userDataDir.length <= WINDOWS_PROFILE_PATH_MAX || !env.LOCALAPPDATA) return undefined
  const name = createHash('sha256').update(win32.resolve(userDataDir).toLowerCase()).digest('hex').slice(0, 12)
  const alias = win32.join(env.LOCALAPPDATA, 'mousse-chrome', name)
  return alias.length < userDataDir.length ? alias : undefined
}

const samePath = (a: string, b: string) => resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === resolve(b).toLowerCase()

/** Links the short name to the profile folder; undefined (Chrome gets the folder itself) when it needs none or it cannot be made. */
function linkProfileAlias(userDataDir: string): string | undefined {
  const alias = profileAliasPath(userDataDir)
  if (!alias) return undefined
  try {
    let current: string | undefined
    try { current = readlinkSync(alias) } catch (error) {
      // Something that is no link holds the name: it is left alone.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }
    if (current !== undefined && samePath(current, userDataDir)) return alias
    if (current !== undefined) unlinkSync(alias)
    mkdirSync(dirname(alias), { recursive: true })
    symlinkSync(userDataDir, alias, 'junction')
    return alias
  } catch {
    return undefined
  }
}

/** Removes the junction alone (never what it points at), once Chrome has exited. */
function dropProfileAlias(alias: string): void {
  try { if (lstatSync(alias).isSymbolicLink()) unlinkSync(alias) } catch { /* gone already */ }
}

export function chromeLaunchArgs(options: LaunchChromeOptions): string[] {
  const size = options.windowSize ?? { width: 1280, height: 720 }
  const args = [
    `--user-data-dir=${options.userDataDir}`,
    '--remote-debugging-pipe',
    '--site-per-process',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-popup-blocking',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-breakpad',
    '--disable-client-side-phishing-detection',
    '--disable-component-update',
    '--disable-crash-reporter',
    '--disable-dev-shm-usage',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disable-prompt-on-repost',
    '--disable-renderer-backgrounding',
    // A pipe-driven browser would mark every page as automated (`navigator.webdriver`); the in-app
    // browser marks none, and neither does this one.
    '--disable-blink-features=AutomationControlled',
    '--disable-sync',
    '--metrics-recording-only',
    '--password-store=basic',
    '--use-mock-keychain',
    '--enable-features=NetworkService,NetworkServiceInProcess',
    '--disable-features=Translate,MediaRouter,OptimizationHints,PaintHolding,BackForwardCache',
    `--window-size=${size.width},${size.height}`,
    '--mute-audio'
  ]
  if (options.headless !== false) {
    // A person never sees this browser's pages directly: its pictures have no scrollbars. A window keeps them.
    args.push('--hide-scrollbars')
    args.unshift('--headless=new', '--disable-gpu')
    const userAgent = windowedChromeUserAgent(options.browserVersion)
    if (userAgent) args.push(`--user-agent=${userAgent}`)
  }
  if (options.deviceScaleFactor && options.deviceScaleFactor !== 1) args.push(`--force-device-scale-factor=${options.deviceScaleFactor}`)
  if (options.extraArgs) args.push(...options.extraArgs)
  // The browser is driven over its private pipe alone, with a window or without: no port a page or another program could reach.
  if (args.some((arg) => arg.startsWith('--remote-debugging-port') || arg.startsWith('--remote-allow-origins'))) fail('invalid_action', 'Public remote-debugging TCP is not permitted')
  if ((options.extraArgs ?? []).some((arg) => arg.startsWith('--user-data-dir') || arg.startsWith('--profile-directory') || arg.startsWith('--remote-debugging'))) {
    fail('invalid_action', 'Extra Chromium arguments may not override profile or debugging isolation')
  }
  return args
}

export async function launchManagedChrome(options: LaunchChromeOptions): Promise<LaunchedChrome> {
  if (options.signal?.aborted) fail('cancelled', 'Chromium launch cancelled before spawn')
  mkdirSync(options.userDataDir, { recursive: true })
  const alias = linkProfileAlias(options.userDataDir)
  const args = chromeLaunchArgs(alias ? { ...options, userDataDir: alias } : options)
  const logDir = join(options.userDataDir, 'mousse-logs')
  mkdirSync(logDir, { recursive: true })
  // Chrome helpers can inherit stdout/stderr beyond the browser parent's exit.
  // Write logs directly so their pipe lifetime cannot hold the parent's close
  // event open. CDP retains its private pipes and shutdown still proves exit.
  const stdout = openSync(join(logDir, 'stdout.log'), 'w')
  let stderr: number | undefined
  let child: ChildProcess
  try {
    stderr = openSync(join(logDir, 'stderr.log'), 'w')
    child = spawn(options.executablePath, args, {
      stdio: ['ignore', stdout, stderr, 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ...options.env, CHROME_LOG_FILE: join(logDir, 'chrome.log') }
    })
  } finally {
    closeSync(stdout)
    if (stderr !== undefined) closeSync(stderr)
  }
  const pid = child.pid
  if (!pid) {
    child.kill()
    fail('setup_required', 'Failed to start managed Chromium (no PID)')
  }
  let tree = rootOnlyTree(pid, { parentHandleAlive: child.exitCode === null, executablePath: options.executablePath })
  writeOwnedProcessRecord(options.userDataDir, tree, options.executablePath)
  const pipeIn = child.stdio[3] as Writable | null
  const pipeOut = child.stdio[4] as Readable | null
  if (!pipeIn || !pipeOut) {
    await stopChildTree(child, tree)
    fail('setup_required', 'Managed Chromium did not inherit CDP pipe handles (fd 3/4)')
  }
  const cdp = new CdpConnection(pipeOut, pipeIn)
  let exitError: Error | undefined
  let exitCode: number | null | undefined
  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exitCode = code
      exitError = new Error(`Chromium exited (code ${code}, signal ${signal})`)
      void cdp.close()
      resolve()
    })
  })
  const closePromise = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
  })
  child.once('error', (error) => {
    exitError = error
    void cdp.close()
  })
  const abortLaunch = async (): Promise<never> => {
    await stopChildTree(child, tree)
    fail('cancelled', 'Chromium launch cancelled')
  }
  if (options.signal?.aborted) await abortLaunch()
  // Each timer below is cleared however its race ends: a pending one keeps the worker process alive after its last browser.
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      probeBrowser(cdp, options.signal),
      new Promise<never>((_, reject) => { handshakeTimer = setTimeout(() => reject(new Error('Chromium CDP handshake timed out')), 20_000) }),
      exitPromise.then(() => { throw exitError ?? new Error('Chromium exited during handshake') })
    ]).finally(() => clearTimeout(handshakeTimer))
  } catch (error) {
    try { await stopChildTree(child, tree) } catch { /* retain original launch error */ }
    if (alias) dropProfileAlias(alias)
    throw error
  }
  if (options.signal?.aborted) await abortLaunch()
  if (exitError && child.exitCode !== null) {
    await stopChildTree(child, tree)
    fail('setup_required', exitError.message)
  }
  tree = rootOnlyTree(pid, { parentHandleAlive: child.exitCode === null, executablePath: options.executablePath })
  writeOwnedProcessRecord(options.userDataDir, tree, options.executablePath)
  let stopped = false
  let stopWork: Promise<void> | null = null
  return {
    pid,
    process: child,
    cdp,
    userDataDir: options.userDataDir,
    executablePath: options.executablePath,
    tree,
    stop: async () => {
      if (stopWork) return stopWork
      if (stopped) return
      stopWork = (async () => {
        const injected = consumeInjectedStopFailureForTests()
        if (injected) throw injected
        tree = rootOnlyTree(pid, { parentHandleAlive: child.exitCode === null, executablePath: options.executablePath })
        writeOwnedProcessRecord(options.userDataDir, tree, options.executablePath)
        try { await cdp.send('Browser.close', {}, { timeoutMs: 3_000 }) } catch { /* ignore */ }
        // Ended by a signal (killed), a process has no exit code but is gone all the same.
        const exited = () => child.exitCode !== null || child.signalCode !== null
        // A browser asked to close writes what it holds (its newest cookies among it) as it goes: it has a moment to.
        let graceTimer: ReturnType<typeof setTimeout> | undefined
        if (!exited()) await Promise.race([exitPromise, new Promise((resolve) => { graceTimer = setTimeout(resolve, GRACEFUL_EXIT_MS) })]).finally(() => clearTimeout(graceTimer))
        if (!exited()) {
          await stopOwnedProcessTree(await ownedTreeToStop(pid, true, options.executablePath))
        }
        let exitTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.all([exitPromise, closePromise]),
          new Promise((_, reject) => { exitTimer = setTimeout(() => reject(new Error(`Chromium child handle did not exit (pid ${pid}; exit=${child.exitCode}; signal=${child.signalCode})`)), 8_000) })
        ]).finally(() => clearTimeout(exitTimer))
        if (!exited() || exitCode === undefined) {
          throw new Error(`Chromium child handle did not publish exit (pid ${pid})`)
        }
        await cdp.close()
        if (alias) dropProfileAlias(alias)
        stopped = true
      })().finally(() => {
        if (!stopped) stopWork = null
      })
      return stopWork
    }
  }
}

function writeOwnedProcessRecord(userDataDir: string, tree: OwnedProcessTree, executablePath: string): void {
  writeFileSync(processRecordPath(userDataDir), JSON.stringify({
    pid: tree.root.pid,
    executablePath,
    startedAt: tree.capturedAt,
    ownerPid: process.pid,
    creation: tree.root.creation,
    descendants: tree.descendants
  }, null, 2))
}

/**
 * Stops a browser whose launch did not complete. Its helpers (zygotes, a utility) may already run and may outlive the
 * root when it is signalled early, so they are inventoried first, while the root still holds them, and stopped too.
 */
async function stopChildTree(child: ChildProcess, tree: OwnedProcessTree): Promise<void> {
  const pid = child.pid
  const live = pid
    ? await ownedTreeToStop(pid, child.exitCode === null, tree.root.executablePath)
    : tree
  try {
    await stopOwnedProcessTree(live)
  } catch (error) {
    if (process.platform !== 'win32') {
      try { child.kill() } catch { /* already gone */ }
    }
    throw error
  }
}

/**
 * The tree to stop: on Linux, with the helpers the root holds now (a quick read of `/proc`), so those it leaves behind
 * are stopped by their own PID. Elsewhere the root alone, as before: Windows stops the whole tree (`taskkill /T`), and
 * listing helpers there or on macOS would cost a process listing on every stop.
 */
async function ownedTreeToStop(pid: number, parentHandleAlive: boolean, executablePath?: string): Promise<OwnedProcessTree> {
  return process.platform === 'linux'
    ? captureOwnedProcessTree(pid, { parentHandleAlive, executablePath })
    : rootOnlyTree(pid, { parentHandleAlive, executablePath })
}

async function probeBrowser(cdp: CdpConnection, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return cdp.send<Record<string, unknown>>('Browser.getVersion', {}, { timeoutMs: 15_000, signal })
}
