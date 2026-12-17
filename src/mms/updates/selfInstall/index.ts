import { existsSync, rmSync } from 'node:fs'
import { currentAppFlavour } from '../../../shared/appFlavour'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { remoteUpdateLimits } from '../../../shared/remoteUpdates'
import { clearGoneInstallFolderLock } from '../../../main/updates/installFolderLock'
import { mousseVersion } from '../../appVersion'
import { appBundleOf } from '../../startup/macos'
import type { RemoteUpdates } from '../remoteUpdates'
import { installedHandoffUnderway, ownSupervisor, pointerVersion, pointsAt, processAlive, readHandoffResult, spawnHandoff, switchTo } from './handoff'
import { HeadlessUpdateAgent } from './headlessAgent'
import { keepUnsettled, lockDirectory, runProgram, settleSwitch, type BaseInstaller } from './installer'
import { LinuxInstaller } from './linuxInstaller'
import { detectLinuxInstall, readJournal } from './linuxLayout'
import { macBundleProblem, MacInstaller, removeLeftAside } from './macInstaller'
import { carriesVersion, fileVersion, INSTALLED_HANDOFF, WinInstalledInstaller, WinPortableInstaller } from './winInstaller'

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
  const flavourReason = currentAppFlavour(env).updatesOffReason
  if (flavourReason) return { ok: false, reason: flavourReason }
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

/** Reads a Windows program's FileVersion (tests stand in for PowerShell). */
export type VersionReader = (exe: string) => Promise<string>

const readFileVersion: VersionReader = (exe) => fileVersion(exe, runProgram, process.env)

/**
 * An installed Windows app's handoff script leaves its result in `handoff-result.json` once it ended (updated, or put
 * back). Whoever comes first settles it: the service (the one it started, or one started later), or a `mousse-cli
 * update` command when no service runs. Safe to call from all of them, any number of times: only under the install
 * lock, only once the script is no longer armed (`handoff-state.json` gone), only for the switch the journal holds
 * (same from and to), and only once the install folder is checked to hold the version the result names (else the
 * switch stays pending with why). The result file goes once the journal is written; a result of a switch already
 * settled is removed. Returns whether it settled one.
 */
export async function consumeInstalledResult(installer: BaseInstaller, readVersion: VersionReader = readFileVersion): Promise<boolean> {
  const target = installer.target
  if (target.platform !== 'win32' || target.shape !== 'installed') return false
  const root = installer.root
  const resultFile = join(root, INSTALLED_HANDOFF.result)
  const first = readHandoffResult(root)
  // A failed put-back is recorded while the script stays armed for the next sign-in; any other result once it ended.
  if (!first || (first.result !== 'failed' && installedHandoffUnderway(root))) return false
  // A handoff that was killed leaves its lock behind with a pid that is gone.
  clearGoneInstallFolderLock({ folder: installer.lockFolder, directory: lockDirectory() })
  const release = installer.lock('install')
  if (!release) return false
  try {
    const result = readHandoffResult(root)
    if (!result) return false
    const journal = readJournal(root)
    const pending = journal.pending
    if (!pending) {
      if (journal.last?.from === result.from && journal.last.to === result.to) rmSync(resultFile, { force: true })
      return false
    }
    if (pending.from !== result.from || pending.to !== result.to) return false
    if (result.result === 'failed') {
      // The put-back failed too: the switch stays pending with why; the script, armed again for the next sign-in
      // (or saying it stopped trying), writes the next result over this one.
      const reason = result.reason ?? 'The update failed and putting the previous version back failed too.'
      if (pending.failure !== reason) keepUnsettled(root, reason)
      return false
    }
    if (installedHandoffUnderway(root)) return false
    const expected = result.result === 'updated' ? pending.to : pending.from
    const holds = await readVersion(join(target.installDir, 'Mousse.exe')).catch(() => '')
    if (carriesVersion(holds, expected)) settleSwitch(root, expected, expected === pending.to ? undefined : result.reason, [])
    else keepUnsettled(root, `${result.reason ? `${result.reason} ` : ''}The install folder holds ${holds ? `version ${holds}` : 'no Mousse.exe'}, not ${expected}.`)
    rmSync(resultFile, { force: true })
    return !readJournal(root).pending
  } finally {
    release()
  }
}

/**
 * At a service's start, and while a switch is pending: a switch the journal still holds whose handoff is gone (the
 * computer restarted, or the handoff was killed) is settled, under the install lock, once what starts is confirmed
 * (`pointsAt`). The version that runs came up, so a switch to it is done; a switch away from it that never restarted
 * is put back first (Linux's launcher). Whatever can't be confirmed stays pending, both versions kept. An installed
 * Windows app's handoff script confirms the install itself and leaves its result in a file
 * (`consumeInstalledResult`); while it is still armed, it is left to finish.
 */
