import { spawn } from 'node:child_process'
import { currentAppFlavour } from '../../shared/appFlavour'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { StartupCommandError, formatManualCommand, runCommand } from './run'

/** `com.ryspa.mousse.mms`; Mousse localstaging's own agent is `com.ryspa.mousse.localstaging.mms`. */
export const MACOS_LABEL = currentAppFlavour().launchdLabel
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
 * The login agent's plist. `bundleId` ties it to the app bundle it runs from (`AssociatedBundleIdentifiers`): macOS
 * then names Mousse for it in Login Items and in the prompts its processes cause (local network, firewall), not the
 * launcher script or the network helper (Apple TN3179).
 */
export function buildLaunchAgentPlist(cliPath: string, homeDir: string, bundleId?: string): string {
  const associated = bundleId
    ? `  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${escapeXml(bundleId)}</string>
  </array>
`
    : ''
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MACOS_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(cliPath)}</string>
    <string>service</string>
    <string>run</string>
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
 * A login agent installed before agents named their app bundle gains `AssociatedBundleIdentifiers`, so macOS credits
 * Mousse for it too. Only a plist this build would have written for `cliPath`, word for word, is rewritten (one edited
 * by hand, or written for another launcher, is left alone), and only the file: launchd reads it when the agent loads
 * again (`reloadLaunchAgent`, or the next login). The file is read again just before it is replaced, so an install,
 * an uninstall or an edit made meanwhile wins. Says whether it rewrote it.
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
  if (text.includes('<key>AssociatedBundleIdentifiers</key>')) return false
  const home = /<key>MOUSSE_HOME<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]
  if (home === undefined || buildLaunchAgentPlist(cliPath, unescapeXml(home)) !== text) return false
  const bundle = appBundleOf(cliPath)
  const bundleId = bundle ? await bundleIdentifier(bundle) : undefined
  if (!bundleId) return false
  const next = `${plistPath}.${process.pid}.tmp`
  await fs.writeFile(next, buildLaunchAgentPlist(cliPath, unescapeXml(home), bundleId), 'utf8')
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
 * file as it is now. Returns once that process started; false when it could not.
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
        'launchctl bootout "$1" >/dev/null 2>&1; launchctl bootstrap "$2" "$3"',
        'sh',
        `${getGuiDomain(uid)}/${MACOS_LABEL}`,
        getGuiDomain(uid),
        plistPath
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
