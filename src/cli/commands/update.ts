import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import type { ParsedArgs } from '../parseArgs'
import { writeOutput } from '../output'
import { resolveMousseHome } from '../paths'
import { canonicalizeHome, readyService } from '../../mms/ownership/MmsOwnerLease'
import { UPDATE_HELP } from '../help'
import { channelForVersion } from '../../shared/updates'
import { isReleaseVersion, remoteUpdateLimits, type RemoteUpdateStatus } from '../../shared/remoteUpdates'
import { mousseVersion } from '../../mms/appVersion'
import { consumeInstalledResult, detectSelfInstall } from '../../mms/updates/selfInstall'
import { fetchText } from '../../mms/updates/selfInstall/download'
import { messageOf, settleSwitch, type BaseInstaller } from '../../mms/updates/selfInstall/installer'
import { readJournal, type SwitchKind } from '../../mms/updates/selfInstall/linuxLayout'
import { newestRelease, refuseTarget, releaseFeed } from '../../mms/updates/selfInstall/releaseAssets'
import { detectSupervisor, pointerVersion, pointsAt, runHandoff, spawnHandoff, switchTo, waitForVersion } from '../../mms/updates/selfInstall/handoff'
import { SELF_UPDATE_METHODS, type SelfUpdateInfo } from '../../mms/updates/selfInstall/rpc'
import { describeSupervisor, parseSupervisor, parseTarget, type Supervisor } from '../../mms/updates/selfInstall/target'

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
      throw new Error(`Unknown update subcommand: ${subcommand}`)
  }
}

/** One line of progress in text mode; JSON mode prints the result only. */
function say(mode: Mode, line: string): void {
  if (mode !== 'json') process.stdout.write(`${line}\n`)
}

async function support(): Promise<{ installer: BaseInstaller } | { reason: string }> {
  const detected = detectSelfInstall()
  if (!detected.ok) return { reason: detected.reason }
  // An installed Windows app's handoff that ended while no service ran left its result for whoever comes first.
  await consumeInstalledResult(detected.installer).catch(() => false)
  return { installer: detected.installer }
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

/** The newest release this computer can install; the version that runs when no release has its file. */
async function newest(): Promise<string> {
  const list = JSON.parse(await fetchText(releaseFeed().releasesUrl, 4 * 1024 * 1024)) as unknown
  const version = mousseVersion()
  const channel = channelForVersion(version)
  const any = newestRelease(list, channel)
  if (!any) throw new Error('No release was found on this channel.')
  const detected = detectSelfInstall()
  // No release has an Intel Mac file any more: it is still shown newer versions, and installing one says why it can't.
  if (!detected.ok || (detected.installer.target.platform === 'darwin' && detected.installer.target.arch === 'x64')) return any
  return newestRelease(list, channel, (release) => detected.installer.assetName(release)) ?? version
}

async function status(home: string, mode: Mode): Promise<void> {
  const version = mousseVersion()
  const found = await support()
  const service = await readyService(home)
  const installer = 'installer' in found ? found.installer : undefined
  const journal = installer ? readJournal(installer.root) : undefined
  const supervisor = service ? await detectSupervisor(home, installer?.target) : undefined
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
      ...(out.pending
        ? [`Switch under way: ${out.pending.from} → ${out.pending.to}${out.pending.failure ? ` (failed, not yet confirmed back: ${out.pending.failure})` : ''}`]
        : []),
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
    throw new Error(`Checking failed: ${messageOf(error)}`)
  }
  const available = !refuseTarget(version, latest)
  writeOutput(mode, { version, latest, available }, () => (available ? `Update available: ${version} → ${latest}` : `Up to date (${version}; newest ${latest}).`))
}

async function confirmTurns(turns: number, yes: boolean, mode: Mode): Promise<boolean> {
  if (turns <= 0 || yes) return true
  const what = `${turns} turn${turns === 1 ? ' is' : 's are'} running; the restart stops ${turns === 1 ? 'it' : 'them'}.`
  if (mode === 'json' || !process.stdin.isTTY) throw new Error(`${what} Run again with --yes to restart anyway.`)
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
  if (wanted !== undefined && !isReleaseVersion(wanted)) throw new Error(`${wanted} is not a release version.`)
  let target = wanted
  if (!target) {
    say(mode, 'Checking for updates…')
    try {
      target = await newest()
    } catch (error) {
      throw new Error(`Checking failed: ${messageOf(error)}`)
    }
  }
  const refused = refuseTarget(current, target)
  if (refused) {
    if (!wanted) return writeOutput(mode, { version: current, latest: target, updated: false }, () => `Up to date (${current}).`)
    throw new Error(refused)
  }
  if (await readyService(home)) return installThroughService(home, target, yes, mode)
  const found = await support()
  if ('reason' in found) throw new Error(found.reason)
  // No service runs: install here; it starts on the new version next time.
  const { installer } = found
  const result = await installer.prepare(target, { step: stepPrinter(mode) })
  if (!result.ok) throw new Error(`Failed: ${result.detail}`)
  const done = await switchOutside(home, installer, target, 'update', { kind: 'none' }, mode)
  writeOutput(mode, { version: target, from: installer.current, updated: done, service: 'not running' }, () =>
    done
      ? `Installed ${target} (was ${installer.current}). The service is not running; it starts on ${target}.`
      : `Installing ${target} continues outside this command; mousse-cli update status shows how it ended.`
  )
}

