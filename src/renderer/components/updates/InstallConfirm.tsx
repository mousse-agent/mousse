import { useEffect, useRef, useState } from 'react'
import { isTurnActivePhase } from '../../../shared/types'
import { computersCount, rolloutTargets, type RolloutRow } from '../../../shared/updateRollout'
import { rolloutActions, rowReason, rowStatus, rowTone, useRolloutStore } from '../../lib/updateRollout'
import { computerUpdateRows, computersUsingThis, oneWayNodes, type ComputerUpdateRow } from '../../lib/updateEverywhere'
import { useComputersStore } from '../../lib/computers'
import type { Device } from '../../lib/netDevices'
import { formatVersion } from '../providers/providerView'
import { useEngineStatus } from '../netEngine/useEngineStatus'
import type { UpdateState } from '../../../shared/updates'
import type { NetEngineStatus } from '../../../shared/netEngine/local'
import { useAppStore } from '../../stores/appStore'
import { updateActions, useUpdateStore } from '../../stores/updateStore'
import { FixedReports } from '../bugReports/FiledReports'
import { Modal } from '../ui/Modal'
import { secondsUntilUpdate, useUpdateCountdownClock } from './RemoteUpdateToast'
import '../../styles/updates.css'

/** What else the install stops, besides this app's own service: everything that runs from the install folder. */
const OTHER_PROCESSES_DETAIL =
  'The installer cannot replace files that are in use. Services of other Mousse homes stop, and their running turns are interrupted. MCP hosts, bridges and mousse-cli commands using this install stop as well.'

/**
 * The turns a restart of this computer stops: this window's count at once, then the service's count across every
 * profile while the prompt is open.
 */
