import { create } from 'zustand'
import { LOCAL_STT_MODELS } from '../../shared/dictation'
import type { LocalModelManifest, LocalModelStatus } from '../../shared/localModels'
import { LOCAL_TTS_MODELS } from '../../shared/readAloud'
import type { UpdateState } from '../../shared/updates'
import type { InstanceSnapshot } from '../../shared/harness/status'
import type { HarnessDriverKind, ProviderOperationEvent } from '../../shared/harness/types'
import { useProviderSnapshotsStore, watchDeviceSnapshots } from '../lib/providerSnapshots'
import { followComputerChanges, useComputersStore } from '../lib/computers'
import { computersBehind, computersToUpdate, type Device } from '../lib/netDevices'
import { useAppStore } from './appStore'
import { profileBound } from '../lib/readAfterBinding'
import { ipcErrorLine, errorText } from '../lib/errorText'
import { isSkipped, setSkippedUpdate, subscribeToUpdates, updateActions, useSkippedUpdate, useUpdateStore } from './updateStore'
import type { Rollout, RolloutRow } from '../../shared/updateRollout'
import { compareVersions } from '../../shared/net/version'
import { followRollout, readRollout, rolloutActions, rolloutSummary, useRolloutStore } from '../lib/updateRollout'
import { readWhenIdleAfterBinding } from '../lib/readAfterBinding'
import type { ComputerUseStatus } from '../../shared/computerUse'

/**
 * Every download Mousse runs, in one list for the downloads indicator (navigation rail and the
 * Settings nav): the app update, the local speech models, the agents Mousse installs or updates,
 * the updates available for the agent CLIs on this computer, and Cua Driver while Mousse brings it
 * to the version it uses (or after that failed). Each source keeps its own state in
 * the main process; this store mirrors their broadcasts, so progress keeps flowing whichever
 * dialog started a download and whether or not it is still open.
 */

/**
 * `computers`: the user's other computers that are online, behind this one and updatable from here, as one row. `rollout`: Update
 * everywhere under way or finished, with a row per computer, until dismissed. `driver`: Cua Driver's update to the version this
 * Mousse uses.
 */
export type DownloadKind = 'update' | 'dictation-model' | 'voice-model' | 'agent' | 'computers' | 'rollout' | 'driver'

/** The local speech model kinds, each with its own IPC group. */
type LocalModelKind = 'dictation-model' | 'voice-model'

export type DownloadPhase =
  /** An update is offered but not downloaded yet. */
  | 'available'
  | 'queued'
  | 'downloading'
  | 'verifying'
  /** An update is downloaded and waits for a restart. */
  | 'ready'
  | 'installing'
  | 'done'
  | 'failed'
  | 'cancelled'

export interface DownloadEntry {
  /** `update`, `<kind>:<model id>`, or `agent:<instance id>`. */
  id: string
  kind: DownloadKind
  /** The model id, the update's version, or an agent operation's id. */
  sourceId: string
  label: string
  phase: DownloadPhase
  receivedBytes?: number
  totalBytes?: number
  /** 0–100 when known. */
  percent?: number
  error?: string
  /** When a done or cancelled entry finished; it clears after lingering. */
  settledAt?: number
  /** The app or agent update this row offers or runs: from version to version. */
  fromVersion?: string
  toVersion?: string
  /** An agent's update: what its operation is (`update` reruns with Update, not Install). */
  operation?: 'install' | 'update'
  /** The step an agent's install or update reports ("Waiting for 2 chats to finish"). */
  message?: string
  /** That step waits before anything changes: cancelling it is safe. */
  waiting?: true
  /** The agent CLI's update: driver for the icon, and the note and command it carries. */
  offer?: ProviderUpdateOffer
  /** The computers row: each computer behind, by name, with the version it runs. */
  computers?: Array<{ node: string; name: string; version?: string; requests?: true }>
  /** The rollout row: Update everywhere as the service keeps it. */
  rollout?: Rollout
}

/** An agent CLI on this computer with a newer version published (`InstanceSnapshot.update`). */
export interface ProviderUpdateOffer {
  instanceId: string
  driver: HarnessDriverKind
  label: string
  fromVersion?: string
  toVersion?: string
  /** Mousse cannot run the update: needs administrator rights, or the install method is unknown. */
  manual: boolean
  /** The command to copy for a manual update, when there is one. */
  command?: string
}

/** How long a finished entry stays while the popover is closed. */
export const DOWNLOAD_LINGER_MS = 8000

const ACTIVE: ReadonlySet<DownloadPhase> = new Set(['queued', 'downloading', 'verifying'])
export const isActiveDownload = (entry: DownloadEntry): boolean => ACTIVE.has(entry.phase)
const isSettled = (entry: DownloadEntry): boolean => entry.settledAt !== undefined

// ---------- Pure transitions (tested in tests/downloadsStore.test.ts) ----------

const percentOf = (received: number, total: number): number =>
  total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0

function replace(entries: readonly DownloadEntry[], next: DownloadEntry): DownloadEntry[] {
  const index = entries.findIndex((entry) => entry.id === next.id)
  if (index < 0) return [...entries, next]
  const copy = entries.slice()
  copy[index] = next
  return copy
}

const without = (entries: readonly DownloadEntry[], id: string): DownloadEntry[] => entries.filter((entry) => entry.id !== id)

