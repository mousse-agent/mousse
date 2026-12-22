import { spawn } from 'node:child_process'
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

/**
 * Program and leading arguments for the macOS LaunchAgent. Inside a Mousse.app bundle, launchd runs
 * `Contents/MacOS/Mousse --cli service run` directly instead of the unsigned `Contents/Resources/mousse-cli` shell
 * shim, so launchd executes the signed app binary itself.
 */
export function launchAgentCommand(cliPath: string): string[] {
  const bundle = appBundleOf(cliPath)
  if (bundle && (cliPath.endsWith('/Contents/Resources/mousse-cli') || cliPath.endsWith('/Contents/MacOS/Mousse'))) {
    return [`${bundle}/Contents/MacOS/Mousse`, '--cli', 'service', 'run']
  }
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

/** `homeDir` is Mousse's data directory; the LaunchAgent plist belongs under the user's own home. */
export async function installMacosStartup(
  cliPath: string,
  homeDir: string,
  userHome: string = os.homedir()
): Promise<void> {
  const plistPath = getLaunchAgentPath(userHome)
  const launchAgentsDir = path.posix.dirname(plistPath)
  await fs.mkdir(launchAgentsDir, { recursive: true })
  const bundle = appBundleOf(cliPath)
  const bundleId = bundle ? await bundleIdentifier(bundle) : undefined
  await fs.writeFile(plistPath, buildLaunchAgentPlist(cliPath, homeDir, bundleId), 'utf8')

  const bootstrapArgs = buildLaunchctlBootstrapArgs(plistPath)
  const bootstrapResult = await runCommand('launchctl', bootstrapArgs)
  if (bootstrapResult.code === 0) {
    return
  }

  const loadArgs = buildLaunchctlLoadArgs(plistPath)
  const loadResult = await runCommand('launchctl', loadArgs)
  if (loadResult.code === 0) {
    return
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

/**
 * Whether the installed LaunchAgent runs the service of `homeDir`: its `MOUSSE_HOME` names that home, as
 * `buildLaunchAgentPlist` writes it. `userHome` is where launchd reads `Library/LaunchAgents` from.
 */
export function launchdAgentRunsHome(
  homeDir: string,
  userHome: string = os.homedir(),
  readFile: (filePath: string, encoding: 'utf8') => string = (filePath, encoding) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require('node:fs') as typeof import('node:fs')).readFileSync(filePath, encoding)
): boolean {
  let text: string
  try {
    text = readFile(getLaunchAgentPath(userHome), 'utf8')
  } catch {
    return false
  }
  const raw = /<key>MOUSSE_HOME<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]
  if (raw === undefined) return false
  return path.posix.resolve(unescapeXml(raw)) === path.posix.resolve(homeDir)
}

/**
 * How long a reload repeats `bootstrap`. `bootout` returns before the old job has ended, and until then `bootstrap`
 * fails with "5: Input/output error" and loads nothing. The job was gone within half a second on macOS 15.
 */
const RELOAD_RETRY_MS = 10_000
const ALREADY_LOADED_ERROR = /already loaded|already exists|EALREADY/iu
const SHIM_PROGRAM = /^\s*program = .*\/Contents\/Resources\/mousse-cli$/mu
const DISABLED_ENTRY = new RegExp(`"${MACOS_LABEL.replace(/\./g, '\\.')}"\\s*=>\\s*(?:disabled|true)\\b`, 'iu')

/** True when `launchctl print` reports the loaded job still points at the old `Contents/Resources/mousse-cli` shim. */
export function launchdPrintUsesShim(printed: string): boolean {
  return SHIM_PROGRAM.test(printed)
}

/** True when `launchctl print-disabled` marks the LaunchAgent as disabled by the user/system. */
export function launchdPrintDisabled(output: string): boolean {
  return DISABLED_ENTRY.test(output)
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
  if (!plist || !plist.includes('/Contents/MacOS/Mousse</string>')) return false
  const printed = await run('launchctl', ['print', `${getGuiDomain(uid)}/${MACOS_LABEL}`]).catch(() => undefined)
  return printed?.code === 0 && launchdPrintUsesShim(printed.stdout)
}

/**
 * Starts the launchd agent, as the desktop app does when no service runs and the agent runs its home: one supervised
 * service runs instead of the app spawning a second copy that fights launchd for `mms.owner.json`.
 *
 * - If launchd still holds a cached job pointing at the old `Contents/Resources/mousse-cli` shim (for example after a
 *   detached start upgraded the plist on disk), reloads the job with `bootout` + `bootstrap`, repeating `bootstrap`
 *   while the old job is still ending.
 * - If the job is not loaded and `launchctl print-disabled` marks it disabled, returns `{ ok: false, disabled: true }`
 *   so manual launch falls through to the app's own daemon instead of failing.
 * - Otherwise tries `kickstart` first; if the job is not loaded yet, falls back to `bootstrap` (which starts it
 *   because `RunAtLoad` is true).
 * - If `bootstrap` fails due to a race (whether "already loaded" or macOS's `Bootstrap failed: 5: Input/output error`),
 *   rechecks `launchctl print`; if the job registered meanwhile, retries `kickstart` once. Only a `kickstart` that
 *   succeeds counts: a registered job that still will not start returns launchctl's error, so the app reports it at
 *   once instead of waiting out the start timeout.
 */
export async function startMacosLaunchdService(
  run: typeof runCommand = runCommand,
  uid: number = os.userInfo().uid,
  userHome: string = os.homedir(),
  reloadRetryMs: number = RELOAD_RETRY_MS
): Promise<{ ok: boolean; disabled?: boolean; detail?: string }> {
  try {
    const domain = getGuiDomain(uid)
    const target = `${domain}/${MACOS_LABEL}`
    const plistPath = getLaunchAgentPath(userHome)
    const printed = await run('launchctl', ['print', target]).catch(() => undefined)
    if (printed?.code === 0 && launchdPrintUsesShim(printed.stdout)) {
      await run('launchctl', ['bootout', target]).catch(() => undefined)
      const retryUntil = Date.now() + reloadRetryMs
      for (;;) {
        const reloaded = await run('launchctl', buildLaunchctlBootstrapArgs(plistPath, uid))
        if (reloaded.code === 0) return { ok: true }
        if (ALREADY_LOADED_ERROR.test(`${reloaded.stderr}\n${reloaded.stdout}`)) return kickstartLoaded(run, target)
        const recheck = await run('launchctl', ['print', target]).catch(() => undefined)
        const loaded = recheck?.code === 0
        // The old job is still ending, or has just gone: a kickstart now would succeed and start nothing.
        const ending = !loaded || launchdPrintUsesShim(recheck.stdout)
        if (ending && Date.now() < retryUntil) {
          await new Promise((resolve) => setTimeout(resolve, 100))
          continue
        }
        if (loaded) return kickstartLoaded(run, target)
        return {
          ok: false,
          detail: reloaded.stderr.trim() || `reload bootstrap exit ${reloaded.code}`
        }
      }
    }
    if (printed?.code !== 0) {
      const disabledOut = await run('launchctl', ['print-disabled', domain]).catch(() => undefined)
      if (disabledOut?.code === 0 && launchdPrintDisabled(disabledOut.stdout)) {
        return { ok: false, disabled: true, detail: `LaunchAgent ${MACOS_LABEL} is disabled in launchd` }
      }
    }
    const kicked = await run('launchctl', ['kickstart', target])
    if (kicked.code === 0) return { ok: true }
    const bootstrapped = await run('launchctl', buildLaunchctlBootstrapArgs(plistPath, uid))
    if (bootstrapped.code === 0) return { ok: true }
    if (ALREADY_LOADED_ERROR.test(`${bootstrapped.stderr}\n${bootstrapped.stdout}`)) return kickstartLoaded(run, target)
    // macOS can report an already-loaded race as "Bootstrap failed: 5: Input/output error"; recheck registration.
    const recheck = await run('launchctl', ['print', target]).catch(() => undefined)
    if (recheck?.code === 0) return kickstartLoaded(run, target)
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

/** Kickstarts a job launchd already holds. Success only when `kickstart` succeeds; otherwise launchctl's error. */
async function kickstartLoaded(
  run: typeof runCommand,
  target: string
): Promise<{ ok: boolean; detail?: string }> {
  const kicked = await run('launchctl', ['kickstart', target]).catch((error: unknown) => ({
    code: -1,
    stdout: '',
    stderr: error instanceof Error ? error.message : String(error)
  }))
  if (kicked.code === 0) return { ok: true }
  return { ok: false, detail: kicked.stderr.trim() || kicked.stdout.trim() || `kickstart exit ${kicked.code}` }
}

/**
 * Upgrades a login agent written by an older build:
 * - adds `AssociatedBundleIdentifiers` so macOS credits Mousse for it, and
 * - moves `ProgramArguments` from the unsigned `Contents/Resources/mousse-cli` shim to signed
 *   `Contents/MacOS/Mousse --cli service run`.
 *
 * Only a plist this build (or its shim predecessor) would have written word for word for `cliPath` is rewritten;
 * anything edited by hand or written for another launcher is left alone. The file is re-read just before replacing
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
  if (!knownPrevious.has(text)) return false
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
 * service runs until the app opens. Returns once that process started; false when it could not.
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
          'until launchctl bootstrap "$2" "$3"; do n=$((n+1)); [ "$n" -ge "$4" ] && exit 1; sleep 0.1; done',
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
