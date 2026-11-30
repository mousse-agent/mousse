import { createInterface } from 'node:readline/promises'
import type { ParsedArgs } from '../parseArgs'
import { exitWithError, writeOutput } from '../output'
import { resolveMousseHome } from '../paths'
import { canonicalizeHome } from '../mmsRuntime'
import { UPDATE_HELP } from '../help'
import { channelForVersion } from '../../shared/updates'
import { isReleaseVersion, remoteUpdateLimits, type RemoteUpdateStatus } from '../../shared/remoteUpdates'
import { mousseVersion } from '../../mms/appVersion'
import { detectSelfInstall } from '../../mms/updates/selfInstall'
import { fetchText } from '../../mms/updates/selfInstall/download'
import { messageOf, type BaseInstaller } from '../../mms/updates/selfInstall/installer'
import { readJournal, type SwitchKind } from '../../mms/updates/selfInstall/linuxLayout'
import { newestRelease, refuseTarget, releaseFeed } from '../../mms/updates/selfInstall/releaseAssets'
import { detectSupervisor, readyService, runHandoff, waitForVersion } from '../../mms/updates/selfInstall/handoff'
import { SELF_UPDATE_METHODS, type SelfUpdateInfo } from '../../mms/updates/selfInstall/rpc'
import { describeSupervisor, parseSupervisor, parseTarget } from '../../mms/updates/selfInstall/target'

type Mode = ParsedArgs['globals']['mode']
/** How often the command reads the request's progress. */
const POLL_MS = 200
const RESULT_TEXT = { updated: 'done', rolled_back: 'rolled back', failed: 'failed' } as const

/**
 * `mousse-cli update`: this computer's Mousse, without its desktop app (docs/releases.md, "Updating Mousse without
 * its desktop app"). `install` goes through the running service, as a request from another computer does; with no
 * service running it installs here. `rollback` switches back to the version kept from before.
 */
export async function runUpdate(args: ParsedArgs): Promise<void> {
  const { globals, subcommand } = args
  const mode = globals.mode
  if (!subcommand || subcommand === 'help' || globals.help) {
    process.stdout.write(UPDATE_HELP)
    return
  }
  const home = canonicalizeHome(resolveMousseHome(globals.homeDir || undefined))
  switch (subcommand) {
    case 'status':
      return status(home, mode)
    case 'check':
      return check(mode)
    case 'install':
      return install(home, args.positional[0], args.flags.has('yes'), mode)
    case 'rollback':
      return rollback(home, args.flags.has('yes'), mode)
    case 'handoff':
      return handoff(home, args)
    default:
      exitWithError(`Unknown update subcommand: ${subcommand}`, mode)
  }
}

/** One line of progress in text mode; JSON mode prints the result only. */
function say(mode: Mode, line: string): void {
  if (mode !== 'json') process.stdout.write(`${line}\n`)
}

function support(): { installer: BaseInstaller } | { reason: string } {
  const detected = detectSelfInstall()
  return detected.ok ? { installer: detected.installer } : { reason: detected.reason }
}

/** Where the install is and how it starts, in a few words. */
function describe(installer: BaseInstaller): string {
  const t = installer.target
  switch (t.platform) {
    case 'linux':
      return `${t.root} (${t.flavor}, launcher ${t.launcher})`
    case 'darwin':
      return `${t.app} (versions kept in ${t.root})`
    case 'win32':
      return t.shape === 'portable' ? `${t.exe} (portable; versions kept in ${t.root})` : `${t.installDir} (installed; setup programs kept in ${t.root})`
  }
}

async function newest(): Promise<string> {
  const list = JSON.parse(await fetchText(releaseFeed().releasesUrl, 4 * 1024 * 1024)) as unknown
  const found = newestRelease(list, channelForVersion(mousseVersion()))
  if (!found) throw new Error('No release was found on this channel.')
  return found
}