function useRunningTurns(open: boolean): number {
  const here = useAppStore((s) => Object.values(s.turnStates).filter((turn) => isTurnActivePhase(turn.phase)).length)
  const [service, setService] = useState<number | null>(null)
  // Cleared only when the prompt closes: a change here keeps the last count until the service answers again.
  useEffect(() => {
    if (!open) setService(null)
  }, [open])
  useEffect(() => {
    if (!open) return
    let live = true
    window.mousse?.updates?.runningTurns?.()
      .then((count) => {
        if (live) setService(typeof count === 'number' ? count : null)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [open, here])
  return service ?? here
}

/**
 * Restart to update, from a click: installs at once when the restart interrupts nothing (no running turn on this
 * computer, no other computer using it); otherwise `ask` opens InstallConfirm, which names what it interrupts.
 */
export async function restartToUpdate(ask: () => void): Promise<void> {
  if (await restartInterrupts()) ask()
  else void updateActions.install()
}

/** Whether a restart now would stop a turn or cut off another computer; an answer that cannot be read counts as yes. */
async function restartInterrupts(): Promise<boolean> {
  if (Object.values(useAppStore.getState().turnStates).some((turn) => isTurnActivePhase(turn.phase))) return true
  let turns: number | null = null
  try { turns = (await window.mousse?.updates?.runningTurns?.()) ?? null } catch { turns = null }
  if (turns !== 0) return true
  let status: NetEngineStatus | undefined
  try { status = await window.mousse?.platformRequest?.request<NetEngineStatus>('netEngine.status', {}) } catch { status = undefined }
  return computersUsingThis(useComputersStore.getState().devices, status?.on ? status : undefined).length > 0
}

/**
 * The restart that installs a downloaded update, asked about only when it interrupts work (`restartToUpdate`). Used
 * by the downloads popover and Settings, General. One line when
 * nothing else is affected; otherwise one row for each thing the restart touches, only those that apply: this
 * computer, the turns it stops, and each computer using this one.
 */
export function InstallConfirm({ open, version, onClose }: { open: boolean; version: string; onClose: () => void }) {
  const turns = useRunningTurns(open)
  return (
    <Modal open={open} title={`${formatVersion(version) ?? version} is ready`} onClose={onClose} className="update-prompt" footer={<>
      <button type="button" className="btn btn-ghost" onClick={onClose}>Later</button>
      <button type="button" className="btn btn-primary" onClick={() => { onClose(); void updateActions.install() }}>Restart now</button>
    </>}>
      {open && <FixedReports />}
      {open && <RestartEffects version={version} turns={turns} />}
    </Modal>
  )
}

function RestartEffects({ version, turns }: { version: string; turns: number }) {
  const current = useUpdateStore((s) => s.currentVersion)
  const devices = useComputersStore((s) => s.devices)
  const { status } = useEngineStatus()
  const users = computersUsingThis(devices, status?.on ? status : undefined)
  if (turns === 0 && users.length === 0)
    return <p className="update-prompt-line" title={OTHER_PROCESSES_DETAIL}>Mousse restarts to finish updating. It's back in a few seconds.</p>
  const from = formatVersion(current)
  return (
    <ul className="rollout-rows update-prompt-rows" aria-label="What the restart affects">
      <li className="rollout-row" title={OTHER_PROCESSES_DETAIL}>
        <span className="rollout-row-name">This computer</span>
        <span className="rollout-row-version">{from ? `${from} → ${formatVersion(version)}` : formatVersion(version)}</span>
        <span className="rollout-row-status">Back in a few seconds</span>
      </li>
      {turns > 0 && (
        // Nothing resumes by itself after a restart: each turn is marked interrupted and continued from its thread.
        <li className="rollout-row" data-tone="warn" title="Each one is marked interrupted. Continue it from its thread after the restart.">
          <span className="rollout-row-name">{turns === 1 ? '1 running turn' : `${turns} running turns`}</span>
          <span className="rollout-row-version" />
          <span className="rollout-row-status">Stop, continue them after</span>
        </li>
      )}
      {users.map((user) => (
        <li key={user.node} className="rollout-row" title={`${user.name} uses this computer and reconnects by itself.`}>
          <span className="rollout-row-name">{user.name}</span>
          <span className="rollout-row-version" />
          <span className="rollout-row-status">Reconnects after</span>
        </li>
      ))}
    </ul>
  )
}

/** The computers' rows for a rollout to `target`: the service's `rows` when given, else its plan once read. */
export function useComputerUpdateRows(target: string, rows?: readonly RolloutRow[]): ComputerUpdateRow[] {
  const devices: readonly Device[] = useComputersStore((s) => s.devices)
  const current = useUpdateStore((s) => s.currentVersion) || undefined
  const plan = useRolloutStore((s) => (s.planFor === target ? s.plan : undefined))
  const { status } = useEngineStatus()
  return computerUpdateRows({ devices, oneWay: oneWayNodes(status?.on ? status : undefined), plan: rows ?? plan, current, target, platform: window.mousse?.platform })
}

/**
 * Update everywhere's confirmation: what happens on each computer, then the skipped ones with their reason. Opening it
 * starts every computer downloading `version`. Closing before confirming drops the downloads. After confirming, the
 * same rows show the rollout's progress and closing dismisses the dialog.
 */
export function RolloutConfirm({ version, onClose }: { version: string; onClose: () => void }) {
  const [id, setId] = useState<string>()
  const [starting, setStarting] = useState(true)
  const [confirming, setConfirming] = useState(false)
  const [accepted, setAccepted] = useState(false)
  const rollout = useRolloutStore((s) => {
    const current = s.rollout
    if (current?.version !== version) return null
    return (id ? current.id === id : current.step === 'preparing' && current.confirmedAt === undefined) ? current : null
  })
  const plan = useRolloutStore((s) => (s.planFor === version ? s.plan : undefined))
  const error = useRolloutStore((s) => s.error)
  // Closed before the start answered: the rollout it started is dropped once it has.
  const closed = useRef(false)
  useEffect(() => {
    closed.current = false
    useRolloutStore.setState({ error: undefined })
    void rolloutActions.start(version).then((started) => {
      if (started && closed.current) void rolloutActions.cancel()
      if (!closed.current) setStarting(false)
    })
    return () => {
      closed.current = true
    }
  }, [version])
  useEffect(() => {
    if (accepted && !rollout) onClose()
  }, [accepted, rollout, onClose])
  if (accepted && !rollout) return null
  const service: readonly RolloutRow[] = rollout?.rows ?? plan ?? []
  const targets = rolloutTargets(service)
  const count = computersCount(targets.length)
  const turns = targets.reduce((sum, row) => sum + (row.runningTurns ?? 0), 0)
  const confirmed = rollout?.confirmedAt !== undefined
  const close = (): void => {
    if (confirming && !confirmed) return
    closed.current = true
    if (!starting && rollout && !confirmed) void rolloutActions.cancel()
    onClose()
  }
  const install = (): void => {
    if (!rollout || confirming) return
    setId(rollout.id)
    setConfirming(true)
    void rolloutActions.confirm(rollout).then((ok) => {
      setConfirming(false)
      setAccepted(ok)
    })
  }
  const to = formatVersion(version) ?? version
  const title = !confirmed ? `Update ${count}?` : rollout.step === 'done' ? 'Update results' : `Updating ${count}`
  return (
    <Modal open title={title} onClose={close} closeDisabled={confirming && !confirmed} className="update-prompt update-everywhere" footer={!confirmed &&
      <button type="button" className="btn btn-primary" disabled={!rollout || targets.length === 0 || starting || confirming} onClick={install}>Update {count}</button>
    }>
      <p className="update-prompt-target">Mousse {to}</p>
      <RolloutComputerRows version={version} plan={plan} live={rollout?.rows} />
      {error && <p className="rollout-error" role="alert">{error}</p>}
      {!confirmed && <p className="update-prompt-line" title={OTHER_PROCESSES_DETAIL}>{turns > 0
        ? `Updating will interrupt ${turns} running agent turn${turns === 1 ? '' : 's'}.`
        : 'Updating will interrupt any running agent turns.'}</p>}
    </Modal>
  )
}

/** What happens on each computer. The update list shows which version each computer currently runs. */
function RolloutComputerRows({ version, plan, live }: { version: string; plan?: readonly RolloutRow[]; live?: readonly RolloutRow[] }) {
  const rows = useComputerUpdateRows(version, live ?? plan).filter((row) => row.state !== 'up-to-date')
  const byNode = new Map((live ?? []).map((row) => [row.node, row]))
  const lastDeadline = live?.reduce((last, row) => Math.max(last, row.installAt ?? 0), 0) || undefined
  const now = useUpdateCountdownClock(lastDeadline)
  return (
    <ul className="rollout-rows" aria-label="Computers">
      {rows.map((row) => {
        const current = byNode.get(row.node)
        const skipped = row.state === 'blocked'
        const seconds = current?.installAt === undefined ? undefined : secondsUntilUpdate(current.installAt, now)
        const reason = current && rowReason(current)
        const detail = skipped ? row.detail ?? row.how : undefined
        return (
          <li key={row.node} className="rollout-row" data-tone={current && rowTone(current)} title={detail}>
            <span className="rollout-row-name">{row.name}</span>
            <span className="rollout-row-status">
              {skipped ? <><span>Skipped</span>{' '}<span>{row.plan}</span></>
                : seconds !== undefined && seconds > 0 ? <span role="timer" aria-label={`${seconds} seconds until update`}>{seconds}s</span>
                : <span>{rolloutConfirmStatus(row.plan, current, seconds)}</span>}
            </span>
            {reason && <span className="rollout-row-reason">{reason}</span>}
          </li>
        )
      })}
    </ul>
  )
}

function rolloutConfirmStatus(plan: string, row: RolloutRow | undefined, seconds: number | undefined): string {
  if (seconds === 0) return 'Starting'
  if (!row) return plan
  if (row.scheduled) return 'Scheduled'
  if (row.waiting) return 'Waiting for turns'
  if ((row.via === 'self' || row.via === 'ssh') && (row.phase === 'downloading' || row.phase === 'ready')) return plan
  return rowStatus(row)
}

/**
 * What the offered update brings, newest release first. With `clip` (the update list, under the version it names):
 * the newest release's first items, then "Show N more" for the rest, which shows every release with the older ones
 * headed by their version.
 */
export function ReleaseNotes({ state, clip, expanded = false, onToggle, className }: {
  state: Pick<UpdateState, 'releaseNotes' | 'omittedReleaseCount'>
  clip?: number
  expanded?: boolean
  onToggle?: () => void
  className?: string
}) {
  const groups = state.releaseNotes.filter((group) => group.items.length > 0)
  if (groups.length === 0) return null
  const total = groups.reduce((sum, group) => sum + group.items.length, 0)
  // One more item takes no more room than "Show 1 more".
  const clipping = clip !== undefined && total > clip + 1
  if (clipping && !expanded) {
    const shown = groups[0]!.items.slice(0, clip)
    return (
      <section className={`update-notes${className ? ` ${className}` : ''}`} aria-label="What's changed">
        <FixedReports />
        <ul>{shown.map((item, index) => <li key={index}>{item}</li>)}</ul>
        <button type="button" className="update-notes-toggle" aria-expanded={false} onClick={onToggle}>Show {total - shown.length} more</button>
      </section>
    )
  }
  // Under the version it names, the newest release needs no heading of its own.
  const headed = (index: number): boolean => groups.length > 1 && (clip === undefined || index > 0)
  return (
    <section className={`update-notes${className ? ` ${className}` : ''}`} aria-label="What's changed">
      <FixedReports />
      {groups.map((group, index) => {
        const more = group.totalItems - group.items.length
        return (
          <div key={group.version} className="update-notes-group">
            {headed(index) && <h4>{group.version}</h4>}
            <ul>{group.items.map((item, itemIndex) => <li key={itemIndex}>{item}</li>)}</ul>
            <a href={group.url} target="_blank" rel="noopener noreferrer">
              {more > 0 ? `${more} more change${more === 1 ? '' : 's'} on GitHub` : 'View release on GitHub'}
            </a>
          </div>
        )
      })}
      {state.omittedReleaseCount > 0 &&
        <p className="update-notes-more">{state.omittedReleaseCount} earlier release{state.omittedReleaseCount === 1 ? '' : 's'} not shown</p>}
      {clipping && <button type="button" className="update-notes-toggle" aria-expanded onClick={onToggle}>Show fewer</button>}
    </section>
  )
}
