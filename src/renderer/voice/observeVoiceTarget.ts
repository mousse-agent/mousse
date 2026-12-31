import type { SpeechAttachments } from '../readAloud/speechText'
import { noteHeard } from './noteHeard'
import type { VoiceReply, VoiceSendOptions, VoiceStall, VoiceTarget, VoiceTargetStatus } from './voiceTarget'

/** What was said, from the moment it is decided until the agent reads it. */
export interface SentWords {
  id: string
  text: string
  /** It still waits for something else to go first (`VoiceSendOptions.after`): nobody can have read it. */
  held?: boolean
}

/** Where the agent read the words: the rows before `at` were written without them. */
export interface WordsRead {
  at: number
  /** The turn that read them; absent when the transcript does not say. */
  turnId?: string
}

export interface ReplySnapshot {
  activeTurnId: string | null
  settledTurnId?: string | null
  failures?: readonly { rowId: string; turnId: string; error: string }[]
  attachments?: ReadonlyMap<string, SpeechAttachments>
  rows: readonly VoiceReply[]
  card?: boolean
  stalled?: VoiceStall
  /**
   * Null while the agent has not read `words`. `late`: nothing runs or waits any more, so the likeliest place will do.
   */
  readWords: (words: SentWords, late: boolean) => WordsRead | null
}

interface ReplySource {
  read: () => ReplySnapshot
  subscribe: (refresh: () => void) => () => void
  conversation: VoiceTarget['conversation']
}

/** How long words may wait in the queue before that is worth saying: most are read well before. */
const QUEUED_STALL_MS = 4_000
/** How long an answer is awaited while nothing runs, waits or asks: its turn may be about to start. */
const NOTHING_RUNS_MS = 10_000

/** Any turn that ends next: the transcript did not say which one read the words. */
const ANY_TURN = Symbol('any turn')

/**
 * Follows one conversation while voice chat is open, ignoring the transcript already on screen.
 *
 * One turn, one answer: from the moment words are handed over, nothing is handed on until the agent has read them. What was
 * written before that is never handed on, even when it still grows. What the same turn writes after it is an answer of
 * its own (`VoiceReply.turnId`); words a turn never read are answered by the turn that does.
 */