async function status(home: string, mode: Mode): Promise<void> {
  const version = mousseVersion()
  const found = support()
  const service = readyService(home)
  const installer = 'installer' in found ? found.installer : undefined
  const journal = installer ? readJournal(installer.root) : undefined
  const supervisor = service ? await detectSupervisor(home) : undefined
  const out = {
    version,
    channel: channelForVersion(version),
    selfUpdate: !!installer,
    ...('reason' in found ? { reason: found.reason } : {}),
    ...(installer ? { install: installer.target } : {}),
    previous: installer?.rollbackVersion() ?? null,
    pending: journal?.pending ?? null,
    last: journal?.last ?? null,
    service: service ? { running: true, pid: service.pid, version: service.version ?? null, supervisor } : { running: false }
  }
  writeOutput(mode, out, () =>
    [
      `Mousse ${version} (${out.channel})`,
      installer ? `Installs its own updates: ${describe(installer)}` : `Does not install its own updates: ${out.reason}`,
      `Roll back to: ${out.previous ?? 'nothing kept'}`,
      ...(out.pending ? [`Switch under way: ${out.pending.from} → ${out.pending.to}`] : []),
      ...(out.last
        ? [`Last ${out.last.kind}: ${out.last.from} → ${out.last.to}: ${RESULT_TEXT[out.last.result]}${out.last.reason ? ` (${out.last.reason})` : ''}`]
        : []),
      service ? `Service: running ${service.version ?? 'unknown version'}, pid ${service.pid} (${describeSupervisor(supervisor!)})` : 'Service: not running'
    ].join('\n')
  )
}

async function check(mode: Mode): Promise<void> {
  const version = mousseVersion()
  say(mode, `Checking for updates (${channelForVersion(version)})…`)
  let latest: string
  try {
    latest = await newest()
  } catch (error) {
    exitWithError(`Checking failed: ${messageOf(error)}`, mode)
  }
  const available = !refuseTarget(version, latest)
  writeOutput(mode, { version, latest, available }, () => (available ? `Update available: ${version} → ${latest}` : `Up to date (${version}; newest ${latest}).`))
}