/** Folds one local model status event into the list. Only downloads seen starting get an entry. */
export function applyLocalModelStatus(
  entries: readonly DownloadEntry[],
  kind: LocalModelKind,
  label: string,
  status: LocalModelStatus,
  now: number
): DownloadEntry[] {
  const id = `${kind}:${status.modelId}`
  const current = entries.find((entry) => entry.id === id)
  const base = { id, kind, sourceId: status.modelId, label }
  const state = status.state
  switch (state.status) {
    case 'downloading':
      return replace(entries, {
        ...base,
        phase: 'downloading',
        receivedBytes: state.receivedBytes,
        totalBytes: state.totalBytes,
        percent: percentOf(state.receivedBytes, state.totalBytes)
      })
    case 'downloaded':
      // A model that was already on disk is not news.
      if (!current || !isActiveDownload(current)) return entries.slice()
      return replace(entries, { ...base, phase: 'done', totalBytes: current.totalBytes, receivedBytes: current.totalBytes, percent: 100, settledAt: now })
    case 'error':
      return replace(entries, { ...base, phase: 'failed', error: state.message, totalBytes: current?.totalBytes })
    case 'not-downloaded':
      // A running download that stops without finishing was cancelled; otherwise the model was deleted.
      if (current && isActiveDownload(current)) return replace(entries, { ...current, phase: 'cancelled', settledAt: now })
      return current ? without(entries, id) : entries.slice()
  }
}

/**
 * Folds one agent install or update into the list; sign-ins are not downloads, and neither is going back to an
 * earlier version (its button follows it, and Retry here would install or update instead).
 */
export function applyProviderOperation(entries: readonly DownloadEntry[], event: ProviderOperationEvent, label: string, now: number): DownloadEntry[] {
  if (event.kind === 'sign_in' || event.kind === 'rollback' || event.phase === 'prompt') return entries.slice()
  const id = `agent:${event.instanceId}`
  const current = entries.find((entry) => entry.id === id)
  const kept = current?.offer ? { offer: current.offer, fromVersion: current.fromVersion, toVersion: current.toVersion } : {}
  const base = { id, kind: 'agent' as const, sourceId: event.operationId, label: current?.offer?.label ?? label, operation: event.kind === 'update' ? 'update' as const : 'install' as const, ...kept }
  switch (event.phase) {
    case 'progress': {
      // Bytes when the download knows them (they also weight the combined percent), else the fraction.
      // A step without bytes (unpacking) keeps the last ones of this operation, never an earlier one's.
      const same = current?.sourceId === event.operationId ? current : undefined
      const bytes = event.receivedBytes !== undefined && event.totalBytes ? { receivedBytes: event.receivedBytes, totalBytes: event.totalBytes }
        : event.fraction === undefined && same?.totalBytes ? { receivedBytes: same.receivedBytes ?? 0, totalBytes: same.totalBytes } : undefined
      const percent = bytes ? percentOf(bytes.receivedBytes, bytes.totalBytes)
        : event.fraction !== undefined ? Math.min(100, Math.floor(event.fraction * 100)) : same?.percent
      return replace(entries, {
        ...base, phase: 'downloading', message: event.message, ...(event.waiting ? { waiting: true as const } : {}),
        ...(bytes ?? {}), ...(percent !== undefined ? { percent } : {})
      })
    }
    case 'completed':
      return replace(entries, { ...base, phase: 'done', percent: 100, settledAt: now })
    case 'failed':
      return replace(entries, { ...base, phase: 'failed', error: event.error.message })
    case 'cancelled': {
      if (!current) return entries.slice()
      const { message: _message, waiting: _waiting, ...rest } = current
      return replace(entries, { ...rest, phase: 'cancelled', settledAt: now })
    }
  }
}

/**
 * The agent CLI updates to offer: one per executable (instances that run the same CLI share it),
 * enabled on this computer, the built-in entry first.
 */
export function providerUpdateOffers(snapshots: readonly InstanceSnapshot[] | undefined): ProviderUpdateOffer[] {
  const offers: ProviderUpdateOffer[] = []
  const seen = new Set<string>()
  const ordered = [...(snapshots ?? [])].sort((a, b) => Number(b.builtIn) - Number(a.builtIn))
  for (const snapshot of ordered) {
    const update = snapshot.update
    if (!update || !snapshot.enabled.device) continue
    const binary = snapshot.binary?.path ?? snapshot.instanceId
    if (seen.has(binary)) continue
    seen.add(binary)
    const manual = update.kind === 'notice' || (update.kind === 'advisory' && Boolean(update.manual))
    offers.push({
      instanceId: snapshot.instanceId,
      driver: snapshot.driver,
      label: snapshot.displayName,
      ...(snapshot.binary?.version ? { fromVersion: snapshot.binary.version } : {}),
      ...(update.latestVersion ? { toVersion: update.latestVersion } : {}),
      manual,
      ...(manual && update.kind === 'advisory' ? { command: update.command } : {})
    })
  }
  return offers
}

/** The id of an agent's row, shared by its update offer and its install or update operation. */
const agentId = (instanceId: string): string => `agent:${instanceId}`

/** Why a row ends that the service stopped reporting on. */
export const SERVICE_RESTARTED = {
  update: 'The Mousse service restarted during the update. Try again.',
  install: 'The Mousse service restarted during the install. Try again.'
} as const

/**
 * Folds in what this computer's agents list says of their installs and updates, for what their own events cannot
 * tell. One that runs with no row following it (the window opened while it ran) gets its row. A row whose operation
 * is in `judged` (one taken from the list, or one running when the service connection came back, whose end this
 * window may never hear) ends once the list no longer shows that operation: done when the CLI is newer than the
 * row's version (an install: when it is installed), else failed. `ended` holds the operations already seen ending.
 */
