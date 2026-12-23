/**
 * How a thread's data maps onto `thread.db`: ordered collections of rows, one row per message, and a few small
 * state values. Every message is stored once, in the collection it belongs to:
 *
 * - `m`: the transcript (`ChatMessage`, the single conversation record);
 * - `s:<key>:m`, `s:<key>:h`: the presentation and history rows for a Mousse subagent session, keyed by its
 *   agent id (`#2`, `#3`… for a repeated id).
 *
 * State keys: `agents`, `tasks`, `contextState` (authoritative provider context measurement and prompt-cache
 * observation), `sessions` (the subagent session headers without their message arrays).
 */
import type { ThreadData } from '../../../shared/types'

export const TRANSCRIPT = 'm'

export interface Decomposed {
  collections: Map<string, unknown[]>
  state: Map<string, unknown>
}

/** What `loadThreadData` returns besides the queue, which is in the run database (`MessageQueue`). */
export type StoredThreadData = Omit<ThreadData, 'messageQueue'>

type Loose = Record<string, unknown>

function isRecord(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function decompose(data: StoredThreadData): Decomposed {
  const collections = new Map<string, unknown[]>()
  const state = new Map<string, unknown>()
  collections.set(TRANSCRIPT, data.messages)
  state.set('agents', data.agents)
  state.set('tasks', data.tasks)
  if (data.contextState) state.set('contextState', data.contextState)
  const sessions = data.mousseAgentSessions ?? []
  if (sessions.length) {
    // Each session's rows are keyed by its agent id, so removing or reordering sessions never moves one session's
    // messages into another's.
    const used = new Map<string, number>()
    state.set('sessions', sessions.map((session) => {
      const { messages, history, ...header } = session as unknown as Loose
      const agentId = typeof header.agentId === 'string' && header.agentId ? header.agentId : 'session'
      const count = used.get(agentId) ?? 0
      used.set(agentId, count + 1)
      const key = count ? `${agentId}#${count}` : agentId
      collections.set(`s:${key}:m`, Array.isArray(messages) ? messages : [])
      if (Array.isArray(history)) collections.set(`s:${key}:h`, history)
      return { ...header, $key: key, $history: Array.isArray(history) }
    }))
  }
  return { collections, state }
}

export function compose(collections: Map<string, unknown[]>, state: Map<string, unknown>): StoredThreadData {
  const data: StoredThreadData = {
    messages: (collections.get(TRANSCRIPT) ?? []) as ThreadData['messages'],
    agents: (state.get('agents') ?? []) as ThreadData['agents'],
    tasks: (state.get('tasks') ?? []) as ThreadData['tasks'],
    contextState: undefined,
    mousseAgentSessions: []
  }
  const contextState = state.get('contextState')
  if (isRecord(contextState)) data.contextState = contextState as unknown as ThreadData['contextState']
  const sessions = state.get('sessions')
  if (Array.isArray(sessions)) {
    data.mousseAgentSessions = sessions.map((header, index) => {
      const { $key, $history, $context: _legacyContext, ...rest } = header as Loose
      const key = typeof $key === 'string' ? $key : String(index)
      const session: Loose = { ...rest, messages: collections.get(`s:${key}:m`) ?? [] }
      if ($history === true) session.history = collections.get(`s:${key}:h`) ?? []
      return session
    }) as unknown as ThreadData['mousseAgentSessions']
  }
  return data
}

const written = new WeakMap<object, Loose>()

/**
 * What is saved of a message on a thread that keeps no words (`Thread.unwritten`): that it was there, whose and when.
 * Named field by field, so one added later is left out. The same message gives the same object, as rows are known by it.
 */
export function withoutWords(message: unknown): Loose {
  const from = isRecord(message) ? message : {}
  const row: Loose = { id: from.id, role: from.role, content: '', timestamp: from.timestamp }
  if (typeof from.turnId === 'string') row.turnId = from.turnId
  if (from.hidden === true) row.hidden = true
  // Not a message: where a conversation starts over.
  if (from.kind === 'context_cleared') row.kind = from.kind
  const before = written.get(from)
  if (before && JSON.stringify(before) === JSON.stringify(row)) return before
  written.set(from, row)
  return row
}

/** The fields a transcript row is indexed by. */
export function rowFields(collection: string, value: unknown): { msgId: string | null; role: string | null; kind: string | null; ts: string | null; hidden: 0 | 1 } {
  if (collection !== TRANSCRIPT && !/^s:.+:m$/.test(collection)) return { msgId: null, role: null, kind: null, ts: null, hidden: 0 }
  const record = isRecord(value) ? value : {}
  const ts = record.timestamp
  return {
    // Hidden messages (internal queue inputs) stay in the transcript but are never shown or paged.
    hidden: record.hidden === true ? 1 : 0,
    msgId: typeof record.id === 'string' ? record.id : null,
    role: typeof record.role === 'string' ? record.role : null,
    kind: typeof record.kind === 'string' ? record.kind : null,
    ts: typeof ts === 'string' ? ts : typeof ts === 'number' && Number.isFinite(ts) ? new Date(ts).toISOString() : null
  }
}
