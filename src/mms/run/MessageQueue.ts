import { createHash, randomUUID } from 'node:crypto'
import type { Starter } from '../../shared/access'
import type { QueuedMessage } from '../../shared/types'
import type { ProfileDatabase } from './db/ProfileDatabase'
import { isResumeSource } from './delegation/sources'
import { stableStringify } from './json'
import { heldByStop, normalizeQueuedMessages, QueueConflictError, sortQueue } from '../queue/ThreadMessageQueue'
import {
  deleteMessageImages,
  loadMessageImages,
  queueImageFileName,
  readQueueImageFile,
  storeMessageImages,
  sweepOrphanQueueImages
} from '../queue/queueImageFiles'

/**
 * Every thread's queued and steered messages, one row each in `queue_messages` (run.db): the one durable record of
 * who owns a message between the moment it is sent and the moment the transcript has it.
 *
 * Ownership (`state`):
 *  - `queued`: Mousse holds it and may dispatch it.
 *  - `dispatched`: taken by the turn it opens, or, a steer, offered to a provider, under `dispatch_token` (one fresh token
 *    per attempt).
 *  - `provider_owned`: the provider took responsibility for it (queued it on its side) under that token.
 *  - `consumed`: its turn took it, or the provider read it. The transcript write it owes thread.db is in `consumed`; once that write
 *    commits the row is deleted. Committed here first, so a crash in between is finished, never repeated.
 *  - `held`: a Stop held it before delivery; it waits for a person (edit, send now, delete).
 *  - `uncertain`: whether the provider read it is unknown (`markUncertain`): the daemon stopped, or a cancel nobody
 *    confirmed. Never sent again on its own; a person resends or dismisses it. Never a hidden message.
 *
 * Every change of ownership after `queued` names the row's `dispatch_token` (`WHERE message_id = ? AND
 * dispatch_token = ?`): a callback from an earlier attempt changes nothing.
 *
 * The rest of the queue's rules (order, editing, steering, Stop holds) stay pure functions over `QueuedMessage[]`
 * (`ThreadMessageQueue.ts`): `mutate` reads a thread's rows, applies one, and writes the difference back in one
 * transaction, which also serializes writers across processes. Commands with a request id keep their receipt in
 * `receipts`, in the same transaction as the change and its side effects.
 */

export type QueueOwnership = 'queued' | 'dispatched' | 'provider_owned' | 'consumed' | 'held' | 'uncertain'
type QueueRowIntent = 'next_turn' | 'steer'

/** What a consumed message still owes thread.db: its transcript rows, keyed by `msgId`. */
export interface ConsumedWrite {
  /** The transcript message whose presence in thread.db (`items.msg_id`) proves the write happened. */
  msgId: string
  /** Transcript rows (`ChatMessage`), in order. */
  transcript: unknown[]
}

export interface ConsumedRow {
  messageId: string
  threadId: string
  dispatchToken: string
  write: ConsumedWrite
}

export interface QueueRowState {
  threadId: string
  state: QueueOwnership
  dispatchToken: string | null
}

interface Row {
  message_id: string
  thread_id: string
  ord: number
  state: QueueOwnership
  intent: QueueRowIntent
  target_run_id: string | null
  dispatch_token: string | null
  client_request_id: string | null
  payload: string
  consumed: string | null
  created_at: string
  updated_at: string
}

/** A string that stands for a queued image's data in a consumed write (the data stays in its file until then). */
const IMAGE_REF = '\u0000queue-image:'

const ROW_COLUMNS = 'message_id, thread_id, ord, state, intent, target_run_id, dispatch_token, client_request_id, payload, consumed, created_at, updated_at'

export interface QueueCommandRequest {
  /** The caller's request id: a retry returns the first result; the same id with other fields is refused. */
  clientRequestId: string
  /** The command (`queue_edit`, ...), stored with its receipt. */
  kind: string
  /** The fields the caller supplied, hashed: a key that comes back with others is a mistake, not a retry. */
  fingerprint: string
}

/** A steer row of one run, with its ownership (`MessageQueue.steersOf`). */
export interface SteerRow {
  item: QueuedMessage
  state: QueueOwnership
  token: string | null
}