export function applyRunningOperations(
  entries: readonly DownloadEntry[],
  snapshots: readonly InstanceSnapshot[],
  judged: ReadonlySet<string>,
  ended: ReadonlySet<string>,
  now: number
): DownloadEntry[] {
  let next = entries.slice()
  const running = new Set<string>()
  for (const snapshot of snapshots) {
    const { operationId, operationKind, progress } = snapshot.install
    if (!operationId || (operationKind !== 'install' && operationKind !== 'update')) continue
    running.add(operationId)
    const id = agentId(snapshot.instanceId)
    const current = next.find((entry) => entry.id === id)
    // A queued row is this window's own update starting, and a row it follows by events gets its steps from them.
    // A row judged from the list takes its step from it too: events may have been missed.
    const following = current?.sourceId === operationId && isActiveDownload(current)
    if (ended.has(operationId) || current?.phase === 'queued' || (following && !judged.has(operationId))) continue
    const kept = current?.offer ? { offer: current.offer, fromVersion: current.fromVersion, toVersion: current.toVersion } : {}
    const percent = progress?.fraction !== undefined ? Math.min(100, Math.floor(progress.fraction * 100)) : undefined
    next = replace(next, {
      id, kind: 'agent', sourceId: operationId, label: current?.offer?.label ?? snapshot.displayName, operation: operationKind, phase: 'downloading', ...kept,
      ...(progress?.message ? { message: progress.message } : {}), ...(progress?.waiting ? { waiting: true as const } : {}), ...(percent !== undefined ? { percent } : {})
    })
  }
  for (const entry of next) {
    if (entry.kind !== 'agent' || !isActiveDownload(entry) || !judged.has(entry.sourceId) || running.has(entry.sourceId)) continue
    const snapshot = snapshots.find((each) => agentId(each.instanceId) === entry.id)
    // An update with no starting version on record is judged by whether a newer one is still offered.
    const updated = entry.operation === 'update'
      ? (entry.fromVersion !== undefined ? compareVersions(snapshot?.binary?.version, entry.fromVersion) === 1 : snapshot !== undefined && !snapshot.update)
      : snapshot?.install.state === 'installed'
    const { message: _message, waiting: _waiting, ...rest } = entry
    next = replace(next, updated
      ? { ...rest, phase: 'done', percent: 100, settledAt: now }
      : { ...rest, phase: 'failed', error: SERVICE_RESTARTED[entry.operation === 'update' ? 'update' : 'install'] })
  }
  return next
}

/**
 * Folds the offered agent updates into the list. A row whose update runs, failed or finished keeps
 * its state and takes the offer's details (a finished one is offered again once it clears, when the
 * new version did not arrive); an offered row that is no longer offered goes away.
 */
export function applyProviderOffers(entries: readonly DownloadEntry[], offers: readonly ProviderUpdateOffer[]): DownloadEntry[] {
  const offered = new Map(offers.map((offer) => [agentId(offer.instanceId), offer]))
  let next = entries.filter((entry) => entry.kind !== 'agent' || entry.phase !== 'available' || offered.has(entry.id))
  for (const [id, offer] of offered) {
    const current = next.find((entry) => entry.id === id)
    // A running update keeps the version it started from: its outcome may be judged against it.
    const running = current && isActiveDownload(current) && current.fromVersion !== undefined
    const details = { offer, label: offer.label, fromVersion: running ? current.fromVersion : offer.fromVersion, toVersion: offer.toVersion }
    if (current && current.phase !== 'available') next = replace(next, { ...current, ...details })
    else next = replace(next, { id, kind: 'agent', sourceId: offer.instanceId, phase: 'available', operation: 'update', ...details })
  }
  return next
}

/** The update's entry, or null when there is nothing to offer, download, install or retry. */
export function updateEntry(state: UpdateState): DownloadEntry | null {
  const version = state.availableVersion ?? ''
  const base = {
    id: 'update', kind: 'update' as const, sourceId: version, label: 'Mousse',
    ...(state.currentVersion ? { fromVersion: state.currentVersion } : {}), ...(version ? { toVersion: version } : {})
  }
  switch (state.phase) {
    case 'available': return { ...base, phase: 'available' }
    case 'downloading': return { ...base, phase: 'downloading', percent: state.downloadPercent ?? 0 }
    // "Downloaded" with an error: the last install did not take; restarting is still the action.
    case 'downloaded': return { ...base, phase: 'ready', error: state.error?.message }
    case 'installing': return { ...base, phase: 'installing' }
    case 'error':
      return state.error && state.error.during !== 'check' ? { ...base, phase: 'failed', error: state.error.message } : null
    default: return null
  }
}

export function applyUpdateState(entries: readonly DownloadEntry[], state: UpdateState): DownloadEntry[] {
  const next = updateEntry(state)
  if (!next) return without(entries, 'update')
  // The update leads the list.
  return [next, ...without(entries, 'update')]
}

/**
 * Cua Driver's row: while Mousse updates it to the version it uses (`waiting` for agents to finish, then `running`), or
 * after that failed, unless that failure was dismissed. Null otherwise.
 */
export function driverEntry(status: ComputerUseStatus | null, dismissedError?: string): DownloadEntry | null {
  if (!status?.update) return null
  const base = {
    id: 'driver', kind: 'driver' as const, sourceId: status.pinnedVersion ?? '', label: 'Cua Driver', operation: 'update' as const,
    ...(status.version ? { fromVersion: status.version } : {}), ...(status.pinnedVersion ? { toVersion: status.pinnedVersion } : {})
  }
  if (status.update === 'failed') {
    const error = status.updateError ?? 'The update failed.'
    return error === dismissedError ? null : { ...base, phase: 'failed', error }
  }
  return { ...base, phase: status.update === 'waiting' ? 'queued' : 'downloading' }
}

