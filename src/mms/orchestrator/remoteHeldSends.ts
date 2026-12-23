import type { StatementSync } from 'node:sqlite'
import type { RoutedAgentMark } from '../../shared/bridge/routed'
import { qualifyId } from '../../shared/threadRef'
import { holdOutcomeNote } from '../run/AgentChains'
import { RemoteThreadRefusal, type RemoteHeld, type RemoteHeldState, type RemoteSent } from './RemoteLaunchedThreads'

/** A message an agent here sent to a thread on another computer that the computer held for a person there (issue #2045). */
export interface RemoteHeldSend {
  /** The sender's request key (`thread_send:<thread>:<id>`): its retry finds this, and its notify watch is named by it. */
  requestKey: string
  node: string
  computer: string
  remoteThreadId: string
  holdId: string
  senderThreadId: string
  senderRunId: string
  mark: RoutedAgentMark
  /** The sender asked to be told when the work its message starts settles. */
  notify: boolean
  /** The sender's Stop generation when it sent the message: a Stop after it means its notice starts no turn. */
  stopGeneration: number
  /** How the message began, for the note its sender reads. */
  preview: string
}

/** A quiet note for the sender: Mousse's words, and words from the other computer kept apart as quoted data. */
export interface RemoteHeldNote {
  text: string
  quote?: { from: string; text: string }
}

export interface RemoteHeldSendsDeps {
  db: { statement(sql: string): StatementSync }
  /** What became of it there (`RemoteLaunchedThreads.heldSend`); throws the refusal that says why it could not be read. */
  read(row: RemoteHeldSend, signal: AbortSignal): Promise<RemoteHeldState>
  /** The notify watch of the run Continue started there, as for a message that computer took at once. */
  watch(row: RemoteHeldSend, runId: string): void
  /** A quiet note in the sender's thread (`postNote`, keyed by `key`, so it is posted once). */
  note(row: RemoteHeldSend, key: string, note: RemoteHeldNote): void
  /** The sender's thread is still here: one deleted or expired is followed no more. */
  senderLive(threadId: string): boolean
  now?: () => number
  /** How often held messages are read again (default 30 s). */
  pollMs?: number
}

/**
 * What was decided for a message, written before its note or watch (`settling`), so a restart finishes it and never
 * posts it twice (the note and the watch are keyed). `told`: its retry learned it, and was answered with it.
 */
type Decision = { state: Exclude<RemoteHeldState, { status: 'held' }>; told?: true; senderGone?: true; reason?: string; said?: string }

/** Kept this long, then the sender is told it is no longer followed. */
const FOLLOW_MS = 30 * 24 * 60 * 60 * 1000
/** Refusals that pass: the computer cannot be reached or is slow now, and is asked again on a later pass. */
const PASSING = new Set(['computer_offline', 'computer_connecting', 'computer_needs_update', 'computer_slow', 'outcome_uncertain', 'cancelled'])
const STOPPED = 'The person chose Stop, so it was not sent. Do not send it again unless the person asks.'

/**
 * Follows the messages agents here sent that another computer held at its chain's limit for a person there, until the
 * person answers (issue #2045). The sender learns what they chose as a sender on one computer does: a quiet note after
 * Stop or a failed Continue, and the notify watch it asked for once Continue sends it. Nothing is dropped silently: a
 * computer that cannot say (an older one, a thread gone, sharing off) leaves the sender a note saying so. A retry of the
 * send learns a decided outcome itself (`held`), and the follow ends.
 */
export class RemoteHeldSends {
  private timer: ReturnType<typeof setTimeout> | undefined
  private passing: Promise<void> | undefined
  private closed = true
  private abort = new AbortController()

  constructor(private readonly deps: RemoteHeldSendsDeps) {}

  start(): void {
    this.closed = false
    this.abort = new AbortController()
    this.schedule(0)
  }

  /**
   * Stops following: a read under way is abandoned and nothing touches the database after this. The promise ends with
   * the pass under way, which the profile awaits before its database closes.
   */
  close(): Promise<void> {
    this.closed = true
    this.abort.abort()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    return this.passing ?? Promise.resolve()
  }

  /** Waits for a pass under way (tests). */
  async settled(): Promise<void> {
    while (this.passing) await this.passing
  }