async function confirmTurns(turns: number, yes: boolean, mode: Mode): Promise<boolean> {
  if (turns <= 0 || yes) return true
  const what = `${turns} turn${turns === 1 ? ' is' : 's are'} running; the restart stops ${turns === 1 ? 'it' : 'them'}.`
  if (mode === 'json' || !process.stdin.isTTY) exitWithError(`${what} Run again with --yes to restart anyway.`, mode)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/iu.test((await rl.question(`${what} Continue? [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

const STEP_TEXT: Record<string, string> = {
  checking: 'Checking the release',
  downloading: 'Downloading',
  verifying: 'Verifying the checksum',
  unpacking: 'Unpacking',
  testing: 'Testing the new version',
  installing: 'Installing',
  restarting: 'Restarting the service'
}

async function install(home: string, wanted: string | undefined, yes: boolean, mode: Mode): Promise<void> {
  const current = mousseVersion()
  if (wanted !== undefined && !isReleaseVersion(wanted)) exitWithError(`${wanted} is not a release version.`, mode)
  let target = wanted
  if (!target) {
    say(mode, 'Checking for updates…')
    try {
      target = await newest()
    } catch (error) {
      exitWithError(`Checking failed: ${messageOf(error)}`, mode)
    }
  }
  const refused = refuseTarget(current, target)
  if (refused) {
    if (!wanted) return writeOutput(mode, { version: current, latest: target, updated: false }, () => `Up to date (${current}).`)
    exitWithError(refused, mode)
  }
  if (readyService(home)) return installThroughService(home, target, yes, mode)
  const found = support()
  if ('reason' in found) exitWithError(found.reason, mode)
  // No service runs: install here; it starts on the new version next time.
  const { installer } = found
  let last = ''
  const result = await installer.prepare(target, {
    step: (step) => {
      if (step !== last) say(mode, `${STEP_TEXT[step] ?? step}…`)
      last = step
    }
  })
  if (!result.ok) exitWithError(`Failed: ${result.detail}`, mode)
  const switched = installer.activate(target, 'update')
  try {
    const done = await runHandoff({
      home,
      target: installer.target,
      from: switched.from,
      to: target,
      kind: 'update',
      supervisor: { kind: 'none' },
      timeoutMs: remoteUpdateLimits().restartMs,
      lockHolder: process.pid,
      switched: installer.switchesAtActivate,
      log: () => undefined
    })
    if (!done.ok) exitWithError(`Failed: ${done.reason}`, mode)
  } finally {
    switched.release()
  }
  writeOutput(mode, { version: target, from: switched.from, updated: true, service: 'not running' }, () =>
    `Installed ${target} (was ${switched.from}). The service is not running; it starts on ${target}.`
  )
}

async function installThroughService(home: string, target: string, yes: boolean, mode: Mode): Promise<void> {
  const { connectDaemonClient } = await import('../daemonClient')
  const client = await connectDaemonClient({ homeDir: home, disableAutoStart: true })
  const started = Date.now()
  let job: string | undefined
  // Read before the switch: once the new version starts, this program is no longer the one that runs.
  let root: string | undefined
  const limits = remoteUpdateLimits()
  try {
    const info = await client.request<SelfUpdateInfo>(SELF_UPDATE_METHODS.info, {})
    root = info.install?.root
    if (info.installer === 'none') exitWithError(info.reason ?? 'This computer does not install updates now.', mode)
    if (info.installer === 'app') say(mode, 'The desktop app installs this update.')
    let state = await client.request<RemoteUpdateStatus>(SELF_UPDATE_METHODS.prepare, { version: target })
    job = state.job
    let shown = ''
    let lastPercent = -10
    const show = (s: RemoteUpdateStatus) => {
      const step = s.step ?? (s.phase === 'preparing' ? 'downloading' : '')
      if (step && step !== shown) say(mode, `${STEP_TEXT[step] ?? step}…`)
      shown = step || shown
      if (step === 'downloading' && s.percent !== undefined && s.percent >= lastPercent + 10) {
        say(mode, `  ${s.percent}%`)
        lastPercent = s.percent
      }
    }
    while (state.phase === 'preparing') {
      show(state)
      await sleep(POLL_MS)
      state = await client.request<RemoteUpdateStatus>(SELF_UPDATE_METHODS.status, { job })
    }
    if (state.phase !== 'ready') fail(state, mode)
    if (!(await confirmTurns(state.runningTurns, yes, mode))) {
      await client.request(SELF_UPDATE_METHODS.cancel, { job }).catch(() => undefined)
      exitWithError('Cancelled; nothing was installed.', mode)
    }
    state = await client.request<RemoteUpdateStatus>(SELF_UPDATE_METHODS.install, { job, runningTurns: state.runningTurns })
    // Until the service stops for the restart.
    while (!['failed', 'cancelled'].includes(state.phase) && state.step !== 'restarting') {
      show(state)
      await sleep(POLL_MS)
      try {
        state = await client.request<RemoteUpdateStatus>(SELF_UPDATE_METHODS.status, { job })
      } catch {
        break
      }
    }
    if (state.phase === 'failed' || state.phase === 'cancelled') fail(state, mode)
    show({ ...state, step: 'restarting' })
  } finally {
    await client.close().catch(() => undefined)
  }
  const settled = () => (root ? readJournal(root).last : undefined)
  // Until the new version is ready, or the handoff put the previous one back.
  const pid = await waitForVersion(home, target, 2 * limits.restartMs + 60_000, {
    until: () => {
      const last = settled()
      return !!last && last.to === target && last.at >= started - 1000 && last.result !== 'updated' && !!readyService(home)
    }
  })
  if (pid !== undefined) return writeOutput(mode, { version: target, updated: true, pid }, () => `Mousse ${target} is running (pid ${pid}).`)
  const last = settled()
  exitWithError(
    last && last.to === target && last.result !== 'updated'
      ? `Failed: ${(last.reason ?? 'The new version did not start.').replace(/\.?$/, '.')} ${last.from} runs again.`
      : `Mousse ${target} did not report ready; run mousse-cli update status.`,
    mode
  )
}

function fail(state: RemoteUpdateStatus, mode: Mode): never {
  exitWithError(`Failed: ${state.detail ?? state.error ?? state.phase}`, mode)
}

async function rollback(home: string, yes: boolean, mode: Mode): Promise<void> {
  const found = support()
  if ('reason' in found) exitWithError(found.reason, mode)
  const { installer } = found
  const target = installer.rollbackVersion()
  if (!target) exitWithError(`No previous version is kept in ${installer.root}.`, mode)
  if (installer.target.platform === 'win32' && installer.target.shape === 'installed')
    exitWithError('An installed Windows app is rolled back from another computer (Settings → Devices → Roll back), which runs its kept setup program.', mode)
  const supervisor = await detectSupervisor(home)
  if (supervisor.kind !== 'none') {
    const turns = await runningTurns(home)
    if (!(await confirmTurns(turns, yes, mode))) exitWithError('Cancelled; nothing changed.', mode)
  }
  say(mode, `Rolling back ${installer.current} → ${target}…`)
  const switched = installer.activate(target, 'rollback')
  try {
    const result = await runHandoff({
      home,
      target: installer.target,
      from: switched.from,
      to: target,
      kind: 'rollback',
      supervisor,
      timeoutMs: remoteUpdateLimits().restartMs,
      lockHolder: process.pid,
      switched: installer.switchesAtActivate,
      log: (line) => say(mode, line)
    })
    if (!result.ok) exitWithError(`Failed: ${result.reason}`, mode)
  } finally {
    switched.release()
  }
  writeOutput(mode, { version: target, from: switched.from, rolledBack: true, supervisor: supervisor.kind }, () => `Rolled back to ${target}.`)
}

async function runningTurns(home: string): Promise<number> {
  try {
    const { connectDaemonClient } = await import('../daemonClient')
    const client = await connectDaemonClient({ homeDir: home, disableAutoStart: true })
    try {
      return (await client.request<SelfUpdateInfo>(SELF_UPDATE_METHODS.info, {})).runningTurns
    } finally {
      await client.close().catch(() => undefined)
    }
  } catch {
    return 0
  }
}

/** Run by the service it restarts (`spawnHandoff`), outside it, from a kept version it never replaces. */
async function handoff(home: string, args: ParsedArgs): Promise<void> {
  const flag = (name: string): string => {
    const value = args.flags.get(name)
    if (typeof value !== 'string' || !value) throw new Error(`--${name} is required`)
    return value
  }
  const target = parseTarget(flag('target'))
  const supervisor = parseSupervisor(flag('supervisor'))
  const from = flag('from')
  const to = flag('to')
  const kind = flag('kind') as SwitchKind
  const lockHolder = Number(flag('lock-holder'))
  if (!isReleaseVersion(from) || !isReleaseVersion(to)) throw new Error('--from and --to must be versions')
  if (kind !== 'update' && kind !== 'rollback') throw new Error('--kind must be update or rollback')
  if (!Number.isSafeInteger(lockHolder) || lockHolder <= 0) throw new Error('--lock-holder must be a process id')
  // What the switch needs later is loaded now: on macOS the handoff's own bundle is never moved, but nothing is
  // left to load lazily from disk while the service is down either.
  await import('../daemonShutdown')
  await import('../../mms/protocol/client')
  const stamp = () => new Date().toISOString()
  const result = await runHandoff({
    home,
    target,
    from,
    to,
    kind,
    supervisor,
    timeoutMs: remoteUpdateLimits().restartMs,
    lockHolder,
    switched: target.platform === 'linux',
    log: (line) => process.stdout.write(`${stamp()} ${line}\n`)
  })
  process.exitCode = result.ok ? 0 : 1
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