/** Folds Cua Driver's state into the list: an update that showed and now runs the pinned version says done for a moment. */
export function applyDriverStatus(entries: readonly DownloadEntry[], status: ComputerUseStatus | null, now: number, dismissedError?: string): DownloadEntry[] {
  const next = driverEntry(status, dismissedError)
  if (next) return replace(entries, next)
  const current = entries.find((entry) => entry.id === 'driver')
  if (!current || isSettled(current)) return entries.slice()
  if (isActiveDownload(current) && status?.state === 'found' && (status.pin === 'same' || status.pin === 'newer'))
    return replace(entries, { ...current, phase: 'done', fromVersion: undefined, settledAt: now })
  return without(entries, 'driver')
}

/** Drops done and cancelled entries whose linger time is over. */
export function pruneSettled(entries: readonly DownloadEntry[], now: number, lingerMs = DOWNLOAD_LINGER_MS): DownloadEntry[] {
  return entries.filter((entry) => !isSettled(entry) || now - (entry.settledAt as number) < lingerMs)
}

export type DownloadsStatus = 'downloading' | 'installing' | 'failed' | 'ready' | 'available' | 'done' | 'idle'

export interface DownloadsSummary {
  /** What the indicator shows, most urgent first; `idle` hides it. */
  status: DownloadsStatus
  /** Running downloads. */
  active: number
  /** Combined progress of the running downloads, when known. */
  percent?: number
  /** Short label for the wide Settings nav and the tooltip. */
  label: string
}

/** "1 computer behind", "3 computers behind". */
export function behindLabel(count: number): string {
  return count === 1 ? '1 computer behind' : `${count} computers behind`
}

/**
 * What dismissing the computers row remembers: the release this computer runs or is offered, and the computers that
 * were behind. A newer release, or another computer falling behind, shows the row again.
 */
export interface BehindDismissal {
  release: string
  nodes: string[]
}

/** The computers row, or null when none is behind or the row was dismissed for these computers and this release. */
export function computersEntry(
  behind: ReadonlyArray<{ node: string; name: string; version?: string; update?: { requests?: true } }>,
  release: string,
  dismissed?: BehindDismissal
): DownloadEntry | null {
  if (!behind.length) return null
  if (dismissed && dismissed.release === release && behind.every((computer) => dismissed.nodes.includes(computer.node)))
    return null
  return {
    id: 'computers', kind: 'computers', sourceId: release, label: behindLabel(behind.length), phase: 'available',
    computers: behind.map(({ node, name, version, update }) => ({ node, name, ...(version ? { version } : {}), ...(update?.requests ? { requests: true as const } : {}) }))
  }
}

/** The rollout row, or null with none to show. */
export function rolloutEntry(rollout: Rollout | null, settledAt?: number): DownloadEntry | null {
  if (!rollout) return null
  const { status, label } = rolloutSummary(rollout)
  const phase: DownloadPhase =
    status === 'done' ? 'done'
      : status === 'failed' ? 'failed'
        : status === 'installing' ? 'installing'
          : status === 'available' ? 'available'
            : 'downloading'
  return {
    id: 'rollout', kind: 'rollout', sourceId: rollout.id, label, phase, toVersion: rollout.version, rollout,
    ...(phase === 'done' && settledAt !== undefined ? { settledAt } : {})
  }
}

/** One line for the indicator: the most urgent state across all entries, with the computers behind added to it. */
export function summarizeDownloads(entries: readonly DownloadEntry[]): DownloadsSummary {
  const computers = entries.find((entry) => entry.kind === 'computers')
  const rollout = entries.find((entry) => entry.kind === 'rollout')
  const own = summarizeOwn(entries.filter((entry) => entry !== computers && entry !== rollout))
  // Update everywhere stands for the computers while it shows (unless a newer release superseded a done rollout).
  const others = rollout && (!computers || rollout.rollout?.step !== 'done') ? rollout : computers
  if (!others) return own
  const status: DownloadsStatus = rollout
    ? rollout.phase === 'downloading' ? 'downloading'
      : rollout.phase === 'installing' ? 'installing'
        : rollout.phase === 'failed' ? 'failed'
          : rollout.phase === 'available' ? 'available'
            : 'done'
    : 'available'
  if (own.status === 'idle') return { status, active: 0, label: others.label }
  // The more urgent of the two leads; both are named.
  const rank: DownloadsStatus[] = ['downloading', 'installing', 'failed', 'ready', 'available', 'done', 'idle']
  const lead = rank.indexOf(status) < rank.indexOf(own.status) ? status : own.status
  return { ...own, status: lead, label: `${own.label} · ${others.label}` }
}

function summarizeOwn(entries: readonly DownloadEntry[]): DownloadsSummary {
  const active = entries.filter(isActiveDownload)
  if (active.length > 0) {
    // Weighted by bytes when every running download knows its size, else the plain average.
    const sized = active.every((entry) => entry.totalBytes)
    const percent = sized
      ? percentOf(active.reduce((sum, entry) => sum + (entry.receivedBytes ?? 0), 0), active.reduce((sum, entry) => sum + (entry.totalBytes ?? 0), 0))
      : Math.floor(active.reduce((sum, entry) => sum + (entry.percent ?? 0), 0) / active.length)
    const count = active.length > 1 ? ` ${active.length}` : ''
    // Agent updates report steps, not bytes.
    if (active.every((entry) => entry.operation === 'update')) return { status: 'downloading', active: active.length, label: `Updating${count}…` }
    return { status: 'downloading', active: active.length, percent, label: `Downloading${count} · ${percent}%` }
  }
  const has = (phase: DownloadPhase) => entries.filter((entry) => entry.phase === phase).length
  if (has('installing')) return { status: 'installing', active: 0, label: 'Installing update' }
  const failed = has('failed')
  // Updates (agents, Cua Driver) say so; a download that failed among them makes it a download.
  const updates = (phase: DownloadPhase) => entries.filter((entry) => entry.phase === phase).every((entry) => entry.operation === 'update')
  if (failed) {
    const noun = updates('failed') ? 'update' : 'download'
    return { status: 'failed', active: 0, label: failed > 1 ? `${failed} ${noun}s failed` : `${noun === 'update' ? 'Update' : 'Download'} failed` }
  }
  if (has('ready')) return { status: 'ready', active: 0, label: 'Restart to update' }
  const available = has('available')
  if (available) return { status: 'available', active: 0, label: available > 1 ? `${available} updates available` : 'Update available' }
  if (has('done')) return { status: 'done', active: 0, label: updates('done') ? 'Updated' : 'Downloaded' }
  return { status: 'idle', active: 0, label: '' }
}