export class MessageQueue {
  private threadDirOf: ((threadId: string) => string | undefined) | undefined
  private readonly listeners = new Set<(threadId: string) => void>()

  constructor(readonly db: ProfileDatabase, options: { threadDir?: (threadId: string) => string | undefined } = {}) {
    this.threadDirOf = options.threadDir
  }

  /** Where each thread's image files live (its folder); set by the thread owner once its store is there. */
  setThreadDirs(threadDir: ((threadId: string) => string | undefined) | undefined): void {
    this.threadDirOf = threadDir
  }

  private now(): string {
    return new Date(this.db.clock()).toISOString()
  }

  /**
   * Calls `listener` with the thread's id after every commit that changed one of its rows (in this process), once the
   * writer's synchronous step is over. The delivery of a live turn wakes on it (`DeliveryController`). Returns the
   * unsubscribe.
   */
  onChange(listener: (threadId: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(threadId: string): void {
    if (!this.listeners.size) return
    // After the commit, and after the writer's own synchronous code: a listener that writes the queue again (a live
    // turn's delivery claiming the row) never runs inside the writer's step.
    this.db.afterCommit(() => queueMicrotask(() => {
      for (const listener of [...this.listeners]) {
        try {
          listener(threadId)
        } catch {
          /* A listener cannot undo the commit. */
        }
      }
    }))
  }

  private threadDir(threadId: string): string | undefined {
    try {
      return this.threadDirOf?.(threadId)
    } catch {
      return undefined
    }
  }

  private rows(threadId: string): Row[] {
    return this.db
      .statement(`SELECT ${ROW_COLUMNS} FROM queue_messages WHERE thread_id = ? ORDER BY ord, created_at, message_id`)
      .all(threadId) as unknown as Row[]
  }

  private row(messageId: string): Row | undefined {
    return this.db.statement(`SELECT ${ROW_COLUMNS} FROM queue_messages WHERE message_id = ?`).get(messageId) as unknown as Row | undefined
  }

  /** The message a row holds, as the queue's rules see it (images by file unless `hydrate`). */
  private toItem(row: Row, hydrate: boolean): QueuedMessage | undefined {
    let raw: unknown
    try {
      raw = JSON.parse(row.payload)
    } catch {
      return undefined
    }
    if (row.state === 'uncertain' && raw && typeof raw === 'object') {
      const { claim: _claim, ...rest } = raw as QueuedMessage
      raw = { ...rest, state: 'uncertain' }
    }
    const [item] = normalizeQueuedMessages([raw], row.thread_id)
    if (!item) return undefined
    if (!hydrate) return item
    const dir = this.threadDir(row.thread_id)
    return dir ? loadMessageImages(dir, item) : item
  }

  /** The thread's messages, in order (consumed ones are on their way into the transcript and are not listed). */
  list(threadId: string): QueuedMessage[] {
    const out: QueuedMessage[] = []
    for (const row of this.rows(threadId)) {
      if (row.state === 'consumed') continue
      const item = this.toItem(row, true)
      if (item) out.push(item)
    }
    return sortQueue(out)
  }

  /** Whether the thread has any row at all (consumed ones included). */
  hasRows(threadId: string): boolean {
    return Boolean(this.db.statement('SELECT 1 AS found FROM queue_messages WHERE thread_id = ? LIMIT 1').get(threadId))
  }

  /** The threads that have rows, oldest row first. */
  threadIds(): string[] {
    return (this.db.statement('SELECT thread_id FROM queue_messages GROUP BY thread_id ORDER BY MIN(created_at)').all() as Array<{ thread_id: string }>)
      .map((row) => row.thread_id)
  }

  /** The messages other devices left that no turn has taken, in every thread (images by file): those of `starters`. */
  waitingFrom(starters: (starter: Starter) => boolean): QueuedMessage[] {
    const rows = this.db
      .statement(`SELECT ${ROW_COLUMNS} FROM queue_messages WHERE state IN ('queued', 'held') AND json_extract(payload, '$.starter') NOT IN ('local', 'unknown')`)
      .all() as unknown as Row[]
    return rows.flatMap((row) => this.toItem(row, false) ?? []).filter((item) => starters(item.starter))
  }

  /** The ids of the thread's rows, consumed ones included (what the image orphan sweep keeps). */
  liveMessageIds(threadId: string): Set<string> {
    return new Set((this.db.statement('SELECT message_id FROM queue_messages WHERE thread_id = ?').all(threadId) as Array<{ message_id: string }>).map((row) => row.message_id))
  }

  /** A message's ownership now, or undefined when it has no row (never queued, or gone). */
  ownership(messageId: string): QueueRowState | undefined {
    const row = this.db.statement('SELECT thread_id, state, dispatch_token FROM queue_messages WHERE message_id = ?').get(messageId) as
      | { thread_id: string; state: QueueOwnership; dispatch_token: string | null }
      | undefined
    return row ? { threadId: row.thread_id, state: row.state, dispatchToken: row.dispatch_token } : undefined
  }

  /**
   * The steer rows bound to run `runId` (`target_run_id`), oldest first, in every state but `consumed`: what a live
   * turn may claim (`queued`) and what it already handed to its provider.
   */
  steersOf(threadId: string, runId: string): SteerRow[] {
    const rows = this.db
      .statement(`SELECT ${ROW_COLUMNS} FROM queue_messages WHERE thread_id = ? AND intent = 'steer' AND target_run_id = ? AND state != 'consumed' ORDER BY ord, created_at, message_id`)
      .all(threadId, runId) as unknown as Row[]
    const out: SteerRow[] = []
    for (const row of rows) {
      const item = this.toItem(row, true)
      if (item) out.push({ item, state: row.state, token: row.dispatch_token })
    }
    return out
  }

  /**
   * One change to a thread's queue: `mutator` gets its messages and returns them as they should be, and the
   * difference is written in one transaction (joining the caller's, when there is one). `afterSave` runs inside it,
   * after the rows are written: what must commit with them (inbox rows marked as owned by an item that became durable).
   * A row's ownership after `queued` is kept unless the message itself changed it: `mutate` never turns a
   * provider-owned or consumed row back into anything else.
   */
  mutate(
    threadId: string,
    mutator: (items: QueuedMessage[]) => QueuedMessage[],
    options?: { afterSave?: (saved: QueuedMessage[]) => void }
  ): QueuedMessage[] {
    let saved: QueuedMessage[] = []
    this.db.transaction(() => {
      saved = this.applyInTransaction(threadId, mutator)
      options?.afterSave?.(saved)
    })
    return saved
  }

  /**
   * A command with a request id (`clientRequestId`): its change, side effects and receipt commit together. A retry
   * with the same id and fields returns the stored result and changes nothing; the same id with other fields, or for
   * another thread, is refused. `work` runs inside the transaction: it throws to change nothing.
   */
  command<R extends Record<string, unknown>>(
    threadId: string,
    request: QueueCommandRequest,
    work: (items: QueuedMessage[]) => { items: QueuedMessage[]; result: R }
  ): { result: R; replayed: boolean; items: QueuedMessage[] } {
    const key = queueReceiptKey(request.clientRequestId)
    let outcome: { result: R; replayed: boolean } | undefined
    let saved: QueuedMessage[] = []
    this.db.transaction(() => {
      const existing = this.db.statement('SELECT thread_id, command_kind, result FROM receipts WHERE client_request_id = ?').get(key) as
        | { thread_id: string; command_kind: string; result: string | null }
        | undefined
      if (existing) {
        if (existing.thread_id !== threadId) throw new QueueConflictError('request_conflict', 'This clientRequestId was already used for a change to another thread.')
        const stored = existing.result ? (JSON.parse(existing.result) as { fingerprint?: string; result?: R }) : {}
        if (existing.command_kind !== request.kind || stored.fingerprint !== request.fingerprint)
          throw new QueueConflictError('request_conflict', 'This clientRequestId was already used for a different command; use a new one for a new command, and the same one only to retry.')
        outcome = { result: (stored.result ?? {}) as R, replayed: true }
        return
      }
      let result: R | undefined
      saved = this.applyInTransaction(threadId, (items) => {
        const done = work(items)
        result = done.result
        return done.items
      })
      this.db
        .statement(`INSERT INTO receipts(client_request_id, thread_id, command_kind, status, result, created_at) VALUES(?, ?, ?, 'accepted', ?, ?)`)
        .run(key, threadId, request.kind, stableStringify({ fingerprint: request.fingerprint, result }), this.now())
      outcome = { result: result as R, replayed: false }
    })
    return { ...outcome!, items: outcome!.replayed ? this.list(threadId) : saved }
  }

  private applyInTransaction(threadId: string, mutator: (items: QueuedMessage[]) => QueuedMessage[]): QueuedMessage[] {
    const before = new Map<string, Row>()
    const consumed = new Set<string>()
    const current: QueuedMessage[] = []
    for (const row of this.rows(threadId)) {
      if (row.state === 'consumed') {
        consumed.add(row.message_id)
        continue
      }
      before.set(row.message_id, row)
      const item = this.toItem(row, true)
      if (item) current.push(item)
    }
    const next = normalizeQueuedMessages(mutator(sortQueue(current)), threadId)
    const dir = this.threadDir(threadId)
    const now = this.now()
    const removed: Array<{ id: string; keep?: Set<string> }> = []
    const kept = new Set<string>()
    for (const item of next) {
      // A consumed message is on its way into the transcript: a mutator that writes it again changes nothing.
      if (consumed.has(item.id) || kept.has(item.id)) continue
      kept.add(item.id)
      const existing = before.get(item.id)
      let stored = item
      let files: Set<string> | undefined
      if (item.images?.length) {
        // Images already in their files (named by `dataFile`) need no folder; new image data does.
        const hasData = item.images.some((image) => typeof image.data === 'string' && image.data.length > 0)
        if (hasData && !dir) throw new Error(`The folder of thread ${threadId} is not known; its queued images cannot be saved.`)
        const written = dir ? storeMessageImages(dir, item) : { item, files: new Set<string>() }
        stored = written.item
        files = written.files
      }
      const shape = rowShape(stored, existing)
      const payload = JSON.stringify(shape.payload)
      if (existing) {
        if (
          existing.payload === payload && existing.state === shape.state && existing.dispatch_token === shape.token &&
          existing.ord === shape.payload.order && existing.intent === shape.intent && existing.target_run_id === shape.target
        ) continue
        this.db
          .statement(`UPDATE queue_messages SET ord = ?, state = ?, intent = ?, target_run_id = ?, dispatch_token = ?, client_request_id = ?, payload = ?, updated_at = ? WHERE message_id = ?`)
          .run(shape.payload.order, shape.state, shape.intent, shape.target, shape.token, shape.payload.clientRequestId ?? null, payload, now, item.id)
        // Images the message no longer has (it was edited) go; those it still names stay.
        if (existing.payload.includes('"dataFile"')) removed.push({ id: item.id, keep: files ?? new Set() })
      } else {
        this.db
          .statement(`INSERT INTO queue_messages(${ROW_COLUMNS}) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
          .run(item.id, threadId, shape.payload.order, shape.state, shape.intent, shape.target, shape.token, shape.payload.clientRequestId ?? null, payload, now, now)
      }
    }
    const deleteRow = this.db.statement('DELETE FROM queue_messages WHERE message_id = ?')
    for (const id of before.keys()) {
      if (kept.has(id)) continue
      deleteRow.run(id)
      removed.push({ id })
    }
    if (dir && removed.length) this.db.afterCommit(() => {
      for (const entry of removed) deleteMessageImages(dir, entry.id, entry.keep)
    })
    this.changed(threadId)
    return sortQueue(next.filter((item) => !consumed.has(item.id)))
  }

  // ---- Ownership transitions after `queued`, each conditional on the dispatch token ----

  /**
   * `queued` → `dispatched` under `token` (a fresh one when none is given; a batch shares one); null when the message
   * is not queued.
   */
  dispatch(messageId: string, token: string = randomUUID()): string | null {
    return this.db.transaction(() => {
      const row = this.row(messageId)
      if (!row || row.state !== 'queued') return null
      const item = this.toItem(row, false)
      if (!item) return null
      const payload: QueuedMessage = { ...item, state: 'claimed', claim: { ownerPid: process.pid, ownerToken: token, claimedAt: this.now(), source: 'dispatch' } }
      return this.transition(row, 'dispatched', token, payload, ['queued']) ? token : null
    })
  }

  /** `dispatched` → `provider_owned`: the provider queued it on its side. */
  markProviderOwned(messageId: string, token: string): boolean {
    return this.db.transaction(() => {
      const row = this.ownedRow(messageId, token, ['dispatched'])
      return row ? this.transition(row, 'provider_owned', token, undefined, ['dispatched']) : false
    })
  }

  /** `provider_owned` → `dispatched` under a new token: the provider gave it back to be carried by another attempt. */
  redispatch(messageId: string, token: string): string | null {
    const next = randomUUID()
    return this.db.transaction(() => {
      const row = this.ownedRow(messageId, token, ['provider_owned'])
      if (!row) return null
      const item = this.toItem(row, false)
      if (!item) return null
      const payload: QueuedMessage = { ...item, state: 'claimed', claim: { ...(item.claim ?? { ownerPid: process.pid, claimedAt: this.now() }), ownerToken: next } }
      return this.transition(row, 'dispatched', next, payload, ['provider_owned']) ? next : null
    })
  }

  /** `dispatched` or `provider_owned` → `queued`: the provider refused it or confirmed it unread; it may be sent again. */
  requeue(messageId: string, token: string): boolean {
    return this.db.transaction(() => {
      const row = this.ownedRow(messageId, token, ['dispatched', 'provider_owned'])
      if (!row) return false
      const item = this.toItem(row, false)
      if (!item) return false
      // A Stop that reached it while it was claimed holds it.
      return this.transition(row, item.heldAfterStop ? 'held' : 'queued', null, waiting(item), ['dispatched', 'provider_owned'])
    })
  }

  /** `dispatched` or `provider_owned` → `held`: a Stop, and the provider confirmed it never read the message. */
  hold(messageId: string, token: string): boolean {
    return this.db.transaction(() => {
      const row = this.ownedRow(messageId, token, ['dispatched', 'provider_owned'])
      if (!row) return false
      const item = this.toItem(row, false)
      if (!item) return false
      return this.transition(row, 'held', null, heldByStop(waiting(item)), ['dispatched', 'provider_owned'])
    })
  }

  /**
   * `dispatched` or `provider_owned` → `uncertain`: whether the provider read this attempt cannot be established, so a
   * person decides. Nobody is shown a hidden message (a notice), so it is queued again: its agent may be told more
   * than once, as after any cut-off delivery of a notice, but is never left untold.
   */
  markUncertain(messageId: string, token: string): boolean {
    return this.db.transaction(() => {
      const row = this.ownedRow(messageId, token, ['dispatched', 'provider_owned'])
      if (!row) return false
      if (this.toItem(row, false)?.internal) return this.requeue(messageId, token)
      return this.transition(row, 'uncertain', token, undefined, ['dispatched', 'provider_owned'])
    })
  }

  /**
   * `dispatched` or `provider_owned` → `consumed`, with the transcript write the message owes thread.db. Committed
   * before that write: a crash after it finishes the write at boot (`listConsumed`), never delivers again.
   * Image data in `write` is kept as a reference to the message's image file until the row is finished.
   */
  markConsumed(messageId: string, token: string, write: ConsumedWrite): boolean {
    return this.db.transaction(() => {
      const row = this.ownedRow(messageId, token, ['dispatched', 'provider_owned'])
      if (!row) return false
      const item = this.toItem(row, true)
      const refs = new Map<string, string>()
      item?.images?.forEach((image, index) => {
        if (typeof image.data === 'string' && image.data) refs.set(image.data, queueImageFileName(item.id, index, image.data))
      })
      const consumed = JSON.stringify(withImageRefs(write, refs))
      const result = this.db
        .statement(`UPDATE queue_messages SET state = 'consumed', consumed = ?, updated_at = ? WHERE message_id = ? AND dispatch_token = ? AND state IN ('dispatched','provider_owned')`)
        .run(consumed, this.now(), messageId, token)
      const done = Number(result.changes) === 1
      if (done) this.changed(row.thread_id)
      return done
    })
  }

  /**
   * The consumed row is in thread.db now: it is deleted, with its image files. Only with the token it was consumed
   * under, when one is given.
   */
  finishConsumed(messageId: string, token?: string): boolean {
    const owner = this.ownership(messageId)
    const dir = owner ? this.threadDir(owner.threadId) : undefined
    const result = token === undefined
      ? this.db.statement(`DELETE FROM queue_messages WHERE message_id = ? AND state = 'consumed'`).run(messageId)
      : this.db.statement(`DELETE FROM queue_messages WHERE message_id = ? AND state = 'consumed' AND dispatch_token = ?`).run(messageId, token)
    const done = Number(result.changes) === 1
    if (done && dir) this.db.afterCommit(() => deleteMessageImages(dir, messageId))
    if (done && owner) this.changed(owner.threadId)
    return done
  }

  /**
   * `dispatched` → deleted: the attempt ended before any provider was handed the message (its turn was cancelled
   * before it started, or its transcript already had it). Only under its token.
   */
  withdraw(messageId: string, token: string): boolean {
    const row = this.ownership(messageId)
    const dir = row ? this.threadDir(row.threadId) : undefined
    const result = this.db.statement(`DELETE FROM queue_messages WHERE message_id = ? AND state = 'dispatched' AND dispatch_token = ?`).run(messageId, token)
    const done = Number(result.changes) === 1
    if (done && dir) this.db.afterCommit(() => deleteMessageImages(dir, messageId))
    if (done && row) this.changed(row.threadId)
    return done
  }

  /** Consumed rows still owed to thread.db, oldest first, with their image data put back. */
  listConsumed(threadId?: string): ConsumedRow[] {
    const rows = (threadId === undefined
      ? this.db.statement(`SELECT ${ROW_COLUMNS} FROM queue_messages WHERE state = 'consumed' ORDER BY updated_at, message_id`).all()
      : this.db.statement(`SELECT ${ROW_COLUMNS} FROM queue_messages WHERE state = 'consumed' AND thread_id = ? ORDER BY updated_at, message_id`).all(threadId)) as unknown as Row[]
    const out: ConsumedRow[] = []
    for (const row of rows) {
      let write: ConsumedWrite
      try {
        write = JSON.parse(row.consumed ?? 'null') as ConsumedWrite
      } catch {
        continue
      }
      if (!write || typeof write.msgId !== 'string') continue
      const dir = this.threadDir(row.thread_id)
      out.push({
        messageId: row.message_id,
        threadId: row.thread_id,
        dispatchToken: row.dispatch_token!,
        write: withImageData(write, (file) => (dir ? readQueueImageFile(dir, file) : undefined))
      })
    }
    return out
  }

  /**
   * Boot: the rows a stopped daemon left `dispatched` or `provider_owned`. A message that opens a turn is consumed before
   * its turn calls the provider (`acceptTurnUserInput`), so one still `dispatched` was never sent: it is queued again, in
   * its place (held, when a Stop reached it), unless its run's starts are `spent` (`RunEngine.startsSpent`). A provider
   * may have read any other. Both of these are `markUncertain`'s. Returns how many wait for a person.
   *
   * Earlier versions left hidden messages `uncertain`. A notice's still owns the rows nobody read, and a pause's continue
   * message has not ended its pause: the drain sends those, or drops them when that is over. Of the others (a goal's
   * turn, a continuation already admitted, a settle notice) nothing says whether they are still wanted: they stay.
   */
  recoverInFlight(spent: (runId: string) => boolean): number {
    return this.db.transaction(() => {
      const rows = this.db.statement(`SELECT ${ROW_COLUMNS} FROM queue_messages WHERE state IN ('dispatched','provider_owned','uncertain') ORDER BY created_at`).all() as unknown as Row[]
      let forPerson = 0
      for (const row of rows) {
        const item = this.toItem(row, false)
        if (!item) continue
        if (row.state === 'uncertain') {
          // As its timer's, also when a person's Resume now wrote it: one more than a day old is over (`autoResumeIsStale`).
          const resume = isResumeSource(item.source)
          if (item.internal && (resume ? !item.runId : item.inboxIds?.length)) this.transition(row, 'queued', null, { ...waiting(item), ...(resume ? { source: 'resume' } : {}) }, ['uncertain'])
        } else if (row.state === 'dispatched' && row.intent === 'next_turn' && !(item.runId && spent(item.runId))) this.requeue(row.message_id, row.dispatch_token!)
        else if (this.markUncertain(row.message_id, row.dispatch_token!) && !item.internal) forPerson += 1
      }
      return forPerson
    })
  }

  /** Boot: deletes a hidden message whose turn never took it and is not started again (its run's starts are spent). True when it did. */
  dropHidden(messageId: string): boolean {
    const row = this.row(messageId)
    return Boolean(row && this.toItem(row, false)?.internal && this.withdraw(messageId, row.dispatch_token ?? ''))
  }

  /**
   * A person's answer to an uncertain message: `resend` queues it again (a fresh attempt with a fresh run; a steer goes
   * as a turn of its own, since the turn it was meant for may be gone), `dismiss` deletes it. Recorded with its
   * receipt. `effects` runs inside the same transaction with the message as it was: the side effects of the answer
   * (the run it owned, a workflow command it was), so they commit with it or not at all.
   */
  resolveUncertain(
    threadId: string,
    messageId: string,
    action: 'resend' | 'dismiss',
    clientRequestId: string,
    effects?: (item: QueuedMessage, action: 'resend' | 'dismiss') => void
  ): { result: { outcome: 'resent' | 'dismissed'; itemId: string }; replayed: boolean; items: QueuedMessage[] } {
    const fingerprint = createHash('sha256').update(JSON.stringify([messageId, action])).digest('hex').slice(0, 16)
    return this.command<{ outcome: 'resent' | 'dismissed'; itemId: string }>(threadId, { clientRequestId, kind: 'queue_resolve_uncertain', fingerprint }, (items) => {
      const item = items.find((entry) => entry.id === messageId)
      if (!item) throw new QueueConflictError('queue_item_not_found', `Queue item ${messageId} is not in the queue.`, { itemId: messageId })
      if (item.state !== 'uncertain') throw new QueueConflictError('item_not_uncertain', `Queue item ${messageId} is not waiting for a decision.`, { itemId: messageId })
      effects?.(item, action)
      if (action === 'dismiss') return { items: items.filter((entry) => entry.id !== messageId), result: { outcome: 'dismissed' as const, itemId: messageId } }
      // The run of the earlier attempt is not this one's: a fresh run is made when it drains.
      const { steerRunId: _run, inboxEffectId: _effect, runId: _attemptRun, heldAfterStop: _held, heldForChangedHistory: _person, ...rest } = item
      const resent: QueuedMessage = { ...rest, intent: 'normal', state: 'pending' }
      return { items: items.map((entry) => (entry.id === messageId ? resent : entry)), result: { outcome: 'resent' as const, itemId: messageId } }
    })
  }

  /** Deletes the thread's rows (the thread was trashed); returns the messages they held, for an audit. */
  deleteThread(threadId: string): QueuedMessage[] {
    const dir = this.threadDir(threadId)
    return this.db.transaction(() => {
      const items = this.rows(threadId).map((row) => this.toItem(row, false)).filter((item): item is QueuedMessage => Boolean(item))
      this.db.statement('DELETE FROM queue_messages WHERE thread_id = ?').run(threadId)
      if (dir) this.db.afterCommit(() => { for (const item of items) deleteMessageImages(dir, item.id) })
      return items
    })
  }

  /** Removes the image files in `threadDir` that no row of the thread names and that are old enough (see `queueImageFiles.ts`). */
  sweepImages(threadId: string, threadDir: string, now = Date.now()): number {
    return sweepOrphanQueueImages(threadDir, this.liveMessageIds(threadId), now)
  }

  // ---- Workflow commands removed from the queue ----

  /** A queued workflow command was removed: it must never start. Written in the caller's transaction. */
  cancelWorkflow(invocationId: string, threadId: string): void {
    this.db
      .statement(`INSERT INTO receipts(client_request_id, thread_id, command_kind, status, result, created_at) VALUES(?, ?, 'workflow_cancel', 'accepted', NULL, ?) ON CONFLICT(client_request_id) DO NOTHING`)
      .run(workflowCancelKey(invocationId), threadId, this.now())
  }

  workflowCancelled(invocationId: string): boolean {
    return Boolean(this.db.statement(`SELECT 1 AS found FROM receipts WHERE client_request_id = ? AND command_kind = 'workflow_cancel'`).get(workflowCancelKey(invocationId)))
  }

  private ownedRow(messageId: string, token: string, from: readonly QueueOwnership[]): Row | undefined {
    const row = this.row(messageId)
    return row && row.dispatch_token === token && from.includes(row.state) ? row : undefined
  }

  /** One conditional change of ownership: matches the row's id, token and state as read, or changes nothing. */
  private transition(row: Row, state: QueueOwnership, token: string | null, payload: QueuedMessage | undefined, from: readonly QueueOwnership[]): boolean {
    const nextPayload = payload ? JSON.stringify(payload) : row.payload
    const placeholders = from.map(() => '?').join(', ')
    const result = row.dispatch_token === null
      ? this.db
        .statement(`UPDATE queue_messages SET state = ?, dispatch_token = ?, payload = ?, updated_at = ? WHERE message_id = ? AND dispatch_token IS NULL AND state IN (${placeholders})`)
        .run(state, token, nextPayload, this.now(), row.message_id, ...from)
      : this.db
        .statement(`UPDATE queue_messages SET state = ?, dispatch_token = ?, payload = ?, updated_at = ? WHERE message_id = ? AND dispatch_token = ? AND state IN (${placeholders})`)
        .run(state, token, nextPayload, this.now(), row.message_id, row.dispatch_token, ...from)
    const done = Number(result.changes) === 1
    if (done) this.changed(row.thread_id)
    return done
  }
}

/** The receipt key of a queue command (receipts are shared with run commands, whose ids are their own). */
export function queueReceiptKey(clientRequestId: string): string {
  return `queue-command:${clientRequestId}`
}

function workflowCancelKey(invocationId: string): string {
  return `workflow-cancel:${invocationId}`
}

/** A message given back to Mousse: waiting again, with no claim. */
function waiting(item: QueuedMessage): QueuedMessage {
  const { claim: _claim, ...rest } = item
  return { ...rest, state: item.intent === 'steer' ? 'steering' : 'pending' }
}

/** The row a message is written as: its ownership read from its state, never moved past what the row has. */
function rowShape(item: QueuedMessage, existing: Row | undefined): { payload: QueuedMessage; state: QueueOwnership; token: string | null; intent: QueueRowIntent; target: string | null } {
  const intent: QueueRowIntent = item.intent === 'steer' ? 'steer' : 'next_turn'
  const target = intent === 'steer' ? item.steerRunId ?? null : null
  if (item.state === 'claimed') {
    const token = item.claim?.ownerToken ?? existing?.dispatch_token ?? randomUUID()
    const payload = item.claim ? item : { ...item, claim: { ownerPid: process.pid, ownerToken: token, claimedAt: new Date().toISOString() } }
    const state: QueueOwnership = existing?.state === 'provider_owned' && existing.dispatch_token === token ? 'provider_owned' : 'dispatched'
    return { payload, state, token, intent, target }
  }
  if (item.state === 'uncertain') return { payload: item, state: 'uncertain', token: existing?.dispatch_token ?? null, intent, target }
  return { payload: item, state: item.heldAfterStop ? 'held' : 'queued', token: null, intent, target }
}

function mapStrings(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === 'string') return map(value)
  if (Array.isArray(value)) return value.map((entry) => mapStrings(entry, map))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = mapStrings(entry, map)
    return out
  }
  return value
}

function withImageRefs(write: ConsumedWrite, refs: ReadonlyMap<string, string>): ConsumedWrite {
  if (!refs.size) return write
  return mapStrings(write, (text) => (refs.has(text) ? IMAGE_REF + refs.get(text)! : text)) as ConsumedWrite
}

function withImageData(write: ConsumedWrite, read: (file: string) => string | undefined): ConsumedWrite {
  return mapStrings(write, (text) => (text.startsWith(IMAGE_REF) ? read(text.slice(IMAGE_REF.length)) ?? '' : text)) as ConsumedWrite
}
