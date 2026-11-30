import { useEffect } from 'react'
import { create } from 'zustand'
import { computerFailureKind, type ComputerFailureKind } from '../../shared/bridge/computerErrors'
import {
  DEVICES_CHANGED_THERE,
  DEVICES_NEEDS_CONFIRM,
  type RemoteDevice,
  type RemoteDevicesReceipt,
  type RemoteDevicesView,
  type RemoteDevicesWrite
} from '../../shared/bridge/remoteDevices'
import type { ComputerStatus } from '../../shared/netEngine/computerStatus'
import { useComputerProjectsStore } from './computerProjects'
import { useComputersStore } from './computers'

/**
 * Settings → Devices of another of the user's computers, as this window holds it. Values come only from that
 * computer's reads and receipts, and live only here, in memory. That computer puts the revision of its Devices page in
 * its lists (`ComputerProjectList.devices`); the page is read again when that revision moves and when the computer's
 * pushed status comes back online, never on a timer.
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
  | { type: 'receipt'; device?: string; receipt: RemoteDevicesReceipt }
  /** A refusal that names what is stored there now (`changed_there`). */
  | { type: 'row'; row: RemoteDevice }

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
    case 'receipt': {
      if (state.kind !== 'ready') return state
      const { receipt } = event
      let devices = state.view.devices
      if (receipt.removed && event.device) devices = devices.filter((row) => row.device !== event.device)
      if (receipt.device) devices = devices.map((row) => (row.device === receipt.device!.device ? receipt.device! : row))
      return {
        kind: 'ready',
        view: { ...state.view, devices, ...(receipt.workOnThreads ? { workOnThreads: receipt.workOnThreads } : {}) }
      }
    }
    case 'row':
      if (state.kind !== 'ready') return state
      return {
        kind: 'ready',
        view: { ...state.view, devices: state.view.devices.map((row) => (row.device === event.row.device ? event.row : row)) }
      }
  }
}

/**
 * One control's change: on its way (`saving`), refused (back to that computer's value, with why), saved there but not
 * applied yet (`applying`), or its answer lost (`uncertain`, until a retry with the same request id answers).
 */
export type DevicesWriteState =
  | { kind: 'saving'; requestId: string }
  | { kind: 'refused'; why: string }
  | { kind: 'applying' }
  | { kind: 'uncertain'; requestId: string; method: RemoteDevicesWrite; params: Record<string, unknown> }

/** The calls of another computer's Devices page. */
export function devicesApi(node: string) {
  return {
    read: () => window.mousse.platformRequest.request<RemoteDevicesView>('devices.read', { node }),
    write: (method: RemoteDevicesWrite, params: Record<string, unknown>, requestId: string) =>
      window.mousse.platformRequest.request<RemoteDevicesReceipt>(method, { ...params, node, clientRequestId: requestId })
  }
}

interface NodeDevices {
  state: RemoteDevicesState
  writes: Readonly<Record<string, DevicesWriteState>>
  /** The Devices revision when the last read began. */
  revision?: string
}

interface RemoteDevicesStore {
  byNode: Readonly<Record<string, NodeDevices>>
  /** Computers whose Mousse has no `devices.read` yet: listed as needing an update, never called. */
  outdated: Readonly<Record<string, true>>
}

export const useRemoteDevicesStore = create<RemoteDevicesStore>(() => ({ byNode: {}, outdated: {} }))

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

const failureOf = (error: unknown): DevicesFailure => computerFailureKind(error) ?? codeFailure(error)

/** A refusal of that computer itself (not of the link): `forbidden` is a denial, the rest an error. */
function codeFailure(error: unknown): DevicesFailure {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'forbidden' || code === 'computer_forbidden') return 'denied'
  return 'error'
}

const reads = new Map<string, Promise<void>>()