// ---------- Store ----------

interface DownloadsState {
  entries: DownloadEntry[]
  /** The popover is open: finished entries stay until it closes. */
  pinned: boolean
}

export const useDownloadsStore = create<DownloadsState>(() => ({ entries: [], pinned: false }))

let pruneTimer: ReturnType<typeof setTimeout> | undefined
/** The agent updates last offered; a finished row that clears is offered again from these. */
let lastOffers: readonly ProviderUpdateOffer[] = []

/** Clears finished entries once they have lingered, unless the popover holds them. */
function schedulePrune(): void {
  if (pruneTimer !== undefined) clearTimeout(pruneTimer)
  pruneTimer = undefined
  const { entries, pinned } = useDownloadsStore.getState()
  const settled = entries.filter(isSettled)
  if (pinned || settled.length === 0) return
  const due = Math.min(...settled.map((entry) => (entry.settledAt as number) + DOWNLOAD_LINGER_MS))
  pruneTimer = setTimeout(() => {
    pruneTimer = undefined
    let dismissRollout = false
    useDownloadsStore.setState((state) => {
      const kept = pruneSettled(state.entries, Date.now())
      if (state.entries.some((entry) => entry.id === 'rollout') && !kept.some((entry) => entry.id === 'rollout')) dismissRollout = true
      return { entries: applyProviderOffers(kept, lastOffers) }
    })
    if (dismissRollout) void rolloutActions.dismiss()
    schedulePrune()
  }, Math.max(0, due - Date.now()))
}

function setEntries(update: (entries: DownloadEntry[]) => DownloadEntry[]): void {
  useDownloadsStore.setState((state) => ({ entries: update(state.entries) }))
  schedulePrune()
}

/** The IPC group of each local model kind (preload `dictation` / `readAloud`). */
interface LocalModelIpc {
  localModels: () => Promise<LocalModelStatus[]>
  downloadLocalModel: (modelId: string) => Promise<LocalModelStatus>
  cancelLocalModelDownload: (modelId: string) => Promise<void>
  onLocalModelStatus: (listener: (status: LocalModelStatus) => void) => () => void
}

const MODEL_SOURCES: Record<LocalModelKind, { models: readonly LocalModelManifest[]; ipc: () => LocalModelIpc | undefined }> = {
  'dictation-model': { models: LOCAL_STT_MODELS, ipc: () => window.mousse?.dictation as unknown as LocalModelIpc | undefined },
  'voice-model': { models: LOCAL_TTS_MODELS, ipc: () => window.mousse?.readAloud as unknown as LocalModelIpc | undefined }
}

const modelLabel = (kind: LocalModelKind, modelId: string): string =>
  MODEL_SOURCES[kind].models.find((model) => model.id === modelId)?.label ?? modelId

/** Feeds a local model status event into the store (also used by tests). */
export function receiveLocalModelStatus(kind: LocalModelKind, status: LocalModelStatus): void {
  setEntries((entries) => applyLocalModelStatus(entries, kind, modelLabel(kind, status.modelId), status, Date.now()))
}

const agentLabel = (instanceId: string): string =>
  useProviderSnapshotsStore.getState().scopes.device?.snapshots?.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId

/** Feeds a provider operation event into the store (also used by tests). */
export function receiveProviderOperation(event: ProviderOperationEvent): void {
  setEntries((entries) => applyProviderOperation(entries, event, agentLabel(event.instanceId), Date.now()))
  if (event.phase === 'completed' || event.phase === 'failed' || event.phase === 'cancelled') {
    judgedOperations.delete(event.operationId)
    remember(endedOperations, event.operationId)
    settleOperation(event.operationId)
  }
}

/** Operations whose end this window judges from the agents list (`applyRunningOperations`). */
const judgedOperations = new Set<string>()
/** Operations this window saw ending: a list read before that never brings them back. */
const endedOperations = new Set<string>()

function remember(set: Set<string>, id: string): void {
  set.add(id)
  if (set.size > 50) set.delete(set.values().next().value as string)
}

/** Feeds this computer's agents list into the store: its update offers and running operations (also used by tests). */
export function receiveDeviceSnapshots(snapshots: readonly InstanceSnapshot[] | undefined): void {
  receiveProviderOffers(providerUpdateOffers(snapshots))
  if (!snapshots) return
  const before = useDownloadsStore.getState().entries
  setEntries((entries) => applyRunningOperations(entries, snapshots, judgedOperations, endedOperations, Date.now()))
  const after = useDownloadsStore.getState().entries
  for (const entry of after) {
    // A row taken from the list: its end is judged from the list too, should its event never come.
    if (entry.kind === 'agent' && isActiveDownload(entry) && !before.some((each) => each.id === entry.id && each.sourceId === entry.sourceId && isActiveDownload(each)))
      judgedOperations.add(entry.sourceId)
  }
  for (const operationId of [...judgedOperations]) {
    if (after.some((entry) => entry.sourceId === operationId && isActiveDownload(entry))) continue
    judgedOperations.delete(operationId)
    // Ended for this window: an older list read later does not bring it back.
    remember(endedOperations, operationId)
    settleOperation(operationId)
  }
}

