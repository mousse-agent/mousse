import { NetError } from '../../../shared/net'

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** What the live view of a thread says of it. Ids are the owner's own (qualified on the way out). */
export interface ThreadViewState {
  thread: Json
  messages: Json[]
  /** Where the older part of a long transcript begins (`thread.messages` pages it); absent when all is here. */
  earlier?: unknown
  queue: Json[]
  pendingQuestions: Json[]
  activeTurn: Json
  connectionFailed: boolean
  turnState?: unknown
}

export interface ViewChange {
  /** A message the transcript did not have. */
  added?: boolean
  /** The pending requests that appeared and the ones that went. */
  questions?: { added: Json[]; removed: string[] }
}

const idOf = (value: unknown): string | undefined =>
  isRecord(value) && typeof value.id === 'string' ? value.id : undefined
const rows = (value: unknown): Json[] => (Array.isArray(value) ? [...(value as Json[])] : [])

/** What this computer knows of a thread another computer runs: its full state, and every change after it. */
export class RemoteThreadView {
  private state?: ThreadViewState

  get ready(): boolean {
    return this.state !== undefined
  }

  read(): ThreadViewState | undefined {
    return this.state
  }

  /** Takes the full state, or the copy of it kept here, in place of everything. */
  install(full: unknown): void {
    if (!isRecord(full) || !isRecord(full.thread)) throw new NetError('bad_request', 'Unreadable thread.')
    this.state = {
      thread: full.thread,
      messages: rows(full.messages),
      ...(full.earlier !== undefined ? { earlier: full.earlier } : {}),
      queue: rows(full.queue),
      pendingQuestions: rows(full.pendingQuestions),
      activeTurn: isRecord(full.activeTurn) ? full.activeTurn : { active: false, running: false },
      connectionFailed: false,
      ...(isRecord(full.turnState) ? { turnState: full.turnState } : {})
    }
  }

  /** Takes one change. What it did is said for the kinds whose event needs it. */
  apply(type: string, data: unknown): ViewChange {
    const state = this.state
    if (!state || !isRecord(data)) return {}
    switch (type) {
      case 'thread.message':
      case 'thread.message-updated': {
        const message = data.message
        const id = idOf(message)
        if (!isRecord(message) || id === undefined) return {}
        const at = state.messages.findIndex((row) => row.id === id)
        if (at >= 0) state.messages[at] = message
        // One of the older part, which is not here: it is paged when somebody scrolls to it (`earlier`).
        else if (state.earlier !== undefined && isBefore(message, state.messages[0])) return {}
        else {
          state.messages.push(message)
          return { added: true }
        }
        return {}
      }
      case 'queue.updated':
        state.queue = rows(data.items)
        return {}
      case 'turn.started':
        state.activeTurn = { active: true, running: true }
        state.connectionFailed = false
        return {}
      case 'turn.completed':
      case 'turn.interrupted':
      case 'turn.aborted':
        state.activeTurn = { active: false, running: false }
        return {}
      case 'turn.state':
        state.turnState = data
        return {}
      case 'connection.failed':
        state.connectionFailed = true
        return {}
      case 'thread.metadata':
        if (isRecord(data.thread)) state.thread = data.thread
        return {}
      case 'questions.updated': {
        const next = rows(data.pending)
        const before = new Set(state.pendingQuestions.map((row) => String(row.requestId)))
        const after = new Set(next.map((row) => String(row.requestId)))
        state.pendingQuestions = next
        return {
          questions: {
            added: next.filter((row) => !before.has(String(row.requestId))),
            removed: [...before].filter((requestId) => !after.has(requestId))
          }
        }
      }
      default:
        return {}
    }
  }
}

const isBefore = (message: Json, first: Json | undefined): boolean =>
  Date.parse(String(message.timestamp)) < Date.parse(String(first?.timestamp))
