import { useEffect } from 'react'
import { create } from 'zustand'
import type {
  GroupAccountComputer,
  GroupComputerAddRequest,
  GroupComputerAddResult,
  GroupComputerBotsResult,
  GroupComputerCalls,
  PendingComputerAdd,
  RecentComputerAddOutcome
} from '../../shared/groupsComputerPersonal'
import { onPermissionsForgotten } from './groupPermissions'

/**
 * In-memory renderer state for adding personal bots from other computers on the same Mousse ID
 * (docs/plans/groups-add-bot-from-any-computer.md, slice 3).
 *
 * Scoped to the signed-in Mousse ID reported by main. Cleared immediately on sign-out, account switch, or computer
 * removal. Updated on main's push event (`onGroupComputersChanged`), never by polling.
 */
type ComputerRequest = <M extends keyof GroupComputerCalls>(
  method: M,
  params: GroupComputerCalls[M][0]
) => Promise<GroupComputerCalls[M][1]>

type ComputerBotsState = {
  account: string | null
  computers: GroupAccountComputer[]
  /** Last authoritative list result per `<groupId>\n<node>`. */
  lists: ReadonlyMap<string, GroupComputerBotsResult>
  /** Saved pending adds waiting for a terminal answer or reconnect retry. */
  pending: PendingComputerAdd[]
  /** Recently completed terminal outcomes by `opId` (for reconciling after background recovery). */
  outcomes: ReadonlyMap<string, RecentComputerAddOutcome>
  /** True once `groups.computers.list` has answered for this link. */
  loaded: boolean
}

const EMPTY: ComputerBotsState = {
  account: null,
  computers: [],
  lists: new Map(),
  pending: [],
  outcomes: new Map(),
  loaded: false
}

export const useGroupComputerBotsStore = create<ComputerBotsState>(() => ({ ...EMPTY }))

const get = useGroupComputerBotsStore.getState
const set = useGroupComputerBotsStore.setState

let era = 0
let refreshSeq = 0
const listSeqs = new Map<string, number>()
let customRequest: ComputerRequest | undefined
let customSubscribe: ((cb: () => void) => () => void) | undefined

function requestFn(): ComputerRequest | undefined {
  if (customRequest) return customRequest
  const platform = typeof window !== 'undefined' ? window.mousse?.platformRequest : undefined
  if (!platform?.request) return undefined
  return (method, params) => platform.request(method, params)
}

function subscribeChanges(cb: () => void): () => void {
  if (customSubscribe) return customSubscribe(cb)
  const chats = typeof window !== 'undefined' ? window.mousse?.chats : undefined
  return chats?.onGroupComputersChanged ? chats.onGroupComputersChanged(() => cb()) : () => undefined
}

/** Test seam to stub the local-window IPC methods and change event without Electron. */
export function linkGroupComputerBots(
  request: ComputerRequest | undefined,
  subscribe?: (cb: () => void) => () => void
): void {
  customRequest = request
  customSubscribe = subscribe
  resetGroupComputerBots()
}

export function resetGroupComputerBots(): void {
  era++
  refreshSeq++
  listSeqs.clear()
  set({ ...EMPTY, lists: new Map(), outcomes: new Map() })
}

onPermissionsForgotten(({ account }) => {
  if (account) resetGroupComputerBots()
})

const listKey = (groupId: string, node: string) => `${groupId}\n${node}`

/**
 * Loads the same-Mousse-ID computers and saved pending adds, then fires one `groups.computers.bots.list` call per
 * computer concurrently so rows fill progressively as each computer answers.
 * A Group without a `spaceId` (self-hosted) offers no other computers' rows at all.
 */