/**
 * The window reconnected to the service, which may have restarted: the operations its rows follow may be gone, with
 * no end coming. The agents list read next says which still run.
 */
export function receiveServiceRestarted(): void {
  for (const entry of useDownloadsStore.getState().entries)
    if (entry.kind === 'agent' && isActiveDownload(entry) && entry.phase === 'downloading') judgedOperations.add(entry.sourceId)
}

/** Feeds this computer's agent update offers into the store (also used by tests). */
export function receiveProviderOffers(offers: readonly ProviderUpdateOffer[]): void {
  lastOffers = offers
  setEntries((entries) => applyProviderOffers(entries, offers))
}

// ---------- Agent updates, one at a time ----------

/**
 * An update by a package manager can take minutes; past this the next one starts anyway. The service ends an owner's
 * update within its wait for chats (5 minutes) and its command's deadline (10 minutes).
 */
const OPERATION_WAIT_MS = 16 * 60_000
const operationWaiters = new Map<string, () => void>()
/** Operations that ended before their caller started waiting (a quick failure). */
const settledOperations = new Set<string>()

function settleOperation(operationId: string): void {
  const waiter = operationWaiters.get(operationId)
  if (waiter) waiter()
  else {
    settledOperations.add(operationId)
    if (settledOperations.size > 50) settledOperations.delete(settledOperations.values().next().value as string)
  }
}

function waitForOperation(operationId: string): Promise<void> {
  if (settledOperations.delete(operationId)) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      operationWaiters.delete(operationId)
      resolve()
    }
    const timer = setTimeout(done, OPERATION_WAIT_MS)
    operationWaiters.set(operationId, done)
  })
}

function setAgentEntry(instanceId: string, patch: Partial<DownloadEntry>): void {
  setEntries((entries) => {
    const current = entries.find((entry) => entry.id === agentId(instanceId))
    return current ? replace(entries, { ...current, ...patch }) : entries.slice()
  })
}

/** Runs one agent CLI's update and waits until it ends; a refused request fails its row. */
async function runAgentUpdate(instanceId: string): Promise<void> {
  try {
    const started = await window.mousse.providers.instances.update(instanceId)
    // It runs: the row follows its operation, even before its first step arrives.
    setEntries((entries) => {
      const current = entries.find((entry) => entry.id === agentId(instanceId))
      return current?.phase === 'queued' ? replace(entries, { ...current, phase: 'downloading', sourceId: started.operationId }) : entries.slice()
    })
    await waitForOperation(started.operationId)
  } catch (cause) {
    setAgentEntry(instanceId, { phase: 'failed', error: ipcErrorLine(cause) || 'The update could not start.', settledAt: undefined })
  }
}

let agentQueue: Promise<void> = Promise.resolve()

/** Queues agent updates to run one after another: two package managers never write at once. */
function queueAgentUpdates(instanceIds: readonly string[]): Promise<void> {
  for (const instanceId of instanceIds) setAgentEntry(instanceId, { phase: 'queued', error: undefined, settledAt: undefined })
  agentQueue = agentQueue.then(async () => {
    for (const instanceId of instanceIds) await runAgentUpdate(instanceId)
  })
  return agentQueue
}

/** Rows "Update all" runs: offered or failed agent updates Mousse can run itself. */
export function updatableAgents(entries: readonly DownloadEntry[]): DownloadEntry[] {
  return entries.filter((entry) => entry.kind === 'agent' && entry.offer && !entry.offer.manual &&
    (entry.phase === 'available' || ((entry.phase === 'failed' || entry.phase === 'cancelled') && entry.operation === 'update')))
}

/** The driver failure the person dismissed: its row stays away until another failure. */
let dismissedDriverError: string | undefined
let lastDriverRead = 0

/** Feeds Cua Driver's state into the store (also used by tests). */
export function receiveDriverStatus(status: ComputerUseStatus | null): void {
  setEntries((entries) => applyDriverStatus(entries, status, Date.now(), dismissedDriverError))
}

/** Reads Cua Driver's state for the bound profile; a failed read leaves the row as it is. */
async function readDriver(): Promise<void> {
  const transport = window.mousse?.platformRequest
  if (!transport || !profileBound()) return
  const read = ++lastDriverRead
  try {
    const status = await transport.request<ComputerUseStatus>('computerUse.status', {})
    if (read === lastDriverRead) receiveDriverStatus(status)
  } catch {
    // Read again at the next change.
  }
}

export function receiveUpdateState(state: UpdateState): void {
  // Downloaded from Settings after all: from here on it is offered like any update.
  if (state.phase === 'downloading' && state.availableVersion && state.availableVersion === useSkippedUpdate.getState().version) setSkippedUpdate(undefined)
  setEntries((entries) => (isSkipped(state) ? without(entries, 'update') : applyUpdateState(entries, state)))
}

const dismissalKey = (): string => `mousse-profile-${useAppStore.getState().profileId}-computers-behind`

function readDismissal(): BehindDismissal | undefined {
  try {
    const saved = JSON.parse(window.localStorage.getItem(dismissalKey()) ?? 'null') as Partial<BehindDismissal> | null
    if (typeof saved?.release === 'string' && Array.isArray(saved.nodes) && saved.nodes.every((node) => typeof node === 'string'))
      return { release: saved.release, nodes: saved.nodes }
  } catch {
    // A window without storage shows the row each time.
  }
  return undefined
}

