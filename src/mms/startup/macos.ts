import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { StartupCommandError, formatManualCommand, runCommand } from './run'

export const MACOS_LABEL = 'com.ryspa.mousse.mms'
export const MACOS_PLIST_FILENAME = `${MACOS_LABEL}.plist`

export function getLaunchAgentPath(homeDir: string): string {
  return path.posix.join(homeDir, 'Library', 'LaunchAgents', MACOS_PLIST_FILENAME)
}

/** The app bundle `cliPath` is inside (`…/Mousse.app` for `…/Mousse.app/Contents/Resources/mousse-cli`), if any. */
export function appBundleOf(cliPath: string): string | undefined {
  const match = /^(.*?\.app)\/Contents\//u.exec(cliPath)
  return match?.[1]
}

/** `CFBundleIdentifier` of the app bundle at `bundle` (its XML `Info.plist`), if it can be read. */
export async function bundleIdentifier(bundle: string): Promise<string | undefined> {
  try {
    const info = await fs.readFile(path.posix.join(bundle, 'Contents', 'Info.plist'), 'utf8')
    const id = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u.exec(info)?.[1]?.trim()
    return id && /^[A-Za-z0-9.-]+$/u.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/** Whether `cliPath` is a packaged app's (not Electron's own app, which runs a checkout and needs a script to run). */
function isPackagedCli(cliPath: string): boolean {
  return cliPath.endsWith('/Contents/Resources/mousse-cli') || cliPath.endsWith('/Contents/MacOS/Mousse')
}

/** The app binary's name in `Contents/MacOS`: `Mousse`, or the product name of a build that changed it. */
function bundleExecutable(bundle: string): string {
  try {
    const info = readFileSync(path.posix.join(bundle, 'Contents', 'Info.plist'), 'utf8')
    const name = /<key>CFBundleExecutable<\/key>\s*<string>([^</]+)<\/string>/u.exec(info)?.[1]
    return name ? unescapeXml(name) : 'Mousse'
  } catch {
    return 'Mousse'
  }
}

/**
 * Program and leading arguments for the macOS LaunchAgent. Inside a Mousse.app bundle, launchd runs
 * `Contents/MacOS/Mousse --cli service run` directly instead of the unsigned `Contents/Resources/mousse-cli` shell
 * shim, so launchd executes the signed app binary itself.
 */
export function launchAgentCommand(cliPath: string): string[] {
  const bundle = appBundleOf(cliPath)
  if (bundle && isPackagedCli(cliPath)) return [`${bundle}/Contents/MacOS/${bundleExecutable(bundle)}`, '--cli', 'service', 'run']
  return [cliPath, 'service', 'run']
}

/**
 * The login agent's plist. `bundleId` ties it to the app bundle it runs from (`AssociatedBundleIdentifiers`): macOS
 * then names Mousse for it in Login Items and in the prompts its processes cause (local network, firewall), not the
 * launcher script or the network helper (Apple TN3179).
 */
export function buildLaunchAgentPlist(cliPath: string, homeDir: string, bundleId?: string): string {
  const args = launchAgentCommand(cliPath)
  return renderLaunchAgentPlist(args, homeDir, bundleId)
}

function renderLaunchAgentPlist(args: readonly string[], homeDir: string, bundleId?: string): string {
  const associated = bundleId
    ? `  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${escapeXml(bundleId)}</string>
  </array>
`
    : ''
  const programArguments = args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MACOS_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MOUSSE_HOME</key>
    <string>${escapeXml(homeDir)}</string>
  </dict>
${associated}</dict>
</plist>
`
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function getGuiDomain(uid: number = os.userInfo().uid): string {
  return `gui/${uid}`
}

export function buildLaunchctlBootstrapArgs(
  plistPath: string,
  uid: number = os.userInfo().uid
): string[] {
  return ['bootstrap', getGuiDomain(uid), plistPath]
}

export function buildLaunchctlLoadArgs(plistPath: string): string[] {
  return ['load', '-w', plistPath]
}

export function buildLaunchctlBootoutArgs(
  plistPath: string,
  uid: number = os.userInfo().uid
): string[] {
  return ['bootout', getGuiDomain(uid), plistPath]
}

export function buildLaunchctlPrintArgs(uid: number = os.userInfo().uid): string[] {
  return ['print', `${getGuiDomain(uid)}/${MACOS_LABEL}`]
}

/**
 * Writes the login agent and loads it. `homeDir` is Mousse's data directory; the LaunchAgent plist belongs under the
 * user's own home. A job launchd still holds for another program (an app that was moved or deleted) or another data
 * directory is loaded again at once, not at the next login. `reloadStarted`: by a process of its own, which may still be
 * running.
 */
export async function installMacosStartup(
  cliPath: string,
  homeDir: string,
  userHome: string = os.homedir()
): Promise<{ reloadStarted?: true }> {
  const plistPath = getLaunchAgentPath(userHome)
  const launchAgentsDir = path.posix.dirname(plistPath)
  await fs.mkdir(launchAgentsDir, { recursive: true })
  const bundle = appBundleOf(cliPath)
  const bundleId = bundle ? await bundleIdentifier(bundle) : undefined
  await fs.writeFile(plistPath, buildLaunchAgentPlist(cliPath, homeDir, bundleId), 'utf8')

  const job: AgentJob = { program: launchAgentCommand(cliPath)[0]!, homeDir, userHome }
  const printed = await runCommand('launchctl', buildLaunchctlPrintArgs()).catch(() => undefined)
  // The agent's own service never ends itself here: it already runs from this install.
  if (printed?.code === 0 && !launchdPrintRuns(printed.stdout, job) && launchdPrintPid(printed.stdout) !== process.pid) {
    // In a terminal of the agent's service, which the reload ends: a process of its own finishes it.
    if (process.env.XPC_SERVICE_NAME === MACOS_LABEL) {
      if (reloadLaunchAgent(userHome)) return { reloadStarted: true }
    } else if ((await reloadJob(runCommand, job)).ok) return {}
  }

  const bootstrapArgs = buildLaunchctlBootstrapArgs(plistPath)
  const bootstrapResult = await runCommand('launchctl', bootstrapArgs)
  if (bootstrapResult.code === 0) {
    return {}
  }

  const loadArgs = buildLaunchctlLoadArgs(plistPath)
  const loadResult = await runCommand('launchctl', loadArgs)
  if (loadResult.code === 0) {
    return {}
  }

  const manualBootstrap = formatManualCommand('launchctl', bootstrapArgs)
  const manualLoad = formatManualCommand('launchctl', loadArgs)
  throw new StartupCommandError(
    `Wrote ${plistPath} but launchctl bootstrap and load both failed.`,
    `Try manually:\n  ${manualBootstrap}\nOr on older macOS:\n  ${manualLoad}`
  )
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** Whether `home`, a service's `MOUSSE_HOME` (unset: `.mousse` in the user's home), is `homeDir`. */
function sameHome(home: string | undefined, homeDir: string, userHome: string): boolean {
  return samePath(path.posix.resolve(home || path.posix.join(userHome, '.mousse')), path.posix.resolve(homeDir))
}

/**
 * Whether the installed LaunchAgent runs the service of `homeDir`: its `MOUSSE_HOME` names that home, as
 * `buildLaunchAgentPlist` writes it, or it has none and that home is the default one. `userHome` is where launchd reads
 * `Library/LaunchAgents` from.
 */
export function launchdAgentRunsHome(
  homeDir: string,
  userHome: string = os.homedir(),
  readFile: (filePath: string, encoding: 'utf8') => string = readFileSync
): boolean {
  let text: string
  try {
    text = readFile(getLaunchAgentPath(userHome), 'utf8')
  } catch {
    return false
  }
  const raw = /<key>MOUSSE_HOME<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]
  if (raw === undefined && plistProgram(text) === undefined) return false
  return sameHome(raw === undefined ? undefined : unescapeXml(raw), homeDir, userHome)
}

/**
 * How long a reload repeats `bootstrap`. `bootout` returns before the old job has ended, and until then `bootstrap`
 * fails with "5: Input/output error" and loads nothing. The job was gone within half a second on macOS 15.
 */
const RELOAD_RETRY_MS = 10_000
const SHIM_PROGRAM = /^\s*program = .*\/Contents\/Resources\/mousse-cli$/mu
/** How long the app's own reload repeats it: nothing runs meanwhile, and the app can start the service itself. */
const APP_RELOAD_RETRY_MS = 5_000
/** How much longer it is repeated once the old job is gone. */
const GONE_RETRY_MS = 1_000

/** True when `launchctl print` reports the loaded job still points at the old `Contents/Resources/mousse-cli` shim. */
export function launchdPrintUsesShim(printed: string): boolean {
  return SHIM_PROGRAM.test(printed)
}

/** The program of the job `launchctl print` shows. */
function launchdPrintProgram(printed: string): string | undefined {
  return /^\s*program = (.+)$/mu.exec(printed)?.[1]?.trim()
}

function launchdPrintPid(printed: string): number | undefined {
  const pid = /^\s*pid = (\d+)$/mu.exec(printed)?.[1]
  return pid === undefined ? undefined : Number(pid)
}

/**
 * The `MOUSSE_HOME` the job `launchctl print` shows gets: its own (`environment = {`, from the plist), else the login
 * session's (`launchctl setenv`).
 */
function launchdPrintHome(printed: string): string | undefined {
  for (const block of ['environment', 'inherited environment', 'default environment']) {
    const lines = new RegExp(`^\\s*${block} = \\{\\n([\\s\\S]*?)^\\s*\\}$`, 'mu').exec(printed)?.[1]
    const home = lines && /^\s*MOUSSE_HOME => (.+)$/mu.exec(lines)?.[1]
    if (home) return home
  }
  return undefined
}

/** Whether both paths are one: the same text, or the same file under two names. */
function samePath(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return realpathSync.native(a) === realpathSync.native(b)
  } catch {
    return false
  }
}

/** What this app's login agent runs: its program, for one data directory. */
interface AgentJob {
  program: string
  homeDir: string
  userHome: string
}

/** Whether the job `launchctl print` shows is `job`. */
function launchdPrintRuns(printed: string, job: AgentJob): boolean {
  const program = launchdPrintProgram(printed)
  return program !== undefined && samePath(program, job.program) && sameHome(launchdPrintHome(printed), job.homeDir, job.userHome)
}

/** The program the plist `text` runs. */
function plistProgram(text: string): string | undefined {
  const raw = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]
  return raw === undefined ? undefined : unescapeXml(raw)
}

/**
 * True when launchd is still running the cached `Contents/Resources/mousse-cli` shim even though the plist on disk
 * already points at `Contents/MacOS/Mousse` (avoids reloading a hand-edited shim plist in a loop).
 */
export async function launchdJobUsesShim(
  run: typeof runCommand = runCommand,
  uid: number = os.userInfo().uid,
  userHome: string = os.homedir()
): Promise<boolean> {
  const plist = await fs.readFile(getLaunchAgentPath(userHome), 'utf8').catch(() => undefined)
  if (!plist || !/\/Contents\/MacOS\/[^<]+<\/string>/u.test(plist)) return false
  const printed = await run('launchctl', ['print', `${getGuiDomain(uid)}/${MACOS_LABEL}`]).catch(() => undefined)
  return printed?.code === 0 && launchdPrintUsesShim(printed.stdout)
}

type LaunchdStart = { ok: boolean; detail?: string }

/**
 * Starts the login agent, as the desktop app does when no service runs and the agent runs its home, so launchd
 * supervises the one service. `cliPath` is this app's own launcher (`resolveCliPathForInstall`), `homeDir` the data
 * directory the plist names (`launchdAgentRunsHome`).
 *
 * launchd is used only when both the plist and the job it holds run this app's own program for that home. A plist an
 * older build wrote, or one for an app that is gone, is rewritten first (`tieLaunchAgentToBundle`), and a job loaded
 * from another plist is loaded again. An agent of another copy of Mousse is not touched and not started. Not ok means the app
 * starts the service itself; ok means only that launchd took the request (`macosLaunchdServiceRunning` tells whether
 * the service runs).
 */
export async function startMacosLaunchdService(
  cliPath: string,
  homeDir: string,
  run: typeof runCommand = runCommand,
  uid: number = os.userInfo().uid,
  userHome: string = os.homedir(),
  reloadRetryMs: number = APP_RELOAD_RETRY_MS
): Promise<LaunchdStart> {
  try {
    const target = `${getGuiDomain(uid)}/${MACOS_LABEL}`
    const plistPath = getLaunchAgentPath(userHome)
    const job: AgentJob = { program: launchAgentCommand(cliPath)[0]!, homeDir, userHome }
    await tieLaunchAgentToBundle(cliPath, userHome)
    const agentProgram = plistProgram(await fs.readFile(plistPath, 'utf8'))
    if (agentProgram === undefined || !samePath(agentProgram, job.program)) {
      return { ok: false, detail: `the login agent runs ${agentProgram ?? 'no program'}, not this app` }
    }
    const printed = await run('launchctl', ['print', target]).catch(() => undefined)
    if (printed?.code === 0 && !launchdPrintRuns(printed.stdout, job)) {
      return await reloadJob(run, job, uid, reloadRetryMs)
    }
    const kicked = await run('launchctl', ['kickstart', target])
    if (kicked.code === 0) return { ok: true }
    const bootstrapped = await run('launchctl', buildLaunchctlBootstrapArgs(plistPath, uid))
    if (bootstrapped.code === 0) return { ok: true }
    // Loaded meanwhile. macOS reports that as "already loaded" or as "Bootstrap failed: 5: Input/output error".
    const recheck = await run('launchctl', ['print', target]).catch(() => undefined)
    if (recheck?.code === 0 && launchdPrintRuns(recheck.stdout, job)) return kickstartLoaded(run, target)
    return {
      ok: false,
      detail:
        bootstrapped.stderr.trim() ||
        kicked.stderr.trim() ||
        `kickstart exit ${kicked.code}, bootstrap exit ${bootstrapped.code}`
    }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Whether launchd runs this app's service now. It can take a `kickstart` or a `bootstrap` and still run nothing, for
 * example with Mousse turned off under Login Items > Allow in the Background.
 */
export async function macosLaunchdServiceRunning(
  cliPath: string,
  homeDir: string,
  run: typeof runCommand = runCommand,
  uid: number = os.userInfo().uid,
  userHome: string = os.homedir()
): Promise<boolean> {
  const printed = await run('launchctl', buildLaunchctlPrintArgs(uid)).catch(() => undefined)
  if (printed?.code !== 0 || launchdPrintPid(printed.stdout) === undefined) return false
  return launchdPrintRuns(printed.stdout, { program: launchAgentCommand(cliPath)[0]!, homeDir, userHome })
}

/**
 * Ends the job launchd holds for another program or home and loads the plist, repeating `bootstrap` while the old job is
 * still ending.
 */
async function reloadJob(
  run: typeof runCommand,
  job: AgentJob,
  uid: number = os.userInfo().uid,
  retryMs: number = RELOAD_RETRY_MS
): Promise<LaunchdStart> {
  const target = `${getGuiDomain(uid)}/${MACOS_LABEL}`
  await run('launchctl', ['bootout', target]).catch(() => undefined)
  let retryUntil = Date.now() + retryMs
  let gone = false
  for (;;) {
    const loaded = await run('launchctl', buildLaunchctlBootstrapArgs(getLaunchAgentPath(job.userHome), uid))
    if (loaded.code === 0) return { ok: true }
    const recheck = await run('launchctl', ['print', target]).catch(() => undefined)
    if (recheck?.code === 0 && launchdPrintRuns(recheck.stdout, job)) return kickstartLoaded(run, target)
    // The old job is still ending: a kickstart now would succeed and start nothing. Once it is gone, a bootstrap that
    // keeps failing is launchd's answer.
    if (recheck?.code !== 0 && !gone) {
      gone = true
      retryUntil = Math.min(retryUntil, Date.now() + GONE_RETRY_MS)
    }
    if (Date.now() >= retryUntil) return { ok: false, detail: loaded.stderr.trim() || `reload bootstrap exit ${loaded.code}` }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Kickstarts a job launchd already holds. Success only when `kickstart` succeeds; otherwise launchctl's error. */
async function kickstartLoaded(run: typeof runCommand, target: string): Promise<LaunchdStart> {
  const kicked = await run('launchctl', ['kickstart', target])
  if (kicked.code === 0) return { ok: true }
  return { ok: false, detail: kicked.stderr.trim() || kicked.stdout.trim() || `kickstart exit ${kicked.code}` }
}

/**
 * Whether `text` is, word for word, an agent Mousse writes for an app bundle whose program is no longer there (the
 * app was moved, or deleted and installed elsewhere).
 */
function agentOfMissingApp(text: string, homeDir: string): boolean {
  const program = plistProgram(text)
  const bundle = program ? appBundleOf(program) : undefined
  if (!program || !bundle || existsSync(program)) return false
  const bundleId = /<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]
  return [
    [program, '--cli', 'service', 'run'],
    [`${bundle}/Contents/Resources/mousse-cli`, 'service', 'run']
  ].some((args) => renderLaunchAgentPlist(args, homeDir, bundleId) === text)
}

/** A place an app runs from only for now: a mounted disk image, or the copy macOS makes of a quarantined app. */
const PASSING_BUNDLE = /^\/Volumes\/|\/AppTranslocation\//u

/**
 * Upgrades a login agent written by an older build:
 * - adds `AssociatedBundleIdentifiers` so macOS credits Mousse for it, and
 * - moves `ProgramArguments` from the unsigned `Contents/Resources/mousse-cli` shim to signed
 *   `Contents/MacOS/Mousse --cli service run`.
 *
 * Also points an agent whose app is gone at this one, unless this one is not a packaged app, or runs from a disk image
 * or a quarantined copy.
 *
 * Only a plist this build (or its shim predecessor) would have written word for word is rewritten; anything edited by
 * hand, or written for another launcher or another copy that is still there, is left alone. The file is re-read just before replacing
 * so concurrent edits win. Says whether it rewrote it.
 */
export async function tieLaunchAgentToBundle(
  cliPath: string,
  userHome: string = os.homedir()
): Promise<boolean> {
  const plistPath = getLaunchAgentPath(userHome)
  let text: string
  try {
    text = await fs.readFile(plistPath, 'utf8')
  } catch {
    return false
  }
  const home = /<key>MOUSSE_HOME<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]
  if (home === undefined) return false
  const decodedHome = unescapeXml(home)
  const bundle = appBundleOf(cliPath)
  const bundleId = bundle ? await bundleIdentifier(bundle) : undefined
  if (!bundleId) return false
  const desired = buildLaunchAgentPlist(cliPath, decodedHome, bundleId)
  if (text === desired) return false
  const shimPath = bundle ? `${bundle}/Contents/Resources/mousse-cli` : cliPath
  const knownPrevious = new Set([
    renderLaunchAgentPlist([shimPath, 'service', 'run'], decodedHome),
    renderLaunchAgentPlist([shimPath, 'service', 'run'], decodedHome, bundleId),
    buildLaunchAgentPlist(cliPath, decodedHome)
  ])
  const orphan = isPackagedCli(cliPath) && !PASSING_BUNDLE.test(cliPath) && agentOfMissingApp(text, decodedHome)
  if (!knownPrevious.has(text) && !orphan) return false
  const next = `${plistPath}.${process.pid}.tmp`
  await fs.writeFile(next, desired, 'utf8')
  const still = await fs.readFile(plistPath, 'utf8').catch(() => undefined)
  if (still !== text) {
    await fs.unlink(next).catch(() => undefined)
    return false
  }
  await fs.rename(next, plistPath)
  return true
}

/**
 * Loads the login agent again from its plist, from a process of its own (its own session, so the agent's end does not
 * take it along): `bootout` ends the agent's running service, this one included, and `bootstrap` starts it from the
 * file as it is now, repeated while the old job is still ending (`RELOAD_RETRY_MS`): tried once, it fails and no
 * service runs until the app opens. When it never works, `load -w` is tried, as `installMacosStartup` does. Returns once
 * that process started; false when it could not.
 */
export function reloadLaunchAgent(
  userHome: string = os.homedir(),
  uid: number = os.userInfo().uid,
  start: typeof spawn = spawn
): boolean {
  const plistPath = getLaunchAgentPath(userHome)
  try {
    const child = start(
      '/bin/sh',
      [
        '-c',
        'launchctl bootout "$1" >/dev/null 2>&1; n=0; ' +
          'until launchctl bootstrap "$2" "$3"; do n=$((n+1)); [ "$n" -ge "$4" ] && exec launchctl load -w "$3"; sleep 0.1; done',
        'sh',
        `${getGuiDomain(uid)}/${MACOS_LABEL}`,
        getGuiDomain(uid),
        plistPath,
        String(RELOAD_RETRY_MS / 100)
      ],
      // eslint-disable-next-line mousse/no-console-window -- The macOS service runs launchctl in a session that can outlive it.
      { detached: true, stdio: 'ignore' }
    )
    child.on('error', () => undefined)
    child.unref()
    return child.pid !== undefined
  } catch {
    return false
  }
}

export async function uninstallMacosStartup(homeDir: string): Promise<void> {
  const plistPath = getLaunchAgentPath(homeDir)
  const bootoutArgs = buildLaunchctlBootoutArgs(plistPath)
  await runCommand('launchctl', bootoutArgs)

  try {
    await fs.unlink(plistPath)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code !== 'ENOENT') {
      throw error
    }
  }
}

export async function macosStartupStatus(homeDir: string): Promise<{
  installed: boolean
  detail: string
}> {
  const plistPath = getLaunchAgentPath(homeDir)
  let plistExists = false
  try {
    await fs.access(plistPath)
    plistExists = true
  } catch {
    plistExists = false
  }

  const printResult = await runCommand('launchctl', buildLaunchctlPrintArgs())
  const loaded = printResult.code === 0

  if (loaded) {
    return {
      installed: true,
      detail: `launchd agent ${MACOS_LABEL} is loaded; plist at ${plistPath}`
    }
  }

  if (plistExists) {
    return {
      installed: false,
      detail: `Plist exists at ${plistPath} but agent is not loaded in launchd`
    }
  }

  return {
    installed: false,
    detail: `Not installed (no plist at ${plistPath})`
  }
}