  /**
   * A held answer to a send from here. The first is kept to follow. A retry (the routed ledger answers it as it first
   * did) reads what became of it now: sent is answered as sent, Stop or a failed Continue is refused, as on one computer.
   * Anything else (still held, not known there, not readable now) is answered as held and left to the follower.
   */
  async held(row: RemoteHeldSend, answer: RemoteHeld): Promise<RemoteSent | RemoteHeld> {
    if (this.closed) return answer
    const kept = this.get(row)
    if (!kept) {
      this.deps.db
        .statement(`INSERT OR IGNORE INTO remote_held_sends(request_key, node, remote_thread_id, computer, hold_id, sender_thread_id, sender_run_id, mark, notify, stop_generation, preview, state, created_at, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)`)
        .run(row.requestKey, row.node, row.remoteThreadId, row.computer, answer.holdId, row.senderThreadId, row.senderRunId, JSON.stringify(row.mark), row.notify ? 1 : 0, row.stopGeneration, row.preview.slice(0, 300), this.at(), this.at())
      this.schedule(this.deps.pollMs ?? 30_000)
      return answer
    }
    // Decided already: answered with what was decided, as often as it is asked.
    if (kept.state !== 'held') return kept.outcome ? replay(kept.row, kept.outcome.state, answer) : { ...answer, replayed: true }
    let state: RemoteHeldState
    try {
      state = await this.deps.read(kept.row, this.abort.signal)
    } catch {
      return { ...answer, replayed: true }
    }
    if (this.closed) return { ...answer, replayed: true }
    // Held, or not known there: the follower decides, and tells the sender with a note.
    if (state.status !== 'held' && state.status !== 'unknown') this.settle(kept.row, { state, told: true })
    return replay(kept.row, state, answer)
  }

  /** One pass: finishes what a restart cut off, then reads every message still held there. Never throws. */
  async pass(): Promise<void> {
    for (const { row, outcome } of this.rows('settling')) {
      if (this.closed) return
      this.finish(row, outcome!)
    }
    for (const { row, createdAt } of this.rows('held')) {
      if (this.closed) return
      // A sender deleted or expired: nothing would show a note, so it is followed no more.
      if (!this.deps.senderLive(row.senderThreadId)) {
        this.settle(row, { state: { status: 'unknown' }, senderGone: true })
        continue
      }
      if (this.now() - createdAt > FOLLOW_MS) {
        this.settle(row, { state: { status: 'unknown' }, reason: 'it waited for a person there for 30 days, and Mousse no longer follows it' })
        continue
      }
      let decision: Decision | undefined
      try {
        const state = await this.deps.read(row, this.abort.signal)
        if (state.status !== 'held') decision = { state }
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (!(typeof code === 'string' && PASSING.has(code))) decision = { state: { status: 'unknown' }, said: error instanceof Error ? error.message : String(error) }
      }
      if (this.closed) return
      if (decision) this.settle(row, decision)
    }
  }

  /** Writes the decision once (`settling`), then makes its note or watch and ends the follow. */
  private settle(row: RemoteHeldSend, decision: Decision): void {
    if (this.closed) return
    const changed = this.deps.db
      .statement("UPDATE remote_held_sends SET state = 'settling', outcome = ?, updated_at = ? WHERE request_key = ? AND node = ? AND remote_thread_id = ? AND state = 'held'")
      .run(JSON.stringify(decision), this.at(), row.requestKey, row.node, row.remoteThreadId)
    if (Number(changed.changes) === 1) this.finish(row, decision)
  }

