import type { VoiceReply, VoiceTarget } from './voiceTarget'

interface ReplySnapshot {
  activeTurnId: string | null
  settledTurnId?: string | null
  failures?: readonly { rowId: string; turnId: string; error: string }[]
  rows: readonly VoiceReply[]
}

interface ReplySource {
  read: () => ReplySnapshot
  subscribe: (refresh: () => void) => () => void
  conversation: VoiceTarget['conversation']
}

/** Follows one conversation while voice chat is open, ignoring the transcript already on screen. */
export function observeVoiceTarget(send: VoiceTarget['send'], { read, subscribe, conversation }: ReplySource): VoiceTarget {
  const replyListeners = new Set<(reply: VoiceReply) => void>()
  const endListeners = new Set<(turnId: string, error?: string) => void>()
  let unsubscribe: (() => void) | undefined

  const start = (): void => {
    if (unsubscribe) return
    const initial = read()
    const history = new Set(initial.rows.map(({ rowId }) => rowId))
    const reportedFailures = new Set(initial.failures?.map(({ rowId }) => rowId))
    const completed = new Set<string>()
    if (initial.settledTurnId) completed.add(initial.settledTurnId)
    const visible = new Map<string, string>()
    /** Rows already handed to a listener; a turn's rows that land after it settled are spoken once, late. */
    const emitted = new Set<string>()
    let active = initial.activeTurnId
    unsubscribe = subscribe(() => {
      const next = read()
      const ended = new Map<string, string | undefined>()
      if (active && active !== next.activeTurnId && !completed.has(active)) ended.set(active, undefined)
      if (next.settledTurnId && !completed.has(next.settledTurnId)) ended.set(next.settledTurnId, undefined)
      // Drain the previous turn's final rows before speaking the next turn. A short reply can reach the transcript
      // after its turn settled: its rows were never emitted, so they still count and end that turn again.
      const fresh = next.rows.filter((row) => !history.has(row.rowId) && (!completed.has(row.turnId) || !emitted.has(row.rowId)))
      for (const row of fresh) {
        if (row.turnId !== next.activeTurnId) ended.set(row.turnId, undefined)
      }
      for (const { rowId, turnId, error } of next.failures ?? []) {
        if (reportedFailures.has(rowId)) continue
        reportedFailures.add(rowId)
        ended.set(turnId, error)
      }
      const emit = (row: VoiceReply): void => {
        if (visible.get(row.rowId) === row.text) return
        visible.set(row.rowId, row.text)
        emitted.add(row.rowId)
        for (const listener of replyListeners) listener(row)
      }
      active = next.activeTurnId
      for (const [turnId, error] of ended) {
        for (const row of fresh) {
          if (row.turnId !== turnId) continue
          emit(row)
          visible.delete(row.rowId)
        }
        completed.add(turnId)
        for (const listener of endListeners) listener(turnId, error)
      }
      for (const row of fresh) if (row.turnId === active && !ended.has(row.turnId)) emit(row)
    })
  }

  const listen = <T>(listeners: Set<T>, listener: T): (() => void) => {
    listeners.add(listener)
    start()
    return () => {
      listeners.delete(listener)
      if (replyListeners.size || endListeners.size) return
      unsubscribe?.()
      unsubscribe = undefined
    }
  }

  return {
    send,
    onReply: (listener) => listen(replyListeners, listener),
    onTurnEnd: (listener) => listen(endListeners, listener),
    conversation
  }
}