/** Reads that computer's Devices page; a read on its way is shared. Read again when its revision moved meanwhile. */
export function readRemoteDevices(node: string): Promise<void> {
  const running = reads.get(node)
  if (running) return running
  const revision = useComputerProjectsStore.getState().lists[node]?.devices
  dispatch(node, { type: 'read' })
  const read = (async () => {
    try {
      const view = await devicesApi(node).read()
      update(node, (held) => ({ ...held, revision, state: nextRemoteDevices(held.state, { type: 'answered', view }), writes: settledWrites(held.writes) }))
    } catch (error) {
      const failure = failureOf(error)
      if (failure === 'update') useRemoteDevicesStore.setState((store) => ({ outdated: { ...store.outdated, [node]: true } }))
      dispatch(node, { type: 'failed', failure })
    } finally {
      reads.delete(node)
    }
    const now = useComputerProjectsStore.getState().lists[node]?.devices
    if (now && now !== revision) void readRemoteDevices(node)
  })()
  reads.set(node, read)
  return read
}

/** A read answered: a change saved but not applied yet is shown as its new value from now on. */
function settledWrites(writes: Readonly<Record<string, DevicesWriteState>>): Record<string, DevicesWriteState> {
  return Object.fromEntries(Object.entries(writes).filter(([, write]) => write.kind !== 'applying'))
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
 * Sends one change for the control `key`, held until that computer's receipt: then the row it answered is shown; a
 * refusal shows its value again with why; a lost answer stays "may have happened" until `retryDevicesWrite`. A change
 * that would end this computer's Full control there needs `confirmed` (asked before; `onNeedsConfirm` when that
 * computer still asks).
 */
export async function writeRemoteDevices(
  node: string,
  name: string,
  key: string,
  method: RemoteDevicesWrite,
  params: Record<string, unknown>,
  requestId: string = newRequestId(),
  onNeedsConfirm?: () => void
): Promise<void> {
  setWrite(node, key, { kind: 'saving', requestId })
  try {
    const receipt = await devicesApi(node).write(method, params, requestId)
    dispatch(node, { type: 'receipt', ...(typeof params.device === 'string' ? { device: params.device } : {}), receipt })
    setWrite(node, key, receipt.applied ? undefined : { kind: 'applying' })
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (computerFailureKind(error) === 'uncertain' || code === 'outcome_uncertain') {
      setWrite(node, key, { kind: 'uncertain', requestId, method, params })
      return
    }
    const row = (error as { details?: { device?: unknown } } | null)?.details?.device
    if (code === DEVICES_CHANGED_THERE && row && typeof row === 'object') dispatch(node, { type: 'row', row: row as RemoteDevice })
    if (code === DEVICES_NEEDS_CONFIRM && onNeedsConfirm) {
      setWrite(node, key, undefined)
      onNeedsConfirm()
      return
    }
    setWrite(node, key, { kind: 'refused', why: refusalWords(error, name) })
    // Whatever was refused, the page shows what is stored there now.
    void readRemoteDevices(node)
  }
}

/** Sends a change whose answer was lost again, with the same request id: its receipt, or a refusal, settles it. */
export function retryDevicesWrite(node: string, name: string, key: string): Promise<void> {
  const write = useRemoteDevicesStore.getState().byNode[node]?.writes[key]
  if (write?.kind !== 'uncertain') return Promise.resolve()
  return writeRemoteDevices(node, name, key, write.method, write.params, write.requestId)
}

/** Forgets a refusal's words once it has been seen (a later change of the same control replaces them anyway). */
export function dismissDevicesWrite(node: string, key: string): void {
  if (useRemoteDevicesStore.getState().byNode[node]?.writes[key]?.kind === 'refused') setWrite(node, key, undefined)
}

/**
 * That computer's Devices page while a window shows it: read once now, again when its Devices revision moves and when
 * its pushed status comes back online. Nothing is read for `node` undefined (this computer's own page).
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
      if (back) void readRemoteDevices(node)
    })
    const offLists = useComputerProjectsStore.subscribe((state, previous) => {
      const revision = state.lists[node]?.devices
      if (!revision || revision === previous.lists[node]?.devices) return
      if (revision !== useRemoteDevicesStore.getState().byNode[node]?.revision) void readRemoteDevices(node)
    })
    return () => {
      offComputers()
      offLists()
    }
  }, [node])
  return useRemoteDevicesStore((store) => (node ? (store.byNode[node] ?? EMPTY) : EMPTY))
}
