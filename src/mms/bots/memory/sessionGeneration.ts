import { randomUUID } from 'node:crypto'
import type { BotStoreTx } from '../seams'

/**
 * Which of a bot's private conversations may still be used (docs/plans/bot-persistent-workers.md, "Recover without
 * reviving old instructions"). Every bot has one random generation in `bot_memory_state`. Each dispatch is stamped with
 * it, and each worker thread's conversation is bound to it. A Forget, a wipe, a reset and an import replace it in the
 * transaction that changes the records, so whatever an earlier conversation still holds is refused from that commit on,
 * also when Mousse stops before any cleanup. `/clear` deletes no source and leaves it alone.
 */

/** `id`: replaced whenever a source goes. `history`: replaced only when the whole history goes (a wipe, a reset, an import). */
export interface BotSessionStamp {
  id: string
  history: string
}

/** A worker thread's conversation, as it stands under the bot's generation now. */
export interface BotWorkerSession {
  threadId: string
  /** The activation and main dispatch (or consult) that last ran in it. */
  activationId: string
  n: number
  /** When this conversation began (wall-clock milliseconds): nothing of the thread from before it may be given back. */
  at: number
}

type Db = Pick<BotStoreTx, 'statement'>
interface Generation extends BotSessionStamp {
  /** A source went, or the bot was imported: something with no stamp can't be shown to come from after it. */
  fenced: boolean
}

export const SESSION_GENERATION_KEY = 'session_generation'
export const WORKER_SESSION_KEY = 'worker_session:'
export const WAITING_FILES_KEY = 'waiting-files:'

function read(db: Db, botId: string, key: string): Record<string, unknown> | undefined {
  const row = db.statement('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?').get(botId, key) as { value?: unknown } | undefined
  if (!row) return undefined
  try {
    const value = JSON.parse(String(row.value)) as Record<string, unknown> | null
    return value && typeof value === 'object' && value.v === 1 ? value : {}
  } catch {
    return {}
  }
}

function write(db: Db, botId: string, key: string, value: Record<string, unknown>): void {
  db.statement('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value')
    .run(botId, key, JSON.stringify({ v: 1, ...value }))
}

/** The stamp in a stored JSON value; undefined when it holds none that can be read. */
export function readSessionStamp(value: unknown): BotSessionStamp | undefined {
  const stamp = value as Partial<BotSessionStamp> | null | undefined
  return stamp && typeof stamp === 'object' && typeof stamp.id === 'string' && stamp.id && typeof stamp.history === 'string' && stamp.history
    ? { id: stamp.id, history: stamp.history } : undefined
}

/** Undefined: none was made yet. One that can't be read matches no stamp and vouches for nothing. */
function generation(db: Db, botId: string): Generation | undefined {
  const value = read(db, botId, SESSION_GENERATION_KEY)
  if (!value) return undefined
  const stamp = readSessionStamp(value)
  return stamp ? { ...stamp, fenced: value.fenced === true } : { id: '', history: '', fenced: true }
}

/** The stamp of what starts now; a bot without one gets it here. In the caller's transaction. */
export function sessionStampInTx(db: Db, botId: string): BotSessionStamp {
  const now = generation(db, botId)
  if (now?.id) return { id: now.id, history: now.history }
  const stamp = { id: randomUUID(), history: randomUUID() }
  write(db, botId, SESSION_GENERATION_KEY, { ...stamp, ...(now?.fenced ? { fenced: true } : {}) })
  return stamp
}

/**
 * Ends every private conversation of the bot, in the transaction that removes the source (or imports the bot).
 * `history`: the whole history goes, so replies still on their way are not delivered either.
 */
export function endSessionsInTx(db: Db, botId: string, scope: 'source' | 'history'): void {
  const before = generation(db, botId)
  write(db, botId, SESSION_GENERATION_KEY, { id: randomUUID(), history: scope === 'source' && before?.history ? before.history : randomUUID(), fenced: true })
  db.statement('DELETE FROM bot_memory_state WHERE bot_id = ? AND substr(key, 1, ?) = ?').run(botId, WORKER_SESSION_KEY.length, WORKER_SESSION_KEY)
  // File names can themselves contain forgotten words. Remove them now, even if work is parked or Mousse stops
  // before the next dispatch. Keep only the fact that the work promised a file. A history wipe takes that too.
  if (scope === 'history') {
    db.statement('DELETE FROM bot_memory_state WHERE bot_id = ? AND key GLOB ?').run(botId, WAITING_FILES_KEY + '*')
  } else if (db.statement("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_activations'").get()) {
    db.statement(`UPDATE bot_memory_state AS state SET value = CASE WHEN EXISTS
      (SELECT 1 FROM json_each(CASE WHEN json_valid(state.value) THEN state.value ELSE '[]' END) AS entry
       WHERE entry.type = 'object' AND json_extract(entry.value, '$.kind') IN ('file', 'lost'))
      THEN ? ELSE '[]' END WHERE bot_id = ? AND key GLOB ? AND EXISTS
      (SELECT 1 FROM bot_activations WHERE id = substr(state.key, ?) AND bot_id = state.bot_id AND lane = 'run')`)
      .run(JSON.stringify([{ kind: 'lost', name: '', path: '' }]), botId, WAITING_FILES_KEY + '*', WAITING_FILES_KEY.length + 1)
  }
}

/**
 * Whether what `stamp` was given to came before the bot's last deletion (`source`) or the last loss of its whole history
 * (`history`). Work from a build without stamps is refused once anything was deleted since; until then nothing it holds
 * was taken back. That never makes a conversation reusable: see `workerSession`.
 */
export function sessionEnded(db: Db, botId: string, stamp: BotSessionStamp | undefined, scope: 'source' | 'history' = 'source'): boolean {
  const now = generation(db, botId)
  if (!stamp) return now?.fenced === true
  if (!now) return true
  return scope === 'history' ? stamp.history !== now.history : stamp.id !== now.id
}

/** Records that `threadId`'s conversation runs under `stamp`, keeping when it began while it is the same one. */
export function bindWorkerSessionInTx(db: Db, botId: string, stamp: BotSessionStamp, session: BotWorkerSession): void {
  const at = workerSession(db, botId, session.threadId)?.at ?? session.at
  write(db, botId, `${WORKER_SESSION_KEY}${session.threadId}`, { generation: stamp.id, activationId: session.activationId, n: session.n, at })
}

/**
 * The conversation of `threadId`, only when it is proven to run under the bot's generation now. Undefined for one that was
 * never bound, was ended, or can't be read: it is never resumed, and what goes on there starts a new conversation.
 */
export function workerSession(db: Db, botId: string, threadId: string): BotWorkerSession | undefined {
  const now = generation(db, botId)
  const value = now?.id ? read(db, botId, `${WORKER_SESSION_KEY}${threadId}`) : undefined
  if (!value || value.generation !== now!.id || typeof value.activationId !== 'string' || typeof value.n !== 'number' || typeof value.at !== 'number') return undefined
  return { threadId, activationId: value.activationId, n: value.n, at: value.at }
}

/** Whether the bot lost a source, or came here by an import, since its generation was first made. */
export function sessionsFenced(db: Db, botId: string): boolean {
  return generation(db, botId)?.fenced === true
}