export async function refreshGroupComputers(groupId: string, spaceId: string | undefined): Promise<void> {
  if (!spaceId) {
    resetGroupComputerBots()
    set({ loaded: true })
    return
  }
  const req = requestFn()
  if (!req) return
  const since = era
  const myRefresh = ++refreshSeq
  let listed: GroupComputerCalls['groups.computers.list'][1]
  let pendingReply: GroupComputerCalls['groups.computers.pending.list'][1] | undefined
  try {
    ;[listed, pendingReply] = await Promise.all([
      req('groups.computers.list', {}),
      req('groups.computers.pending.list', { groupId }).catch(() => undefined)
    ])
  } catch {
    return
  }
  if (since !== era || myRefresh !== refreshSeq) return
  const prev = get()
  const accountChanged = listed.account === null || (prev.account !== null && prev.account !== listed.account)
  if (accountChanged) {
    era++
    listSeqs.clear()
  }
  const currentEra = era
  const nextNodes = new Set(listed.computers.map((c) => c.node))
  const nextLists = new Map<string, GroupComputerBotsResult>()
  if (!accountChanged) {
    for (const [key, entry] of prev.lists) {
      if (nextNodes.has(entry.node)) nextLists.set(key, entry)
    }
  }
  const nextOutcomes = new Map<string, RecentComputerAddOutcome>()
  if (listed.account) {
    if (pendingReply?.account === listed.account) {
      for (const outcome of pendingReply.outcomes ?? []) nextOutcomes.set(outcome.opId, outcome)
    } else if (!accountChanged) {
      for (const [opId, outcome] of prev.outcomes) nextOutcomes.set(opId, outcome)
    }
  }
  set({
    account: listed.account,
    computers: listed.computers,
    lists: nextLists,
    pending: listed.account ? (pendingReply?.account === listed.account ? (Array.isArray(pendingReply.pending) ? pendingReply.pending : []) : accountChanged ? [] : prev.pending) : [],
    outcomes: nextOutcomes,
    loaded: true
  })
  if (!listed.account) return

  // Ask each computer independently so rows appear as each answer arrives; skip computers still probing v1.
  for (const computer of listed.computers) {
    if (computer.probing) continue
    const key = listKey(groupId, computer.node)
    const seq = (listSeqs.get(key) ?? 0) + 1
    listSeqs.set(key, seq)
    void req('groups.computers.bots.list', { groupId, spaceId, node: computer.node })
      .then((result) => {
        if (currentEra !== era || listSeqs.get(key) !== seq) return
        if (result.account && result.account !== get().account) return
        if (!get().computers.some((c) => c.node === computer.node)) return
        set((state) => {
          const updated = new Map(state.lists)
          if (result.state === 'offline') {
            const existing = updated.get(key)
            // Keep last known rows across consecutive offline replies; otherwise record offline.
            if (existing?.bots?.length || existing?.state === 'ok') {
              updated.set(key, { ...existing, state: 'offline', computer: result.computer })
            } else {
              updated.set(key, result)
            }
          } else {
            updated.set(key, result)
          }
          return { lists: updated }
        })
      })
      .catch(() => {
        if (currentEra !== era || listSeqs.get(key) !== seq) return
        set((state) => {
          const updated = new Map(state.lists)
          const existing = updated.get(key)
          if (existing?.bots?.length || existing?.state === 'ok') updated.set(key, { ...existing, state: 'offline' })
          else updated.set(key, { node: computer.node, computer: computer.name, groupId, state: 'offline', account: state.account ?? undefined })
          return { lists: updated }
        })
      })
  }
}

/** Sends a remote bot add (or resends a saved one with the same `opId` and `spaceId`) to the bot's computer. */
export async function addBotOnComputer(
  node: string,
  computer: string,
  spaceId: string,
  request: GroupComputerAddRequest
): Promise<GroupComputerAddResult> {
  const req = requestFn()
  if (!req || !spaceId) return { state: 'not_available', opId: request.opId, node, computer }
  const since = era
  const result = await req('groups.computers.bots.add', { node, spaceId, request })
  if (since !== era) return { state: 'not_available', opId: request.opId, node, computer }
  set((state) => {
    const rest = state.pending.filter((p) => p.request.opId !== request.opId)
    if (result.state === 'unknown' || result.state === 'offline') {
      const existing = state.pending.find((p) => p.request.opId === request.opId)
      return {
        pending: [
          ...rest,
          existing
            ? { ...existing, state: 'unknown' as const }
            : { node, computer, spaceId, request, createdAt: Date.now(), state: 'unknown' as const }
        ]
      }
    }
    return { pending: rest }
  })
  return result
}

/** Reads and subscribes to same-account computers and their bots for a hosted Group (`spaceId`). */
export function useGroupComputerBots(groupId: string, spaceId: string | undefined) {
  const state = useGroupComputerBotsStore()
  useEffect(() => {
    void refreshGroupComputers(groupId, spaceId)
    if (!spaceId) return undefined
    return subscribeChanges(() => {
      void refreshGroupComputers(groupId, spaceId)
    })
  }, [groupId, spaceId])
  return state
}