export async function settleInterruptedSwitch(
  installer: BaseInstaller,
  staleAfterMs: number,
  now = Date.now(),
  readVersion: VersionReader = readFileVersion
): Promise<void> {
  const root = installer.root
  const target = installer.target
  if (!readJournal(root).pending) return
  const installed = target.platform === 'win32' && target.shape === 'installed'
  if (installed) {
    await consumeInstalledResult(installer, readVersion)
    // Its script still runs, or is armed for the next sign-in, or its result waits for the lock: it settles it.
    if (installedHandoffUnderway(root) || readHandoffResult(root)) return
  }
  const pending = readJournal(root).pending
  if (!pending) return
  if (now - pending.at < staleAfterMs) return
  // Its handoff still runs: it settles the switch itself, with the reason.
  if (pending.handoff !== undefined && pending.handoff !== process.pid && processAlive(pending.handoff)) return
  // Nothing else may switch meanwhile; a lock still held by a live process means that process is on it.
  clearGoneInstallFolderLock({ folder: installer.lockFolder, directory: lockDirectory() })
  const release = installer.lock('install')
  if (!release) return
  const current = installer.current
  const settle = (reason?: string) => settleSwitch(root, current, reason, [pointerVersion(target)])
  try {
    if (installed) {
      // No script result and nothing armed: the service runs from the folder; settled once the folder holds it.
      if ((current === pending.to || current === pending.from) && carriesVersion(await readVersion(join(target.installDir, 'Mousse.exe')).catch(() => ''), current))
        settle(current === pending.to ? undefined : (pending.failure ?? 'The update was interrupted before the service restarted.'))
    } else if (current === pending.to) {
      if (await pointsAt(target, current)) settle()
    } else if (current === pending.from) {
      if (installer.switchesAtActivate && !(await pointsAt(target, current))) await switchTo(target, current, process.env).catch(() => undefined)
      if (await pointsAt(target, current)) settle(pending.failure ?? 'The update was interrupted before the service restarted.')
    }
    if (!readJournal(root).pending && target.platform === 'darwin') removeLeftAside(target.app)
  } finally {
    release()
  }
}

/**
 * After a restart: the request a switch carried out, when its restart failed and the previous version came back,
 * answers `update.status` again with the reason (`RemoteUpdates.restoreFailed`): Update everywhere and the Devices
 * dialog of the computer that asked read it as soon as they reach this one. Each request is restored once (`done`
 * holds the ids restored); returns whether it restored one now.
 */
export function restoreFailedRequest(installer: BaseInstaller, hub: RemoteUpdates, done: Set<string> = new Set()): boolean {
  const last = readJournal(installer.root).last
  if (!last?.request || last.result === 'updated' || done.has(last.request.id)) return false
  const restored = hub.restoreFailed({
    id: last.request.id,
    node: last.request.node,
    version: last.to,
    detail: last.reason ?? 'The new version did not start; the previous one runs again.',
    at: last.at,
    rollback: last.kind === 'rollback'
  })
  if (restored) done.add(last.request.id)
  return restored
}

/**
 * Follows a pending switch from inside the service: each tick settles what can be settled (an installed Windows
 * app's result as soon as its script wrote it; a switch whose handoff is gone once it is stale) and answers a failed
 * request for the computer that asked. It keeps going while a switch is pending or a result waits, whatever an older
 * failure restored meanwhile, and stops once no switch is pending. Returns whether to keep watching.
 */
export async function switchWatchTick(
  installer: BaseInstaller,
  hub: RemoteUpdates,
  restored: Set<string>,
  staleAfterMs: number,
  readVersion: VersionReader = readFileVersion
): Promise<boolean> {
  await settleInterruptedSwitch(installer, staleAfterMs, Date.now(), readVersion)
  restoreFailedRequest(installer, hub, restored)
  return !!readJournal(installer.root).pending
}

let watching: ReturnType<typeof setTimeout> | null = null

/** Runs `switchWatchTick` every few seconds until it says nothing is left; one watcher at a time. */
function watchSwitch(installer: BaseInstaller, hub: RemoteUpdates, restored: Set<string>, staleAfterMs: number, log: (line: string) => void): void {
  if (watching) return
  const tick = () => {
    void switchWatchTick(installer, hub, restored, staleAfterMs)
      .catch((error: unknown) => {
        log(`self-update: ${error instanceof Error ? error.message : String(error)}`)
        return true
      })
      .then((again) => {
        watching = again && active ? setTimeout(tick, 3_000) : null
        watching?.unref()
      })
  }
  watching = setTimeout(tick, 0)
  watching.unref()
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
    const restored = new Set<string>()
    const agent = new HeadlessUpdateAgent({
      hub: input.hub,
      installer,
      limits,
      handoff: async ({ from, to, kind }) =>
        spawnHandoff({
          home: input.home,
          target: installer.target,
          from,
          to,
          kind,
          supervisor: await ownSupervisor(input.home, installer.target),
          timeoutMs: limits.restartMs,
          lockHolder: process.pid
        })
    })
    agent.start()
    active = { agent, installer }
    // A switch this service came up in (or one a handoff still finishes) is followed until it settles.
    watchSwitch(installer, input.hub, restored, staleAfter, input.log)
    input.log(`self-update: installs updates of ${installer.root} (${installer.target.platform})`)
  } catch (error) {
    input.log(`self-update: not started: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function stopSelfInstall(): void {
  active?.agent.stop()
  active = null
  if (watching) clearTimeout(watching)
  watching = null
}
