import { existsSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { remoteUpdateLimits } from '../../../shared/remoteUpdates'
import { clearGoneInstallFolderLock } from '../../../main/updates/installFolderLock'
import { mousseVersion } from '../../appVersion'
import { appBundleOf } from '../../startup/macos'
import type { RemoteUpdates } from '../remoteUpdates'
import { readHandoffResult, ownSupervisor, processAlive, spawnHandoff, switchTo } from './handoff'
import { HeadlessUpdateAgent } from './headlessAgent'
import { settleSwitch, type BaseInstaller } from './installer'
import { LinuxInstaller } from './linuxInstaller'
import { detectLinuxInstall, readJournal } from './linuxLayout'
import { macBundleProblem, MacInstaller } from './macInstaller'
import { WinInstalledInstaller, WinPortableInstaller } from './winInstaller'

export type Detection = { ok: true; installer: BaseInstaller } | { ok: false; reason: string }

function archOf(arch: string): 'x64' | 'arm64' | undefined {
  return arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : undefined
}

/**
 * Whether this process can install updates of its own install, and how: a packaged build on Linux (the versioned
 * layout), macOS (a team-signed `Mousse.app` in a folder this user writes) or Windows (the portable CLI, or the app its
 * setup program installed for this user). Anything else says why, in words another computer shows.
 */
export function detectSelfInstall(input: {
  platform?: NodeJS.Platform
  execPath?: string
  version?: string
  arch?: string
  userHome?: string
  env?: NodeJS.ProcessEnv
  packaged?: boolean
} = {}): Detection {
  const platform = input.platform ?? process.platform
  const env = input.env ?? process.env
  const execPath = input.execPath ?? process.execPath
  const version = input.version ?? mousseVersion()
  if (env.MOUSSE_DISABLE_UPDATES === '1') return { ok: false, reason: 'Updates are turned off by MOUSSE_DISABLE_UPDATES.' }
  if (!(input.packaged ?? Boolean(process.versions.electron))) return { ok: false, reason: 'Updates run in installed builds only.' }
  const arch = archOf(input.arch ?? process.arch)
  if (!arch) return { ok: false, reason: `Mousse is released for x64 and arm64; this computer is ${input.arch ?? process.arch}.` }
  if (platform === 'linux') {
    const detected = detectLinuxInstall({ execPath, version, arch, userHome: input.userHome ?? homedir() })
    return detected.ok ? { ok: true, installer: new LinuxInstaller(detected.install) } : detected
  }
  if (platform === 'darwin') {
    const app = appBundleOf(execPath)
    if (!app || basename(app) !== 'Mousse.app') return { ok: false, reason: `Mousse runs here from ${dirname(execPath)}, not from Mousse.app.` }
    const problem = macBundleProblem(app)
    if (problem) return { ok: false, reason: problem }
    return { ok: true, installer: new MacInstaller({ platform: 'darwin', root: join(dirname(app), '.mousse-versions'), app, arch }, version) }
  }
  if (platform === 'win32') {
    const portable = env.PORTABLE_EXECUTABLE_FILE
    if (portable) {
      return {
        ok: true,
        installer: new WinPortableInstaller({ platform: 'win32', shape: 'portable', root: join(dirname(portable), '.mousse-versions'), exe: portable, arch }, version)
      }
    }
    const installDir = dirname(execPath)
    const name = basename(execPath).toLowerCase()
    if ((name === 'mousse.exe' || name === 'mousse-cli.exe') && existsSync(join(installDir, 'Uninstall Mousse.exe'))) {
      const local = env.LOCALAPPDATA
      if (!local) return { ok: false, reason: 'LOCALAPPDATA is not set, so there is nowhere to keep versions.' }
      // A machine-wide install (Program Files) needs an administrator to install; only a per-user one updates itself.
      if (env.ProgramFiles && installDir.toLowerCase().startsWith(env.ProgramFiles.toLowerCase()))
        return { ok: false, reason: `Mousse is installed for all users in ${installDir}; an administrator installs its updates.` }
      return {
        ok: true,
        installer: new WinInstalledInstaller({ platform: 'win32', shape: 'installed', root: join(local, 'Mousse', 'updates'), installDir, arch }, version)
      }
    }
    return { ok: false, reason: `Mousse runs here from ${installDir}, which is neither its installed app nor its portable CLI.` }
  }
  return { ok: false, reason: `Mousse does not update itself on ${platform}.` }
}

let active: { agent: HeadlessUpdateAgent; installer: BaseInstaller } | null = null
let detected: Detection | undefined

/** The service's own installer, while it runs; null when this service can't install itself. */
export function activeSelfInstaller(): BaseInstaller | null {
  return active?.installer ?? null
}

/** Why this service can't install itself; undefined when it can (or nothing was asked yet). */
export function selfInstallReason(): string | undefined {
  return detected && !detected.ok ? detected.reason : undefined
}

/**
 * At a service's start, and again once a handoff would have finished: a switch the journal still holds whose handoff
 * is gone (the computer restarted, or the handoff was killed) is settled, under the install lock. The version that
 * runs came up, so a switch to it is done; a switch away from it that never restarted is put back. An installed
 * Windows app's handoff script leaves its result in a file, settled the same way.
 */
export async function settleInterruptedSwitch(installer: BaseInstaller, staleAfterMs: number, now = Date.now()): Promise<void> {
  const root = installer.root
  const pending = readJournal(root).pending
  if (!pending) return
  const result = readHandoffResult(root)
  const finished = result?.from === pending.from && result.to === pending.to
  if (!finished) {
    if (now - pending.at < staleAfterMs) return
    // Its handoff still runs: it settles the switch itself, with the reason.
    if (pending.handoff !== undefined && pending.handoff !== process.pid && processAlive(pending.handoff)) return
  }
  // Nothing else may switch meanwhile; a lock still held by a live process means that process is on it.
  clearGoneInstallFolderLock({ folder: root, directory: tmpdir() })
  const release = installer.lock('install')
  if (!release) return
  try {
    if (pending.to === installer.current) settleSwitch(root, installer.current)
    else {
      if (installer.switchesAtActivate) await switchTo(installer.target, installer.current, process.env).catch(() => undefined)
      settleSwitch(root, installer.current, finished ? result?.reason : 'The update was interrupted before the service restarted.')
    }
    if (finished) rmSync(join(root, 'handoff-result.json'), { force: true })
  } finally {
    release()
  }
}

/**
 * Starts this service's own installer when it can install itself (`detectSelfInstall`): it takes update requests
 * whenever no desktop app is registered with the hub. Never throws; a failure leaves the service as before.
 */
export function startSelfInstall(input: { home: string; hub: RemoteUpdates; log: (line: string) => void }): void {
  if (active) return
  try {
    detected = detectSelfInstall()
    if (!detected.ok) return
    const installer = detected.installer
    const limits = remoteUpdateLimits()
    // A handoff waits at most `restartMs` twice (the new version, then the previous one).
    const staleAfter = 2 * limits.restartMs + 60_000
    const settle = () =>
      settleInterruptedSwitch(installer, staleAfter).catch((error: unknown) => input.log(`self-update: ${error instanceof Error ? error.message : String(error)}`))
    void settle()
    setTimeout(() => void settle(), staleAfter).unref()
    const agent = new HeadlessUpdateAgent({
      hub: input.hub,
      installer,
      limits,
      handoff: async ({ from, to, kind }) =>
        spawnHandoff({ home: input.home, target: installer.target, from, to, kind, supervisor: await ownSupervisor(input.home), timeoutMs: limits.restartMs, lockHolder: process.pid })
    })
    agent.start()
    active = { agent, installer }
    input.log(`self-update: installs updates of ${installer.root} (${installer.target.platform})`)
  } catch (error) {
    input.log(`self-update: not started: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function stopSelfInstall(): void {
  active?.agent.stop()
  active = null
}
