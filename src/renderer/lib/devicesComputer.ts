import { useEffect } from 'react'
import { create } from 'zustand'
import { computerFailureKind, type ComputerFailureKind } from '../../shared/bridge/computerErrors'
import { runningWorkOf, type RunningWork } from '../../shared/bridge/workRunning'
import type { ComputerProjectList } from '../../shared/bridge/computerProjects'
import {
  DEVICES_CHANGED_THERE,
  DEVICES_NEEDS_CONFIRM,
  type RemoteDevicesReceipt,
  type RemoteDevicesView,
  type RemoteDevicesWrite
} from '../../shared/bridge/remoteDevices'
import type { ComputerStatus } from '../../shared/netEngine/computerStatus'
import { useComputerProjectsStore } from './computerProjects'
import { useComputersStore } from './computers'

/**
 * Settings → Devices of another of the user's computers, as this window holds it. Values come only from that
 * computer's reads, and live only here, in memory: a write's receipt settles the write, and the page is read again
 * after it, so nothing older ever replaces what a later read showed. That computer puts the revision of its Devices
 * page in its lists (`ComputerProjectList.devices`); the page is read again when that revision moves and when the
 * computer's pushed status comes back online, never on a timer. Its lists saying it refuses this computer drop what
 * is held at once.
 */

/** Why the page can't be read now: a kind of `computerErrors`, or `error` for anything else. */
export type DevicesFailure = ComputerFailureKind | 'error'

export type RemoteDevicesState =
  | { kind: 'loading' }
  /** Its answer: `view.level` says whether this computer may change it. */
  | { kind: 'ready'; view: RemoteDevicesView }
  /** The last answer, kept on screen and disabled while the computer can't be reached. */
  | { kind: 'stale'; view: RemoteDevicesView; failure: DevicesFailure; since?: number }
  | { kind: 'unavailable'; failure: DevicesFailure }

export type RemoteDevicesEvent =
  | { type: 'read' }
  | { type: 'answered'; view: RemoteDevicesView }
  | { type: 'failed'; failure: DevicesFailure }
  /** Its pushed status: a failure kind, or none when it is online. */
  | { type: 'status'; failure?: DevicesFailure; since?: number }

const viewOf = (state: RemoteDevicesState): RemoteDevicesView | undefined =>
  state.kind === 'ready' || state.kind === 'stale' ? state.view : undefined

/**
 * The one rule from what happened to what the page shows. A read keeps what is held; a lost connection keeps the last
 * values, dimmed; a denial drops them (that computer no longer shows its devices to this one).
 */
export function nextRemoteDevices(state: RemoteDevicesState, event: RemoteDevicesEvent): RemoteDevicesState {
  const view = viewOf(state)
  switch (event.type) {
    case 'read':
      return view ? state : { kind: 'loading' }
    case 'answered':
      return { kind: 'ready', view: event.view }
    case 'failed':
    case 'status': {
      const failure = event.failure
      if (!failure) return state
      if (failure === 'denied' || !view) return { kind: 'unavailable', failure }
      return { kind: 'stale', view, failure, ...(event.type === 'status' && event.since ? { since: event.since } : {}) }
    }
  }
}

/**
 * One control's change: on its way (`saving`, until its receipt and the read after it), refused (that computer's
 * value shows again, with why), or its answer lost (`uncertain`, "may have happened", until a retry with the same
 * request id answers; `denied` once such a retry was refused, which says nothing of whether it happened).
 */
export type DevicesWriteState =
  | { kind: 'saving'; requestId: string }
  | { kind: 'refused'; why: string }
  | { kind: 'uncertain'; requestId: string; method: RemoteDevicesWrite; params: Record<string, unknown>; denied?: true }

/** Its answer with the times in it moved from that computer's clock to this one's. */
function onThisClock(view: RemoteDevicesView, now: number): RemoteDevicesView {
  const ahead = now - view.now
  const devices = view.devices.map((device) => ({
    ...device,
    ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt + ahead }),
    ...(device.link?.directMisses
      ? { link: { ...device.link, directMisses: device.link.directMisses.map((miss) => ({ ...miss, at: miss.at + ahead })) } }
      : {})
  }))
  return { ...view, now, devices }
}

/** The calls of another computer's Devices page. */
export function devicesApi(node: string) {
  return {
    read: () => window.mousse.platformRequest.request<RemoteDevicesView>('devices.read', { node }),
    write: (method: RemoteDevicesWrite, params: Record<string, unknown>, requestId: string) =>
      window.mousse.platformRequest.request<RemoteDevicesReceipt>(method, { ...params, node, clientRequestId: requestId })
  }
}

export interface NodeDevices {
  state: RemoteDevicesState
  writes: Readonly<Record<string, DevicesWriteState>>
  /** The Devices revision when the last read began. */
  revision?: string
}