function saveDismissal(dismissal: BehindDismissal): void {
  try {
    window.localStorage.setItem(dismissalKey(), JSON.stringify(dismissal))
  } catch {
    // Shown again next time.
  }
}

let lastRolloutRecheck: string | undefined
let lastPlanRead: string | undefined

/**
 * Reads the service's plan for `release` once for the computers behind that it does not have yet and whose app does not
 * take update requests: only the plan knows the ones this computer updates over SSH. Never before the profile is bound.
 */
function readPlanFor(release: string, devices: readonly Device[], known: readonly RolloutRow[] | undefined): void {
  const planned = new Set((known ?? []).map((row) => row.node))
  const unknown = computersBehind(devices, release)
    .filter((device) => !device.update?.requests && !planned.has(device.node))
    .map((device) => device.node)
    .sort()
  if (!unknown.length || !profileBound()) return
  const key = `${useAppStore.getState().profileId}:${release}:${unknown.join(',')}`
  if (key === lastPlanRead) return
  lastPlanRead = key
  void readRollout(release)
}

/** Recomputes the computers row from the computers list, this computer's release and the last dismissal. */
export function receiveComputers(): void {
  const update = useUpdateStore.getState()
  const release = update.availableVersion ?? update.currentVersion
  const skipped = isSkipped(update)
  const rollout = useRolloutStore.getState().rollout
  const devices = useComputersStore.getState().devices
  // A peer updated by hand, or a newer release arrived: ask the service once to re-check or drop a done rollout.
  if (rollout?.step === 'done') {
    const superseded = Boolean(release && compareVersions(rollout.version, release) === -1)
    const caughtUp = rollout.rows
      .filter((row) => {
        if (row.phase === 'updated') return false
        const peer = devices.find((device) => device.node === row.node)
        const order = peer?.version ? compareVersions(peer.version, rollout.version) : undefined
        return order === 0 || order === 1
      })
      .map((row) => row.node)
      .sort()
    const recheckKey = superseded
      ? `${rollout.id}:superseded:${release}`
      : caughtUp.length > 0
        ? `${rollout.id}:caughtup:${caughtUp.join(',')}`
        : undefined
    if (recheckKey && recheckKey !== lastRolloutRecheck) {
      lastRolloutRecheck = recheckKey
      void readRollout(superseded ? release : undefined)
    }
  } else {
    lastRolloutRecheck = undefined
  }
  // An active rollout, or a done one for this release, stands for the computers while it shows.
  const blocksComputers = rollout !== null && (rollout.step !== 'done' || !release || rollout.version === release)
  const { plan, planFor } = useRolloutStore.getState()
  const known = planFor === release ? plan : undefined
  if (!blocksComputers && !skipped && release) readPlanFor(release, devices, known)
  // Only computers Update everywhere can update light the button; the rest show their reason in the list.
  // None for a skipped version: the others would update to that one too.
  const next = blocksComputers || skipped
    ? null
    : computersEntry(computersToUpdate(devices, release, known), release, readDismissal())
  const current = useDownloadsStore.getState().entries.find((entry) => entry.id === 'computers')
  if (JSON.stringify(next ?? null) === JSON.stringify(current ?? null)) return
  setEntries((entries) => (next ? [...without(entries, 'computers'), next] : without(entries, 'computers')))
}

/** Mirrors the rollout into its row. */
export function receiveRollout(): void {
  const rollout = useRolloutStore.getState().rollout
  const current = useDownloadsStore.getState().entries.find((entry) => entry.id === 'rollout')
  const settledAt = current?.sourceId === rollout?.id && current?.phase === 'done' ? current.settledAt : Date.now()
  const next = rolloutEntry(rollout, settledAt)
  if (JSON.stringify(next ?? null) !== JSON.stringify(current ?? null))
    setEntries((entries) => (next ? [...without(entries, 'rollout'), next] : without(entries, 'rollout')))
  receiveComputers()
}

let subscribed = false

/** Starts mirroring every download source into this window. Safe to call more than once. */
export function subscribeToDownloads(): void {
  if (subscribed || typeof window === 'undefined' || !window.mousse) return
  subscribed = true
  subscribeToUpdates()
  receiveUpdateState(useUpdateStore.getState())
  useUpdateStore.subscribe((state) => {
    receiveUpdateState(state)
    receiveComputers()
  })
  // The other computers behind this one join the list. Their list is read once when the window is idle after opening,
  // then when a computer connects or drops or the window gains focus with some known, and again for a new profile.
  followComputerChanges()
  useComputersStore.subscribe(() => receiveComputers())
  useAppStore.subscribe((state, previous) => {
    if (state.profileId !== previous.profileId) receiveComputers()
  })
  receiveComputers()
  // Update everywhere, read when the window is idle after opening and when the service says it changed.
  followRollout()
  useRolloutStore.subscribe(() => receiveRollout())
  // Cua Driver's update, read when the window is idle after its profile is bound and again whenever the service says it
  // changed or the profile changes.
  if (window.mousse.computerUse?.onDriverChanged) {
    readWhenIdleAfterBinding(() => void readDriver(), 4000)
    window.mousse.computerUse.onDriverChanged(() => void readDriver())
    useAppStore.subscribe((state, previous) => {
      if (state.profileId !== previous.profileId && previous.profileReady) void readDriver()
    })
  }
  window.mousse.providers?.onOperation?.((event) => receiveProviderOperation(event))
  // Only this computer's agents: remote computers keep their own. The list also carries the installs and updates
  // running when this window opened, and says which still run after the service restarted.
  if (window.mousse.providers) {
    watchDeviceSnapshots((snapshots) => receiveDeviceSnapshots(snapshots))
    window.mousse.providers.onServiceRestarted?.(() => receiveServiceRestarted())
  }
  for (const kind of Object.keys(MODEL_SOURCES) as LocalModelKind[]) {
    const ipc = MODEL_SOURCES[kind].ipc()
    if (!ipc) continue
    // A pushed status is newer than the list, which was read before it.
    const pushed = new Set<string>()
    ipc.onLocalModelStatus((status) => {
      pushed.add(status.modelId)
      receiveLocalModelStatus(kind, status)
    })
    // Downloads already running when this window loaded (a reload mid-download).
    void ipc.localModels().then((list) => {
      for (const status of list) if (status.state.status === 'downloading' && !pushed.has(status.modelId)) receiveLocalModelStatus(kind, status)
    }).catch(() => undefined)
  }
}