export function observeVoiceTarget(send: (text: string, options: Omit<VoiceSendOptions, 'after'> & { requestId: string }) => Promise<void>,
  { read, subscribe, conversation }: ReplySource): VoiceTarget {
  const replyListeners = new Set<(reply: VoiceReply) => void>()
  const finalListeners = new Set<(rowId: string, final: true | 'end') => void>()
  const endListeners = new Set<(turnId: string, error?: string, attachments?: SpeechAttachments) => void>()
  const statusListeners = new Set<() => void>()
  /** What was said and not read yet, in order. The answer is the one written after the last of them. */
  let unread: SentWords[] = []
  let sending = 0
  /** The conversation it talked in last: voice chat may end because that one is no longer shown. */
  let talkedIn = conversation()
  /** The turn that read the last words and has not ended yet. */
  let answering: string | typeof ANY_TURN | null = null
  let status: VoiceTargetStatus = { card: false, awaiting: false }
  let toldStatus = status
  let stopFollowing: (() => void) | undefined
  let refresh: ((late?: boolean) => void) | undefined
  let queuedTimer: ReturnType<typeof setTimeout> | undefined
  let queuedLong = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const setStatus = (next: ReplySnapshot): void => {
    talkedIn = conversation() ?? talkedIn
    const stalled = next.stalled === 'queued' && !queuedLong ? undefined : next.stalled
    const awaiting = unread.length > 0 || answering !== null || next.activeTurnId !== null
    status = { card: Boolean(next.card), awaiting, ...(stalled && awaiting && !next.card ? { stalled } : {}) }
  }

  const tellStatus = (): void => {
    if (status.card === toldStatus.card && status.awaiting === toldStatus.awaiting && status.stalled === toldStatus.stalled) return
    toldStatus = status
    for (const listener of statusListeners) listener()
  }

  /** Starts and stops the two waits above, from what the conversation shows now. */
  const syncTimers = (next: ReplySnapshot): void => {
    const owed = unread.length > 0 || answering !== null
    if (next.stalled === 'queued' && owed && !next.card) {
      if (!queuedLong) queuedTimer ??= setTimeout(() => {
        queuedLong = true
        refresh?.()
      }, QUEUED_STALL_MS)
    } else {
      clearTimeout(queuedTimer)
      queuedTimer = undefined
      queuedLong = false
    }
    if (owed && !sending && !next.activeTurnId && !next.card && !next.stalled) {
      idleTimer ??= setTimeout(() => {
        idleTimer = undefined
        refresh?.(true)
      }, NOTHING_RUNS_MS)
    } else {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const follow = (): void => {
    const initial = read()
    const history = new Set(initial.rows.map(({ rowId }) => rowId))
    const reportedFailures = new Set(initial.failures?.map(({ rowId }) => rowId))
    const completed = new Set<string>()
    if (initial.settledTurnId) completed.add(initial.settledTurnId)
    const visible = new Map<string, string>()
    /** The words each row was final with. */
    const finals = new Map<string, string>()
    /** The answer a turn's rows belong to now, once words were read in the middle of it. */
    const answers = new Map<string, string>()
    let answerCount = 0
    const answerOf = (turnId: string): string => answers.get(turnId) ?? turnId
    /** Answers that handed at least one row to a listener, and those that handed words. */
    const emitted = new Set<string>()
    const spoke = new Set<string>()
    /**
     * The turns that ended with words not handed on, oldest first: unread ones held them back, or they reach the
     * transcript late. They are still read, once and in order, until the agent reads something newer or a later turn
     * speaks. A turn settled before voice chat opened, or one that spoke and then ended, never counts.
     */
    const owed = new Set<string>()
    let gated = false
    /** The agent read something newer, or nothing will be read any more: what is owed is not wanted now. */
    const dropOwed = (): void => {
      for (const turnId of owed) if (emitted.has(answerOf(turnId))) for (const listener of endListeners) listener(answerOf(turnId))
      owed.clear()
    }
    /** What was on screen while words were unread, even if it has gone since. */
    const shownUnread = new Set<string>()
    let active = initial.activeTurnId
    setStatus(initial)
    toldStatus = status

    refresh = (late = false) => {
      const next = read()
      const words = unread.at(-1)
      if (words) for (const { rowId } of next.rows) shownUnread.add(rowId)
      let found = words && !words.held ? next.readWords(words, late) : null
      if (late && !found) {
        // Nothing answers, and nothing will: what was written meanwhile was for earlier words.
        unread = []
        answering = null
        dropOwed()
        for (const { rowId } of next.rows) history.add(rowId)
      }
      if (found) {
        unread = []
        dropOwed()
        const before = next.rows.slice(0, found.at)
        for (const { rowId } of next.rows.slice(found.at)) shownUnread.delete(rowId)
        for (const rowId of shownUnread) history.add(rowId)
        shownUnread.clear()
        for (const { rowId } of before) history.add(rowId)
        const turnId = found.turnId ?? next.rows[found.at]?.turnId ?? next.activeTurnId ?? next.settledTurnId ?? null
        answering = turnId ?? ANY_TURN
        if (turnId !== null) {
          // It may have been seen to end while its last rows were still on their way.
          completed.delete(turnId)
          if (emitted.has(answerOf(turnId)) || before.some((row) => row.turnId === turnId)) {
            const over = answerOf(turnId)
            answers.set(turnId, `${turnId}~${++answerCount}`)
            setStatus(next)
            if (emitted.has(over)) for (const listener of endListeners) listener(over)
          }
        }
      }
      const wasGated = gated
      gated = unread.length > 0
      // The words that held these answers back were refused: they end again, now with what they wrote.
      if (wasGated && !gated) {
        for (const turnId of owed) completed.delete(turnId)
        owed.clear()
      }
      // Rows of a turn that is over are delivered once, and end that turn again so the session finishes them.
      const fresh = gated ? [] : next.rows.filter((row) => !history.has(row.rowId) &&
        (!completed.has(row.turnId) || (owed.has(row.turnId) && row.text.trim())))
      // In the order they were written: the previous turn's final rows before the next turn speaks.
      const ended = new Map<string, string | undefined>()
      if (active && active !== next.activeTurnId && !completed.has(active) && !fresh.some((row) => row.turnId === active)) ended.set(active, undefined)
      for (const row of fresh) {
        if (row.turnId !== next.activeTurnId) ended.set(row.turnId, undefined)
      }
      if (next.settledTurnId && !completed.has(next.settledTurnId)) ended.set(next.settledTurnId, undefined)
      for (const { rowId, turnId, error } of next.failures ?? []) {
        if (reportedFailures.has(rowId)) continue
        reportedFailures.add(rowId)
        ended.set(turnId, error)
      }
      const emit = (row: VoiceReply): void => {
        emitText(row)
        if (!row.final || finals.get(row.rowId) === row.text) return
        finals.set(row.rowId, row.text)
        for (const listener of finalListeners) listener(row.rowId, row.final)
      }
      const emitText = (row: VoiceReply): void => {
        if (visible.get(row.rowId) === row.text) return
        visible.set(row.rowId, row.text)
        const answerId = answerOf(row.turnId)
        emitted.add(answerId)
        if (row.text.trim()) {
          spoke.add(answerId)
          // A turn older than one that speaks has had its time.
          for (const turnId of owed) {
            owed.delete(turnId)
            if (turnId === row.turnId) break
          }
        }
        for (const listener of replyListeners) listener(answerId === row.turnId ? row : { ...row, turnId: answerId })
      }
      active = next.activeTurnId
      setStatus(next)
      for (const [turnId, error] of ended) {
        for (const row of fresh) {
          if (row.turnId !== turnId) continue
          emit(row)
          visible.delete(row.rowId)
        }
        completed.add(turnId)
        if (gated || !spoke.has(answerOf(turnId))) owed.add(turnId)
        if (answering === turnId || (answering === ANY_TURN && !found)) answering = null
        setStatus(next)
        // It may go on once the words that hold it back are refused: it ends then, or when they are read.
        if (gated && !error && emitted.has(answerOf(turnId))) continue
        // A turn that ended before it read the last words says nothing more: their answer is still to come.
        const turnAttachments = gated || (answering !== null && answering !== turnId) ? undefined : next.attachments?.get(turnId)
        for (const listener of endListeners) {
          if (turnAttachments) listener(answerOf(turnId), error, turnAttachments)
          else listener(answerOf(turnId), error)
        }
      }
      for (const row of fresh) if (row.turnId === active && !ended.has(row.turnId)) emit(row)
      setStatus(next)
      syncTimers(next)
      tellStatus()
    }
    stopFollowing = subscribe(() => refresh?.())
    syncTimers(initial)
  }

  const listen = <T>(listeners: Set<T>, listener: T): (() => void) => {
    listeners.add(listener)
    if (!stopFollowing) follow()
    return () => {
      listeners.delete(listener)
      if (replyListeners.size || finalListeners.size || endListeners.size || statusListeners.size) return
      stopFollowing?.()
      stopFollowing = undefined
      refresh = undefined
      clearTimeout(queuedTimer)
      clearTimeout(idleTimer)
      queuedTimer = idleTimer = undefined
    }
  }

  return {
    noteHeard: async (parts) => {
      const now = conversation() ?? talkedIn
      if (now) await noteHeard(now, parts)
    },
    send: async (text, { after, write, ...options } = {}) => {
      const words: SentWords = { id: options.requestId ?? crypto.randomUUID(), text, held: after !== undefined }
      unread.push(words)
      sending++
      refresh?.()
      try {
        if (after) await after
        if (after && write) words.text = write()
        words.held = false
        await send(words.text, { ...options, requestId: words.id })
      } catch (error) {
        unread = unread.filter((entry) => entry !== words)
        throw error
      } finally {
        sending--
        refresh?.()
      }
    },
    onReply: (listener) => listen(replyListeners, listener),
    onRowFinal: (listener) => listen(finalListeners, listener),
    onTurnEnd: (listener) => listen(endListeners, listener),
    status: () => status,
    onStatus: (listener) => listen(statusListeners, listener),
    conversation
  }
}