/** Prints each step once, in text mode. */
function stepPrinter(mode: Mode): (step: string) => void {
  let last = ''
  return (step) => {
    if (step !== last) say(mode, `${STEP_TEXT[step] ?? step}…`)
    last = step
  }
}

/**
 * Journals the switch and hands it to the handoff outside this command (`spawnHandoff`), as the service does. On
 * Windows this command's own program is among the files replaced (the portable file, the installed folder), so it
 * ends here and the handoff waits for it to; elsewhere it waits for the switch to settle and says how it ended.
 * Returns true once it settled as done; exits with the reason when it did not; false on Windows.
 */
async function switchOutside(home: string, installer: BaseInstaller, target: string, kind: SwitchKind, supervisor: Supervisor, mode: Mode): Promise<boolean> {
  const started = Date.now()
  const limits = remoteUpdateLimits()
  const switched = await installer.activate(target, kind)
  try {
    await spawnHandoff({
      home,
      target: installer.target,
      from: switched.from,
      to: target,
      kind,
      supervisor,
      timeoutMs: limits.restartMs,
      lockHolder: process.pid,
      ...(process.platform === 'win32' ? { waitPids: [process.pid, process.ppid] } : {})
    })
  } catch (error) {
    // Nothing started: what starts is put back and the switch settles.
    if (installer.switchesAtActivate) await switchTo(installer.target, switched.from, process.env).catch(() => undefined)
    if (!installer.switchesAtActivate || (await pointsAt(installer.target, switched.from)))
      settleSwitch(installer.root, switched.from, `The handoff could not start: ${messageOf(error)}`, [pointerVersion(installer.target)])
    switched.release()
    throw new Error(`Failed: the handoff could not start: ${messageOf(error)}`)
  }
  // The handoff takes the install lock over from this command; it is never let go here.
  if (process.platform === 'win32') return false
  say(mode, `${STEP_TEXT.restarting}…`)
  const deadline = started + 2 * limits.restartMs + 120_000
  for (;;) {
    const journal = readJournal(installer.root)
    const last = journal.last
    if (!journal.pending && last && last.to === target && last.at >= started - 1000) {
      if (last.result === 'updated') return true
      throw new Error(`Failed: ${(last.reason ?? 'The new version did not start.').replace(/\.?$/u, '.')} ${last.from} runs again.`)
    }
    if (journal.pending?.failure) throw new Error(`Failed: ${journal.pending.failure} Both versions are kept; run mousse-cli update status.`)
    if (Date.now() > deadline) throw new Error('The switch did not settle in time; run mousse-cli update status.')
    await sleep(POLL_MS * 5)
  }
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
    if (info.installer === 'none') throw new Error(info.reason ?? 'This computer does not install updates now.')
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
    if (state.phase !== 'ready') fail(state)
    if (!(await confirmTurns(state.runningTurns, yes, mode))) {
      await client.request(SELF_UPDATE_METHODS.cancel, { job }).catch(() => undefined)
      throw new Error('Cancelled; nothing was installed.')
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
    if (state.phase === 'failed' || state.phase === 'cancelled') fail(state)
    show({ ...state, step: 'restarting' })
  } finally {
    await client.close().catch(() => undefined)
  }
  // On Windows this command's program is among the files the handoff replaces: it ends now, so it doesn't hold them.
  if (process.platform === 'win32')
    return writeOutput(mode, { version: target, restarting: true }, () => `The service restarts on ${target} outside this command; mousse-cli update status shows how it ended.`)
  const settled = () => (root ? readJournal(root).last : undefined)
  // Until the new version is ready, or the handoff put the previous one back.
  const pid = await waitForVersion(home, target, 2 * limits.restartMs + 60_000, {
    until: async () => {
      const last = settled()
      return !!last && last.to === target && last.at >= started - 1000 && last.result !== 'updated' && !!(await readyService(home))
    }
  })
  if (pid !== undefined) return writeOutput(mode, { version: target, updated: true, pid }, () => `Mousse ${target} is running (pid ${pid}).`)
  const last = settled()
  throw new Error(
    last && last.to === target && last.result !== 'updated'
      ? `Failed: ${(last.reason ?? 'The new version did not start.').replace(/\.?$/, '.')} ${last.from} runs again.`
      : `Mousse ${target} did not report ready; run mousse-cli update status.`
  )
}

