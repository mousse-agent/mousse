import { homedir, tmpdir } from 'node:os'
import { remoteUpdateLimits } from '../../../shared/remoteUpdates'
import { clearGoneInstallFolderLock } from '../../../main/updates/installFolderLock'
import { mousseVersion } from '../../appVersion'
import type { RemoteUpdates } from '../remoteUpdates'
import { HeadlessUpdateAgent } from './headlessAgent'
import { LinuxInstaller, settleSwitch } from './linuxInstaller'
import { detectLinuxInstall, launcherVersion, readJournal, switchLauncher, type LinuxDetection } from './linuxLayout'
import { processAlive, runsInSystemdUnit, spawnHandoff } from './restart'

/** Why a computer with no desktop app here can't install updates itself, per platform. */
const NOT_YET: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'Mousse installs updates on macOS through its desktop app. Open Mousse there, or update it there.',
  win32: 'Mousse installs updates on Windows through its desktop app. Open Mousse there, or update it there.'
}

/**
 * Whether this process can install updates of its own install: a packaged Linux build running from the versioned
 * layout (`linuxLayout.ts`). Anything else says why, in words another computer shows.
 */
export function detectSelfInstall(input: {
  platform?: NodeJS.Platform
  execPath?: string
  version?: string
  arch?: string
  userHome?: string
  env?: NodeJS.ProcessEnv
  packaged?: boolean
} = {}): LinuxDetection {
  const platform = input.platform ?? process.platform
  const env = input.env ?? process.env
  if (env.MOUSSE_DISABLE_UPDATES === '1') return { ok: false, reason: 'Updates are turned off by MOUSSE_DISABLE_UPDATES.' }
  if (platform !== 'linux') return { ok: false, reason: NOT_YET[platform] ?? `Mousse does not update itself on ${platform}.` }
  if (!(input.packaged ?? Boolean(process.versions.electron))) return { ok: false, reason: 'Updates run in installed builds only.' }
  return detectLinuxInstall({
    execPath: input.execPath ?? process.execPath,
    version: input.version ?? mousseVersion(),
    arch: input.arch ?? process.arch,
    userHome: input.userHome ?? homedir()
  })
}

let active: { agent: HeadlessUpdateAgent; installer: LinuxInstaller } | null = null
let detected: LinuxDetection | undefined

/** The service's own installer, while it runs; null when this service can't install itself. */
export function activeSelfInstaller(): LinuxInstaller | null {
  return active?.installer ?? null
}

/** Why this service can't install itself; undefined when it can (or nothing was asked yet). */
export function selfInstallReason(): string | undefined {
  return detected && !detected.ok ? detected.reason : undefined
}

/**
 * At a service's start: a switch the journal still holds after its handoff is long gone (the computer restarted, or
 * the handoff was killed) is settled. The version that runs came up, so a switch to it is done; a switch away from it
 * that never restarted is put back.
 */
export function settleInterruptedSwitch(installer: LinuxInstaller, staleAfterMs: number, now = Date.now()): void {
  const pending = readJournal(installer.install.root).pending
  if (!pending || now - pending.at < staleAfterMs) return
  // Its handoff still runs: it settles the switch itself, with the reason.
  if (pending.handoff !== undefined && pending.handoff !== process.pid && processAlive(pending.handoff)) return
  if (pending.to === installer.current) {
    settleSwitch(installer.install, installer.current)
    return
  }
  if (launcherVersion(installer.install) !== installer.current) switchLauncher(installer.install, installer.current)
  settleSwitch(installer.install, installer.current, 'The update was interrupted before the service restarted.')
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
    const install = detected.install
    const installer = new LinuxInstaller(install)
    const limits = remoteUpdateLimits()
    // A lock whose process is gone (the service this one replaced) goes now.
    clearGoneInstallFolderLock({ folder: install.root, directory: tmpdir() })
    // A handoff waits at most `restartMs` twice (the new version, then the previous one).
    const staleAfter = 2 * limits.restartMs + 60_000
    settleInterruptedSwitch(installer, staleAfter)
    setTimeout(() => {
      try {
        settleInterruptedSwitch(installer, staleAfter)
      } catch (error) {
        input.log(`self-update: ${error instanceof Error ? error.message : String(error)}`)
      }
    }, staleAfter).unref()
    const supervisor = runsInSystemdUnit() ? 'systemd' : 'process'
    const agent = new HeadlessUpdateAgent({
      hub: input.hub,
      installer,
      limits,
      handoff: ({ from, to, kind }) => spawnHandoff({ home: input.home, install, from, to, kind, supervisor })
    })
    agent.start()
    active = { agent, installer }
    input.log(`self-update: installs updates of ${install.root} (${install.flavor}, ${supervisor})`)
  } catch (error) {
    input.log(`self-update: not started: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function stopSelfInstall(): void {
  active?.agent.stop()
  active = null
}
