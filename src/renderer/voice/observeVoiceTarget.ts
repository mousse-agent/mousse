import type { SpeechAttachments } from '../readAloud/speechText'
import type { VoiceReply, VoiceTarget } from './voiceTarget'

interface ReplySnapshot {
  activeTurnId: string | null
  settledTurnId?: string | null
  failures?: readonly { rowId: string; turnId: string; error: string }[]
  attachments?: ReadonlyMap<string, SpeechAttachments>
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
  const endListeners = new Set<(turnId: string, error?: string, attachments?: SpeechAttachments) => void>()
  let unsubscribe: (() => void) | undefined

  const start = (): void => {
    if (unsubscribe) return
    const initial = read()
    const history = new Set(initial.rows.map(({ rowId }) => rowId))
    const reportedFailures = new Set(initial.failures?.map(({ rowId }) => rowId))
    const completed = new Set<string>()
    if (initial.settledTurnId) completed.add(initial.settledTurnId)
    const visible = new Map<string, string>()
    /** Turns that handed at least one row to a listener. */
    const emittedTurns = new Set<string>()
    /**
     * The last turn that ended here with no row: a short reply can reach the transcript after its turn settled. Its
     * rows arriving before another turn starts are still spoken, once. A turn settled before voice chat opened, or
     * one that already spoke (and may have been interrupted), never counts.
     */
    let silentlyEnded: string | null = null
    let active = initial.activeTurnId
    unsubscribe = subscribe(() => {
      const next = read()
      const ended = new Map<string, string | undefined>()
      if (active && active !== next.activeTurnId && !completed.has(active)) ended.set(active, undefined)
      if (next.settledTurnId && !completed.has(next.settledTurnId)) ended.set(next.settledTurnId, undefined)
      // Drain the previous turn's final rows before speaking the next turn. Late rows of a turn that ended silently
      // are delivered once, and end that turn again so the session finishes them.
      if (silentlyEnded && next.activeTurnId) silentlyEnded = null
      const late = silentlyEnded
      const fresh = next.rows.filter((row) => !history.has(row.rowId) && (!completed.has(row.turnId) || row.turnId === late))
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
        emittedTurns.add(row.turnId)
        for (const listener of replyListeners) listener(row)
      }
      active = next.activeTurnId
      for (const [turnId, error] of ended) {
        for (const row of fresh) {
          if (row.turnId !== turnId) continue
          emit(row)
          visible.delete(row.rowId)
        }
        // Delivering a late reply clears only its own allowance; a turn that settles silently arms one, unless a newer
        // turn is already active.
        if (turnId === late) {
          if (silentlyEnded === turnId) silentlyEnded = null
        } else if (!completed.has(turnId)) {
          silentlyEnded = emittedTurns.has(turnId) || next.activeTurnId ? null : turnId
        }
        completed.add(turnId)
        const turnAttachments = next.attachments?.get(turnId)
        for (const listener of endListeners) {
          if (turnAttachments) listener(turnId, error, turnAttachments)
          else listener(turnId, error)
        }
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