function fail(state: RemoteUpdateStatus): never {
  throw new Error(`Failed: ${state.detail ?? state.error ?? state.phase}`)
}

async function rollback(home: string, yes: boolean, mode: Mode): Promise<void> {
  const found = await support()
  if ('reason' in found) throw new Error(found.reason)
  const { installer } = found
  const target = installer.rollbackVersion()
  if (!target) throw new Error(`No previous version is kept in ${installer.root}.`)
  const supervisor = await detectSupervisor(home, installer.target)
  if (supervisor.kind !== 'none') {
    const turns = await runningTurns(home)
    if (!(await confirmTurns(turns, yes, mode))) throw new Error('Cancelled; nothing changed.')
  }
  say(mode, `Rolling back ${installer.current} → ${target}…`)
  // The kept version is used only while it still matches its release; otherwise it is downloaded and checked again.
  const prepared = await installer.prepare(target, { step: stepPrinter(mode) }, undefined, { rollback: true })
  if (!prepared.ok) throw new Error(`Failed: ${prepared.detail}`)
  say(mode, `Switching to ${target} (${describeSupervisor(supervisor)}).`)
  const done = await switchOutside(home, installer, target, 'rollback', supervisor, mode)
  writeOutput(mode, { version: target, from: installer.current, rolledBack: done, supervisor: supervisor.kind }, () =>
    done ? `Rolled back to ${target}.` : `Rolling back to ${target} continues outside this command; mousse-cli update status shows how it ended.`
  )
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
  // On Windows the handoff reads its input from a file: JSON on a command line does not survive PowerShell's quoting.
  const inputFile = args.flags.get('input')
  const raw: Record<string, unknown> =
    typeof inputFile === 'string' && inputFile
      ? (JSON.parse(readFileSync(inputFile, 'utf8')) as Record<string, unknown>)
      : {
          home,
          target: flag('target'),
          supervisor: flag('supervisor'),
          from: flag('from'),
          to: flag('to'),
          kind: flag('kind'),
          lockHolder: Number(flag('lock-holder')),
          waitPids: typeof args.flags.get('wait-pids') === 'string' ? String(args.flags.get('wait-pids')).split(',').map(Number) : []
        }
  const target = parseTarget(typeof raw.target === 'string' ? raw.target : JSON.stringify(raw.target))
  const supervisor = parseSupervisor(typeof raw.supervisor === 'string' ? raw.supervisor : JSON.stringify(raw.supervisor))
  const from = raw.from
  const to = raw.to
  const kind = raw.kind as SwitchKind
  const lockHolder = Number(raw.lockHolder)
  const waitPids = Array.isArray(raw.waitPids) ? raw.waitPids.map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0).slice(0, 8) : []
  const handoffHome = typeof raw.home === 'string' && raw.home ? raw.home : home
  const logFile = typeof raw.log === 'string' && raw.log ? raw.log : undefined
  if (!isReleaseVersion(from) || !isReleaseVersion(to)) throw new Error('--from and --to must be versions')
  if (kind !== 'update' && kind !== 'rollback') throw new Error('--kind must be update or rollback')
  if (!Number.isSafeInteger(lockHolder) || lockHolder <= 0) throw new Error('--lock-holder must be a process id')
  // What the switch needs later is loaded now: on macOS the handoff's own bundle is never moved, but nothing is
  // left to load lazily from disk while the service is down either.
  await import('../daemonShutdown')
  await import('../../mms/protocol/client')
  const stamp = () => new Date().toISOString()
  const result = await runHandoff({
    home: handoffHome,
    target,
    from,
    to,
    kind,
    supervisor,
    timeoutMs: remoteUpdateLimits().restartMs,
    lockHolder,
    waitPids,
    switched: target.platform === 'linux',
    log: (line) => (logFile ? appendFileSync(logFile, `${stamp()} ${line}\n`) : process.stdout.write(`${stamp()} ${line}\n`))
  })
  process.exitCode = result.ok ? 0 : 1
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