interface RemoteDevicesStore {
  byNode: Readonly<Record<string, NodeDevices>>
}

export const useRemoteDevicesStore = create<RemoteDevicesStore>(() => ({ byNode: {} }))

const EMPTY: NodeDevices = { state: { kind: 'loading' }, writes: {} }

function update(node: string, change: (held: NodeDevices) => NodeDevices): void {
  useRemoteDevicesStore.setState((store) => ({ byNode: { ...store.byNode, [node]: change(store.byNode[node] ?? EMPTY) } }))
}

function dispatch(node: string, event: RemoteDevicesEvent): void {
  update(node, (held) => ({ ...held, state: nextRemoteDevices(held.state, event) }))
}

function setWrite(node: string, key: string, write: DevicesWriteState | undefined): void {
  update(node, (held) => {
    const writes = { ...held.writes }
    if (write) writes[key] = write
    else delete writes[key]
    return { ...held, writes }
  })
}

/** A refusal of that computer itself (not of the link): `forbidden` is a denial, the rest an error. */
function failureOf(error: unknown): DevicesFailure {
  const kind = computerFailureKind(error)
  if (kind) return kind
  const code = (error as { code?: unknown } | null)?.code
  return code === 'forbidden' ? 'denied' : 'error'
}

/** The read under way for each computer, and whether another must follow it (something changed while it ran). */
const reads = new Map<string, { run: Promise<void>; again: boolean }>()

/**
 * Reads that computer's Devices page. Reads of one computer run one at a time, in order, so a later answer is always
 * the newer one. `fresh`: the answer must be read after now (a write's receipt came): a read already under way is
 * followed by another. Read again too when the page's revision moved meanwhile.
 */
export function readRemoteDevices(node: string, fresh = false): Promise<void> {
  const running = reads.get(node)
  if (running) {
    if (fresh) running.again = true
    return running.run
  }
  const entry = { run: Promise.resolve(), again: false }
  entry.run = (async () => {
    try {
      do {
        entry.again = false
        const revision = useComputerProjectsStore.getState().lists[node]?.devices
        dispatch(node, { type: 'read' })
        try {
          const view = onThisClock(await devicesApi(node).read(), Date.now())
          update(node, (held) => ({ ...held, revision, state: nextRemoteDevices(held.state, { type: 'answered', view }) }))
        } catch (error) {
          dispatch(node, { type: 'failed', failure: failureOf(error) })
        }
        const now = useComputerProjectsStore.getState().lists[node]?.devices
        if (now && now !== revision) entry.again = true
      } while (entry.again)
    } finally {
      reads.delete(node)
    }
  })()
  reads.set(node, entry)
  return entry.run
}

/** The status kind a computer's pushed status names, none while it is online. */
export function statusFailure(status: ComputerStatus | undefined, online: boolean | undefined): DevicesFailure | undefined {
  if (!status) return online === false ? 'offline' : undefined
  switch (status.kind) {
    case 'online':
      return undefined
    case 'connecting':
    case 'offline':
    case 'denied':
    case 'not_used':
      return status.kind
    case 'update':
      return 'update'
  }
}

/**
 * Whether that computer offers its Devices page to this one, from what its lists already said: `yes`, its live lists
 * carry the page's revision; `update`, its live lists carry none (an older Mousse) or it is cut off for its version;
 * `denied`, it refuses this computer; `unknown` until its lists answer.
 */
export type DevicesSupport = 'yes' | 'update' | 'denied' | 'unknown'

export function devicesSupport(list: ComputerProjectList | undefined): DevicesSupport {
  if (!list) return 'unknown'
  if (list.kind === 'failed') return list.failure === 'denied' ? 'denied' : list.failure === 'update' ? 'update' : 'unknown'
  if (list.devices) return 'yes'
  return list.kind === 'ready' && list.live ? 'update' : 'unknown'
}

export interface DevicesWriteOptions {
  requestId?: string
  /** The same request sent again, after its answer was lost. */
  retry?: boolean
  onNeedsConfirm?: () => void
  onWorkRunning?: (work: RunningWork) => void
}

let counter = 0
const newRequestId = (): string =>
  `devices-${Date.now().toString(36)}-${(counter += 1).toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/** Words for a change that computer refused, by its code. */
function refusalWords(error: unknown, name: string): string {
  const code = (error as { code?: unknown } | null)?.code
  const reason = (error as { details?: { reason?: unknown } } | null)?.details?.reason
  if (code === DEVICES_CHANGED_THERE) return `Changed on ${name} meanwhile. Showing its value.`
  if (code === DEVICES_NEEDS_CONFIRM) return 'Confirm it first.'
  if (reason === 'full_control_needed' || code === 'forbidden' || computerFailureKind(error) === 'denied')
    return `Access changed on ${name}.`
  const kind = computerFailureKind(error)
  if (kind === 'offline' || kind === 'connecting') return `${name} is offline. Nothing was changed.`
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' && message ? message : `${name} didn't take the change.`
}

