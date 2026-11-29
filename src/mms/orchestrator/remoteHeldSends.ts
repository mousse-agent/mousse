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
  /** How the message began, for the note its sender reads. */
  preview: string
}

export interface RemoteHeldSendsDeps {
  db: { statement(sql: string): StatementSync }
  /** What became of it there (`RemoteLaunchedThreads.heldSend`); throws the refusal that says why it could not be read. */
  read(row: RemoteHeldSend): Promise<RemoteHeldState>
  /** The notify watch of the run Continue started there, as for a message that computer took at once. */
  watch(row: RemoteHeldSend, runId: string): void
  /** A quiet note in the sender's thread (`postNote`, keyed by `key`, so it is posted once). */
  note(row: RemoteHeldSend, key: string, text: string): void
  now?: () => number
  /** How often held messages are read again (default 30 s). */
  pollMs?: number
}

/** Kept this long, then the sender is told it is no longer followed. */
const FOLLOW_MS = 30 * 24 * 60 * 60 * 1000
/** Refusals that pass: the computer is offline or slow now, and is asked again on a later pass. */
const PASSING = new Set(['computer_offline', 'computer_slow', 'outcome_uncertain', 'cancelled'])
const STOPPED = 'The person chose Stop, so it was not sent. Do not send it again unless the person asks.'

/**
 * Follows the messages agents here sent that another computer held at its chain's limit for a person there, until the
 * person answers (issue #2045). The sender learns what they chose as a sender on one computer does: a quiet note after
 * Stop or a failed Continue, and the notify watch it asked for once Continue sends it. Nothing is dropped silently: a
 * computer that cannot say (an older one, a thread gone, sharing off) leaves the sender a note saying so. A retry of the
 * send learns the outcome itself (`learn`), and the follow ends.
 */
export class RemoteHeldSends {
  private timer: ReturnType<typeof setTimeout> | undefined
  private passing: Promise<void> | undefined
  private closed = true

  constructor(private readonly deps: RemoteHeldSendsDeps) {}

  start(): void {
    this.closed = false
    this.schedule(0)
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Waits for a pass under way (tests). */
  async settled(): Promise<void> {
    while (this.passing) await this.passing
  }

  /**
   * A held answer to a send from here. The first is kept to follow. A retry (the routed ledger answers it as it first
   * did) reads what became of it now: sent is answered as sent, Stop or a failed Continue is refused, as on one computer.
   */
  async held(row: RemoteHeldSend, answer: RemoteHeld): Promise<RemoteSent | RemoteHeld> {
    const kept = this.get(row.requestKey)
    if (!kept) {
      this.deps.db
        .statement(`INSERT OR IGNORE INTO remote_held_sends(request_key, node, remote_thread_id, computer, hold_id, sender_thread_id, sender_run_id, mark, notify, preview, state, created_at, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)`)
        .run(row.requestKey, row.node, row.remoteThreadId, row.computer, answer.holdId, row.senderThreadId, row.senderRunId, JSON.stringify(row.mark), row.notify ? 1 : 0, row.preview.slice(0, 300), this.at(), this.at())
      this.schedule(this.deps.pollMs ?? 30_000)
      return answer
    }
    let state: RemoteHeldState
    try {
      state = await this.deps.read(kept)
    } catch {
      return { ...answer, replayed: true }
    }
    if (state.status === 'held') return { ...answer, replayed: true }
    this.settle(kept, state, { told: true })
    if (state.status === 'sent') return { status: 'sent', ...(state.runId ? { runId: state.runId } : {}), queued: state.queued, replayed: true }
    if (state.status === 'stopped') throw new RemoteThreadRefusal('message_not_sent', STOPPED, kept.computer)
    if (state.status === 'failed') throw new RemoteThreadRefusal('message_not_sent', `The person chose Continue, but it could not be sent: ${state.reason}`, kept.computer)
    return { ...answer, replayed: true }
  }

  /** One read of every message still held there. Never throws. */
  async pass(): Promise<void> {
    const rows = this.deps.db.statement("SELECT * FROM remote_held_sends WHERE state = 'held' ORDER BY created_at").all().map(toRow)
    for (const { row, createdAt } of rows) {
      if (this.closed) return
      if (this.now() - createdAt > FOLLOW_MS) {
        this.settle(row, { status: 'unknown' }, { reason: 'it waited for a person there for 30 days, and Mousse no longer follows it' })
        continue
      }
      try {
        const state = await this.deps.read(row)
        if (state.status !== 'held') this.settle(row, state)
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (typeof code === 'string' && PASSING.has(code)) continue
        this.settle(row, { status: 'unknown' }, { reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  /** Ends the follow once, telling the sender what it has not learned by itself. */
  private settle(row: RemoteHeldSend, state: Exclude<RemoteHeldState, { status: 'held' }>, options: { told?: boolean; reason?: string } = {}): void {
    const changed = this.deps.db
      .statement("UPDATE remote_held_sends SET state = 'settled', outcome = ?, updated_at = ? WHERE request_key = ? AND state = 'held'")
      .run(state.status, this.at(), row.requestKey)
    if (Number(changed.changes) !== 1) return
    const target = `thread ${qualifyId(row.node, row.remoteThreadId)} on ${row.computer}`
    const tell = (text: string) => {
      try {
        this.deps.note(row, `remote-hold:${row.requestKey}`, text)
      } catch (error) {
        console.warn('the sender of a message held on another computer could not be told what became of it', { requestKey: row.requestKey, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (state.status === 'sent') {
      if (!row.notify || !state.runId) return
      try {
        this.deps.watch(row, state.runId)
      } catch (error) {
        tell(holdOutcomeNote(target, `The person chose Continue and it was sent, but Mousse could not watch it (${error instanceof Error ? error.message : String(error)}): use thread_wait on that thread.`, row.preview))
      }
      return
    }
    // A retry that learned it was refused with it already.
    if (options.told) return
    if (state.status === 'stopped') tell(holdOutcomeNote(target, STOPPED, row.preview))
    else if (state.status === 'failed') tell(holdOutcomeNote(target, `The person chose Continue, but it could not be sent: ${state.reason}`, row.preview))
    else tell(holdOutcomeNote(target, `Mousse cannot learn what the person there chose (${options.reason ?? `${row.computer} no longer knows the message`}): thread_read on that thread shows whether it was sent.`, row.preview))
  }

  private get(requestKey: string): RemoteHeldSend | undefined {
    const found = this.deps.db.statement('SELECT * FROM remote_held_sends WHERE request_key = ?').get(requestKey)
    return found ? toRow(found).row : undefined
  }

  private schedule(ms: number): void {
    if (this.closed || this.passing || (this.timer && ms > 0)) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.passing = this.pass().finally(() => {
        this.passing = undefined
        const waiting = this.deps.db.statement("SELECT 1 AS found FROM remote_held_sends WHERE state = 'held' LIMIT 1").get()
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

function toRow(found: Record<string, unknown>): { row: RemoteHeldSend; createdAt: number } {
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
      preview: String(found.preview)
    },
    createdAt: Date.parse(String(found.created_at))
  }
}