const modelIpc = (entry: DownloadEntry): LocalModelIpc | undefined =>
  entry.kind === 'update' || entry.kind === 'agent' || entry.kind === 'computers' || entry.kind === 'rollout' || entry.kind === 'driver' ? undefined : MODEL_SOURCES[entry.kind].ipc()

const agentInstanceId = (entry: DownloadEntry): string => entry.id.slice('agent:'.length)

export const downloadsActions = {
  cancel(entry: DownloadEntry): void {
    if (entry.kind === 'agent') {
      void window.mousse.providers.instances.cancelInstall(entry.sourceId).catch(() => undefined)
      return
    }
    void modelIpc(entry)?.cancelLocalModelDownload(entry.sourceId).catch(() => undefined)
  },
  /** Starts the download again; results arrive through the source's status events. */
  retry(entry: DownloadEntry): void {
    if (entry.kind === 'update') {
      void updateActions.download()
      return
    }
    if (entry.kind === 'agent' && entry.operation === 'update') {
      void queueAgentUpdates([agentInstanceId(entry)])
      return
    }
    if (entry.kind === 'agent') {
      void window.mousse.providers.instances.install(agentInstanceId(entry)).catch((cause: unknown) => {
        setEntries((entries) => replace(entries, { ...entry, phase: 'failed', error: errorText(cause) }))
      })
      return
    }
    if (entry.kind === 'driver') {
      // The same as Settings → Computer use's Retry; the row follows the driver's change events.
      dismissedDriverError = undefined
      setEntries((entries) => replace(entries, { ...entry, phase: 'queued', error: undefined }))
      void window.mousse.platformRequest?.request<ComputerUseStatus>('computerUse.install', {}).then(receiveDriverStatus, () => void readDriver())
      return
    }
    const kind = entry.kind
    if (kind === 'computers' || kind === 'rollout') return
    void modelIpc(entry)?.downloadLocalModel(entry.sourceId).catch((cause: unknown) => {
      receiveLocalModelStatus(kind, { modelId: entry.sourceId, state: { status: 'error', message: errorText(cause) } })
    })
  },
  /** Updates one agent CLI the way it was installed; it applies to runs that start afterwards. */
  updateAgent(entry: DownloadEntry): Promise<void> {
    return queueAgentUpdates([agentInstanceId(entry)])
  },
  /** The app update starts downloading (its restart stays the user's), and every agent CLI updates in turn. */
  updateAll(): Promise<void> {
    const update = useUpdateStore.getState()
    if (update.phase === 'available' && !isSkipped(update)) void updateActions.download()
    const agents = updatableAgents(useDownloadsStore.getState().entries)
    return agents.length ? queueAgentUpdates(agents.map(agentInstanceId)) : Promise.resolve()
  },
  /** Stops offering this version here; a newer one shows again, and Settings still offers this one. */
  skipUpdate(): void {
    const update = useUpdateStore.getState()
    if (update.phase !== 'available' || !update.availableVersion) return
    setSkippedUpdate(update.availableVersion)
    receiveUpdateState(update)
    receiveComputers()
  },
  dismiss(id: string): void {
    if (id === 'update') return
    if (id === 'rollout') {
      void rolloutActions.dismiss()
      return
    }
    if (id === 'computers') {
      const entry = useDownloadsStore.getState().entries.find((item) => item.id === id)
      if (entry) saveDismissal({ release: entry.sourceId, nodes: (entry.computers ?? []).map((computer) => computer.node) })
    }
    if (id === 'driver') dismissedDriverError = useDownloadsStore.getState().entries.find((item) => item.id === id)?.error
    setEntries((entries) => without(entries, id))
  },
  /** The popover opened or closed. Closing clears every finished entry. */
  setPinned(pinned: boolean): void {
    let dismissRollout = false
    useDownloadsStore.setState((state) => {
      if (pinned) return { pinned, entries: state.entries }
      const kept = state.entries.filter((entry) => !isSettled(entry))
      if (state.entries.some((entry) => entry.id === 'rollout') && !kept.some((entry) => entry.id === 'rollout')) dismissRollout = true
      return { pinned, entries: applyProviderOffers(kept, lastOffers) }
    })
    if (dismissRollout) void rolloutActions.dismiss()
    schedulePrune()
  }
}

/** Test hook: empties the store and stops the linger timer. */
export function resetDownloadsStore(): void {
  agentQueue = Promise.resolve()
  lastOffers = []
  lastRolloutRecheck = undefined
  lastPlanRead = undefined
  dismissedDriverError = undefined
  operationWaiters.clear()
  settledOperations.clear()
  judgedOperations.clear()
  endedOperations.clear()
  if (pruneTimer !== undefined) clearTimeout(pruneTimer)
  pruneTimer = undefined
  useDownloadsStore.setState({ entries: [], pinned: false }, true)
}