/**
 * Sends one change for the control `key`, held on its spinner until that computer's receipt and a read after it: the
 * page then shows what that computer holds. A refusal shows its value again with why; a lost answer stays "may have
 * happened" with its request id until `retryDevicesWrite`. A change that would end this computer's Full control there
 * needs `confirmed` (asked before; `onNeedsConfirm` when that computer still asks). One that would leave the device's
 * threads running there with more access is refused with them (`onWorkRunning`) until the change says `running`.
 */
export async function writeRemoteDevices(
  node: string,
  name: string,
  key: string,
  method: RemoteDevicesWrite,
  params: Record<string, unknown>,
  { requestId = newRequestId(), retry, onNeedsConfirm, onWorkRunning }: DevicesWriteOptions = {}
): Promise<void> {
  setWrite(node, key, { kind: 'saving', requestId })
  try {
    await devicesApi(node).write(method, params, requestId)
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (computerFailureKind(error) === 'uncertain' || code === 'outcome_uncertain') {
      setWrite(node, key, { kind: 'uncertain', requestId, method, params })
      return
    }
    // A retry of a lost answer that is now refused says nothing of whether the first one happened.
    if (retry && failureOf(error) === 'denied') {
      setWrite(node, key, { kind: 'uncertain', requestId, method, params, denied: true })
      void readRemoteDevices(node, true)
      return
    }
    if (code === DEVICES_NEEDS_CONFIRM && onNeedsConfirm) {
      setWrite(node, key, undefined)
      onNeedsConfirm()
      return
    }
    const work = runningWorkOf(error)
    if (work && onWorkRunning) {
      setWrite(node, key, undefined)
      onWorkRunning(work)
      return
    }
    setWrite(node, key, { kind: 'refused', why: refusalWords(error, name) })
    // Whatever was refused, the page shows what is stored there now.
    void readRemoteDevices(node, true)
    return
  }
  // The receipt settles the change; what shows is read after it, so an older answer never replaces a newer one.
  await readRemoteDevices(node, true)
  setWrite(node, key, undefined)
}

/** Sends a change whose answer was lost again, with the same request id: its receipt, or a refusal, settles it. */
export function retryDevicesWrite(node: string, name: string, key: string): Promise<void> {
  const write = useRemoteDevicesStore.getState().byNode[node]?.writes[key]
  if (write?.kind !== 'uncertain') return Promise.resolve()
  return writeRemoteDevices(node, name, key, write.method, write.params, { requestId: write.requestId, retry: true })
}

/** Forgets a refusal's words once a new change of the same control starts. */
export function dismissDevicesWrite(node: string, key: string): void {
  if (useRemoteDevicesStore.getState().byNode[node]?.writes[key]?.kind === 'refused') setWrite(node, key, undefined)
}

/**
 * That computer's Devices page while a window shows it: read once now, again when its Devices revision moves, when
 * its pushed status comes back online and when its lists come back after it refused this computer. Its lists saying it
 * refuses this computer drop the values at once. Nothing is read for `node` undefined (this computer's own page).
 */
export function useRemoteDevices(node: string | undefined): NodeDevices {
  useEffect(() => {
    if (!node) return
    void readRemoteDevices(node)
    const status = () => {
      const computers = useComputersStore.getState()
      const device = computers.reachable.find((row) => row.node === node)
      return { status: computers.statuses[node], online: device ? device.state === 'open' : undefined }
    }
    let was = statusFailure(status().status, status().online)
    if (was) dispatch(node, { type: 'status', failure: was, since: status().status?.since })
    const offComputers = useComputersStore.subscribe(() => {
      const now = status()
      const failure = statusFailure(now.status, now.online)
      if (failure === was) return
      const back = was && !failure
      was = failure
      dispatch(node, { type: 'status', failure, since: now.status?.since })
      if (back) void readRemoteDevices(node, true)
    })
    const offLists = useComputerProjectsStore.subscribe((state, previous) => {
      const list = state.lists[node]
      const before = previous.lists[node]
      const support = devicesSupport(list)
      if (support === 'denied') {
        if (devicesSupport(before) !== 'denied') dispatch(node, { type: 'failed', failure: 'denied' })
        return
      }
      // Its lists are back after a refusal: read its page again.
      if (devicesSupport(before) === 'denied' && support === 'yes') {
        void readRemoteDevices(node, true)
        return
      }
      const revision = list?.devices
      if (!revision || revision === before?.devices) return
      if (revision !== useRemoteDevicesStore.getState().byNode[node]?.revision) void readRemoteDevices(node, true)
    })
    return () => {
      offComputers()
      offLists()
    }
  }, [node])
  return useRemoteDevicesStore((store) => (node ? (store.byNode[node] ?? EMPTY) : EMPTY))
}