  /**
   * The note or watch a decision makes (each keyed, so doing it again after a restart makes nothing twice), then
   * `settled`. A note that could not be posted leaves it `settling`, and the next pass tries again.
   */
  private finish(row: RemoteHeldSend, decision: Decision): void {
    if (this.closed) return
    const target = `thread ${qualifyId(row.node, row.remoteThreadId)} on ${row.computer}`
    const key = `remote-hold:${row.node}:${row.remoteThreadId}:${row.requestKey}`
    let told = true
    const tell = (note: RemoteHeldNote) => {
      try {
        this.deps.note(row, key, note)
      } catch (error) {
        told = false
        console.warn('the sender of a message held on another computer could not be told what became of it yet', { requestKey: row.requestKey, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const { state } = decision
    if (state.status === 'sent') {
      if (row.notify && state.runId) {
        try {
          this.deps.watch(row, state.runId)
        } catch (error) {
          tell({ text: holdOutcomeNote(target, `The person chose Continue and it was sent, but Mousse could not watch it (${error instanceof Error ? error.message : String(error)}): use thread_wait on that thread.`, row.preview) })
        }
      }
    } else if (!decision.told && !decision.senderGone) {
      if (state.status === 'stopped') tell({ text: holdOutcomeNote(target, STOPPED, row.preview) })
      else if (state.status === 'failed')
        tell({ text: holdOutcomeNote(target, `The person chose Continue, but it could not be sent; the reason ${row.computer} gave is quoted below.`, row.preview), quote: { from: row.computer, text: state.reason } })
      else
        tell({
          text: holdOutcomeNote(target, `Mousse cannot learn what the person there chose${decision.reason ? ` (${decision.reason})` : decision.said ? '; why is quoted below' : ''}: thread_read on that thread shows whether it was sent.`, row.preview),
          ...(decision.said ? { quote: { from: row.computer, text: decision.said } } : {})
        })
    }
    if (this.closed || !told) return
    this.deps.db
      .statement("UPDATE remote_held_sends SET state = 'settled', updated_at = ? WHERE request_key = ? AND node = ? AND remote_thread_id = ? AND state = 'settling'")
      .run(this.at(), row.requestKey, row.node, row.remoteThreadId)
  }

  private get(row: Pick<RemoteHeldSend, 'requestKey' | 'node' | 'remoteThreadId'>): { row: RemoteHeldSend; state: string; outcome?: Decision } | undefined {
    const found = this.deps.db
      .statement('SELECT * FROM remote_held_sends WHERE request_key = ? AND node = ? AND remote_thread_id = ?')
      .get(row.requestKey, row.node, row.remoteThreadId)
    return found ? { ...toRow(found), state: String(found.state) } : undefined
  }

  private rows(state: 'held' | 'settling'): Array<{ row: RemoteHeldSend; createdAt: number; outcome?: Decision }> {
    if (this.closed) return []
    return this.deps.db.statement('SELECT * FROM remote_held_sends WHERE state = ? ORDER BY created_at').all(state).map(toRow)
  }

  private schedule(ms: number): void {
    if (this.closed || this.passing || (this.timer && ms > 0)) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.passing = this.pass()
        .catch((error) => console.warn('a pass over messages held on other computers failed', { error: error instanceof Error ? error.message : String(error) }))
        .finally(() => {
          this.passing = undefined
          if (this.closed) return
          const waiting = this.deps.db.statement("SELECT 1 AS found FROM remote_held_sends WHERE state IN ('held', 'settling') LIMIT 1").get()
          if (waiting) this.schedule(this.deps.pollMs ?? 30_000)
        })
    }, ms)
    this.timer.unref?.()
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private at(): string {
    return new Date(this.now()).toISOString()
  }
}

/** A retry's answer: sent as sent, Stop or a failed Continue refused as on one computer, anything else still held. */
function replay(row: RemoteHeldSend, state: RemoteHeldState, answer: RemoteHeld): RemoteSent | RemoteHeld {
  switch (state.status) {
    case 'sent':
      return { status: 'sent', ...(state.runId ? { runId: state.runId } : {}), queued: state.queued, replayed: true, ...(state.joinedRunId ? { joinedRunId: state.joinedRunId } : {}), ...(state.queued && state.notJoined ? { notJoined: state.notJoined } : {}) }
    case 'stopped':
      throw new RemoteThreadRefusal('message_not_sent', STOPPED, row.computer)
    case 'failed':
      throw new RemoteThreadRefusal('message_not_sent', `The person chose Continue, but it could not be sent: ${state.reason}`, row.computer, { reason: state.reason })
    default:
      return { ...answer, replayed: true }
  }
}

function toRow(found: Record<string, unknown>): { row: RemoteHeldSend; createdAt: number; outcome?: Decision } {
  return {
    row: {
      requestKey: String(found.request_key),
      node: String(found.node),
      computer: String(found.computer),
      remoteThreadId: String(found.remote_thread_id),
      holdId: String(found.hold_id),
      senderThreadId: String(found.sender_thread_id),
      senderRunId: String(found.sender_run_id),
      mark: JSON.parse(String(found.mark)) as RoutedAgentMark,
      notify: Number(found.notify) === 1,
      stopGeneration: Number(found.stop_generation),
      preview: String(found.preview)
    },
    createdAt: Date.parse(String(found.created_at)),
    ...(typeof found.outcome === 'string' ? { outcome: JSON.parse(found.outcome) as Decision } : {})
  }
}
