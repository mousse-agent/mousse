import { randomUUID } from 'node:crypto'
import { botItem, saveBotItem } from './memory/items'
import type { BotMemoryStore } from './memory/BotMemoryStore'
import type { BotStore } from './store/BotStore'
import { BOT_JOB_ENDED } from '../../shared/bots/personal/jobs'
import { MAX_BOT_ITEM_TEXT_CHARS } from '../../shared/bots/personal/items'
import { threadLink } from '../../shared/threadLink'
import { isPermissionMode, narrowPermissionMode, type PermissionMode } from '../../shared/permissionMode'

export const OWNER_ASK_REQUEST_PREFIX = 'bot-owner-ask:'

export type OwnerAskLaunchKind = 'thread' | 'remote' | 'work' | 'send'

export interface OwnerAskLaunchResult {
  threadId?: string
  runId?: string
  workId?: string
  uncertain?: true
  /** Refused before an effect, or a known failure of the first message after creation. */
  failure?: 'refused' | 'failed'
}

/**
 * What a reservation does on the ask's one assignment: absent for its first launch (or an explicit replacement attempt),
 * `continue` for more work on the thread it already has (idle or running), `recover` for carrying on the run a restart
 * cut off there (`after`). Each is one row of `bot_owner_ask_launches` with its own key and frozen payload, so a retry
 * replays the original operation; the operation and the run it carries on are kept in that payload (`$op`, `$after`).
 */
export type OwnerAskOperation = 'continue' | 'recover'

export interface OwnerAskLaunch<T = unknown> {
  ask: string
  key: string
  payload: T
  threadId?: string
  runId?: string
  workId?: string
  operation?: OwnerAskOperation
  /** `recover`: the run it carries on. */
  after?: string
}

/**
 * Where a thread the bot sends work to stands, read by the tool from the run engine (never from the bot's arguments):
 * its running run, or else its newest run and how that ended (`cause`: `RunOutcome.interruptedBy`), and whether a Stop
 * of the thread came after that run was admitted (`stoppedSince`). Absent for a thread on another computer.
 */
export interface OwnerAskTarget {
  active?: string
  last?: { runId: string; status: string; cause?: string; stoppedSince: boolean }
}

/** A frozen payload as stored: a continuation's operation and the run it carries on beside the payload. */
function frozenOf<T>(json: unknown): { payload: T; operation?: OwnerAskOperation; after?: string } {
  const value = JSON.parse(String(json)) as Record<string, unknown>
  if (!value || typeof value !== 'object' || (value.$op !== 'continue' && value.$op !== 'recover')) return { payload: value as T }
  const { $op, $after, ...payload } = value
  return { payload: payload as T, operation: $op as OwnerAskOperation, ...(typeof $after === 'string' ? { after: $after } : {}) }
}

/** The operation a stored row of `bot_owner_ask_launches` did, from its frozen payload: undefined for a launch. */
export function ownerAskOperationOf(payloadJson: unknown): OwnerAskOperation | undefined {
  try {
    return frozenOf(payloadJson).operation
  } catch {
    return undefined
  }
}

function launchOf<T>(ask: string, row: Record<string, unknown>): OwnerAskLaunch<T> {
  const frozen = frozenOf<T>(row.payload_json)
  return {
    ask, key: String(row.request_key), payload: frozen.payload,
    ...(row.state === 'launched' && typeof row.thread_id === 'string' ? { threadId: row.thread_id } : {}),
    ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}),
    ...(typeof row.work_id === 'string' ? { workId: row.work_id } : {}),
    ...(frozen.operation ? { operation: frozen.operation } : {}),
    ...(frozen.after ? { after: frozen.after } : {})
  }
}

/** The chat message and its durable item are fixed before a tool can reserve an effect. */
export class OwnerAsks {
  constructor(private readonly store: BotStore) {}

  save(botId: string, messageId: string, activationId: string, texts: readonly string[], memory: BotMemoryStore, limit?: PermissionMode) {
    const source = this.store.get(
      "SELECT seq FROM bot_journal WHERE bot_id = ? AND source_key = ? AND kind = 'owner_msg' AND redacted_at IS NULL",
      botId, `bm:${messageId}`
    )?.seq
    if (typeof source !== 'number') throw new Error("The owner's message is unavailable. No work started.")
    return this.store.db.transaction(() => {
      const previous = this.store.all(
        'SELECT ask_id, item_id FROM bot_owner_asks WHERE bot_id = ? AND message_id = ? ORDER BY ordinal', botId, messageId
      )
      if (previous.length) return previous.map((row) => ({
        ask: String(row.ask_id), item: String(row.item_id), text: botItem(memory, botId, String(row.item_id))?.text
      }))
      if (!texts.length) throw new Error('Give at least one ask.')
      return texts.map((text, ordinal) => {
        const ask = `ask_${randomUUID()}`
        const label = text.trim().replace(/\s+/g, ' ')
        if (!label || label.length > MAX_BOT_ITEM_TEXT_CHARS) throw new Error('Give each ask one short line.')
        const result = saveBotItem(memory, botId, { text: label, source, lane: 'chat', activationId, inConversation: true, ownerAsk: ask })
        if ('error' in result) throw new Error(result.reason)
        this.store.run(
          'INSERT INTO bot_owner_asks(ask_id, bot_id, message_id, ordinal, activation_id, item_id, permission_limit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          ask, botId, messageId, ordinal, activationId, result.item.id, limit ?? null, this.store.now()
        )
        return { ask, item: result.item.id, text: result.item.text }
      })
    })
  }

  item(botId: string, ask: string): string | undefined {
    const id = this.store.get('SELECT item_id FROM bot_owner_asks WHERE bot_id = ? AND ask_id = ?', botId, ask)?.item_id
    return typeof id === 'string' ? id : undefined
  }

  /** The ask's current attempt: its launch (or replacement), whatever continuations followed it. `retryFrom` names it. */
  attempt(botId: string, ask: string): string | undefined {
    const key = this.launchRow(botId, ask)?.request_key
    return typeof key === 'string' ? key : undefined
  }

  /** The row of the ask's newest launch or replacement attempt: its newest row that is no continuation. */
  private launchRow(botId: string, ask: string): Record<string, unknown> | undefined {
    return this.store.get(
      `SELECT * FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? AND json_extract(payload_json, '$."$op"') IS NULL
       ORDER BY attempt DESC LIMIT 1`, botId, ask)
  }

  askForItem(botId: string, item: string): string | undefined {
    const id = this.store.get('SELECT ask_id FROM bot_owner_asks WHERE bot_id = ? AND item_id = ?', botId, item)?.ask_id
    return typeof id === 'string' ? id : undefined
  }

  forActivation(botId: string, activationId: string): string[] {
    return this.store.all('SELECT ask_id FROM bot_owner_asks WHERE bot_id = ? AND activation_id = ?', botId, activationId)
      .map((row) => String(row.ask_id))
  }

  isCurrentThread(botId: string, ask: string, threadId: string): boolean {
    const row = this.store.get('SELECT thread_id FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? ORDER BY attempt DESC LIMIT 1', botId, ask)
    return row?.thread_id === threadId
  }

  remoteRunMatches(botId: string, ask: string, threadId: string, runId: string): boolean {
    const row = this.store.get('SELECT thread_id, run_id FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? ORDER BY attempt DESC LIMIT 1', botId, ask)
    return row?.thread_id === threadId && row.run_id === runId
  }

  forThread(botId: string, threadId: string): string | undefined {
    const id = this.store.get(
      'SELECT ask_id FROM bot_owner_ask_launches WHERE bot_id = ? AND thread_id = ? ORDER BY rowid DESC LIMIT 1', botId, threadId
    )?.ask_id
    return typeof id === 'string' ? id : undefined
  }

  forWork(botId: string, workId: string): string | undefined {
    const row = this.store.get(
      'SELECT ask_id FROM bot_owner_ask_launches WHERE bot_id = ? AND work_id = ?', botId, workId
    )
    return typeof row?.ask_id === 'string' ? row.ask_id : undefined
  }

  launchActivation(botId: string, key: string): string | undefined {
    const row = this.store.get('SELECT activation_id FROM bot_owner_ask_launches WHERE bot_id = ? AND request_key = ?', botId, key)
    return typeof row?.activation_id === 'string' ? row.activation_id : undefined
  }

  /**
   * The thread the ask works in now: that of its current attempt (its newest launch the destination did not refuse;
   * continuations stay in its thread). Undefined while that attempt has no thread yet, once it moved to another
   * computer, or for work.
   */
  currentThread(botId: string, ask: string): string | undefined {
    const row = this.store.get(
      `SELECT thread_id, state FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? AND state <> 'refused' AND json_extract(payload_json, '$."$op"') IS NULL
       ORDER BY attempt DESC LIMIT 1`, botId, ask
    )
    return row?.state !== 'transferred' && typeof row?.thread_id === 'string' ? row.thread_id : undefined
  }

  /** The ask whose send to `threadId` is reserved or unconfirmed: the run that thread starts now is that ask's work. */
  pendingSendOn(botId: string, threadId: string): string | undefined {
    const row = this.store.get(
      "SELECT ask_id FROM bot_owner_ask_launches WHERE bot_id = ? AND kind = 'send' AND destination = ? AND state IN ('reserved', 'uncertain') ORDER BY rowid DESC LIMIT 1", botId, threadId
    )
    return typeof row?.ask_id === 'string' ? row.ask_id : undefined
  }

  workThread(botId: string, ask: string): string | undefined {
    const row = this.store.get(
      'SELECT a.thread_id FROM bot_owner_ask_launches l JOIN bot_activations a ON a.id = l.work_id WHERE l.bot_id = ? AND l.ask_id = ? ORDER BY l.attempt DESC LIMIT 1', botId, ask
    )
    return typeof row?.thread_id === 'string' ? row.thread_id : undefined
  }

  reserve<T>(input: {
    botId: string; ask: string; from: string; caller: string; kind: OwnerAskLaunchKind; destination: string
    payload: T; mayStart: boolean; retryFrom?: string; workEnded: (workId: string) => boolean; limit?: PermissionMode
    /** More work on the ask's own thread (`continue`), or carrying on the run a restart cut off there (`recover`, `after`). */
    operation?: OwnerAskOperation; after?: string
  }): OwnerAskLaunch<T> {
    return this.store.db.transaction(() => {
      const { botId, ask, from, caller, kind, destination, payload, mayStart, retryFrom, workEnded } = input
      if (!this.item(botId, ask)) throw new Error('That saved ask is unavailable.')
      const latest = this.store.get(
        'SELECT * FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? ORDER BY attempt DESC LIMIT 1', botId, ask
      )
      if (input.operation) return this.reserveContinuation(input, latest)
      // A launch or its replacement is decided against the ask's launch, never a continuation of it: the same launch asked
      // again replays it, and a replacement waits until no continuation's send is unconfirmed.
      const previous = latest && frozenOf(latest.payload_json).operation ? this.launchRow(botId, ask) : latest
      if (latest && previous !== latest && (latest.state === 'reserved' || latest.state === 'uncertain') && retryFrom !== undefined)
        throw new Error(`The last send of this ask (${String(latest.request_key)}) is not confirmed yet. Read the thread with thread_read to see whether it arrived before starting another attempt.`)
      if (previous) {
        if (previous.state === 'transferred') throw new Error('Check this launch on the computer that started it.')
        if (previous.state === 'refused' && !mayStart) throw new Error('Only the owner’s request can retry this refused launch.')
        if (previous.state === 'refused' && mayStart && (retryFrom === undefined || previous.request_key === retryFrom)) {
          // No worker or effect exists, so correct the refused request with a fresh operation key.
        } else if (retryFrom === undefined || previous.request_key !== retryFrom) {
          const current = this.currentThread(botId, ask)
          if (previous.kind !== kind || previous.destination !== destination)
            throw new Error(current
              ? `This ask already works in thread ${current}. Send more work there with thread_send and this ask; it keeps its job.`
              : 'This ask already has a launch. Use its original kind and destination.')
          return launchOf<T>(ask, previous)
        } else {
          const latestJob = this.store.jobsOfOwnerAsk(botId, ask)[0]
          const ended = typeof previous.work_id === 'string'
            ? previous.work_ended === 1 || workEnded(previous.work_id)
            : latestJob?.threadId === previous.thread_id && Boolean(latestJob && latestJob.state !== 'gone' && BOT_JOB_ENDED.has(latestJob.state))
          if (!mayStart || (previous.state !== 'failed' && !(ended && previous.state === 'launched')))
            throw new Error('Mousse must know the previous attempt has ended before starting another.')
        }
      } else if (!mayStart || retryFrom !== undefined) {
        throw new Error('Only the owner’s request can start this saved ask.')
      }
      if (kind === 'send' && this.store.get(
        "SELECT 1 FROM bot_owner_ask_launches WHERE bot_id = ? AND kind = 'send' AND destination = ? AND state IN ('reserved', 'uncertain')",
        botId, destination
      )) throw new Error('Another ask has a pending send to this thread.')
      const attempt = Number(latest?.attempt ?? 0) + 1
      const key = `${OWNER_ASK_REQUEST_PREFIX}${ask}:${attempt}`
      const now = this.store.now()
      const askLimit = this.store.get('SELECT permission_limit FROM bot_owner_asks WHERE bot_id = ? AND ask_id = ?', botId, ask)?.permission_limit
      const ceiling = askLimit == null ? input.limit : narrowPermissionMode(input.limit ?? 'full', isPermissionMode(askLimit) ? askLimit : 'ask')
      this.store.run(
        `INSERT INTO bot_owner_ask_launches(ask_id, attempt, bot_id, activation_id, caller_thread_id, kind, request_key, destination, payload_json, device_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`, ask, attempt, botId, from, caller, kind, key, destination, JSON.stringify(payload), ceiling ?? null, now, now
      )
      return { ask, key, payload }
    })
  }

  /**
   * One continuation of the ask on the thread it already works in: a new row on the same assignment, with its own key and
   * frozen payload. The same turn asking again replays its row (the same request), and a send not settled yet holds the
   * ask until it is: an unknown effect is never sent a second time under another key. A continuation never starts the
   * ask (the caller checked it is assigned to the turn) and never replaces its attempt.
   */
  private reserveContinuation<T>(input: {
    botId: string; ask: string; from: string; caller: string; kind: OwnerAskLaunchKind; destination: string
    payload: T; limit?: PermissionMode; operation?: OwnerAskOperation; after?: string
  }, previous: Record<string, unknown> | undefined): OwnerAskLaunch<T> {
    const { botId, ask, from, caller, destination, payload } = input
    if (!previous) throw new Error('This ask has no work to continue yet. Start it with its saved ask first.')
    if (previous.state === 'transferred') throw new Error('Check this ask on the computer that started it.')
    if (input.kind !== 'send' || this.currentThread(botId, ask) !== destination)
      throw new Error('A continuation goes to the thread the ask already works in.')
    if (previous.activation_id === from && previous.kind === 'send' && previous.destination === destination && previous.state !== 'refused')
      return launchOf<T>(ask, previous)
    if (previous.state === 'reserved' || previous.state === 'uncertain')
      throw new Error(`The last send of this ask (${String(previous.request_key)}) is not confirmed yet. Read the thread with thread_read to see whether it arrived; the turn that sent it may retry it.`)
    const attempt = Number(previous.attempt) + 1
    const key = `${OWNER_ASK_REQUEST_PREFIX}${ask}:${attempt}`
    const now = this.store.now()
    const askLimit = this.store.get('SELECT permission_limit FROM bot_owner_asks WHERE bot_id = ? AND ask_id = ?', botId, ask)?.permission_limit
    const ceiling = askLimit == null ? input.limit : narrowPermissionMode(input.limit ?? 'full', isPermissionMode(askLimit) ? askLimit : 'ask')
    const stored = { ...(payload as Record<string, unknown>), $op: input.operation, ...(input.after ? { $after: input.after } : {}) }
    this.store.run(
      `INSERT INTO bot_owner_ask_launches(ask_id, attempt, bot_id, activation_id, caller_thread_id, kind, request_key, destination, payload_json, device_json, state, thread_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'send', ?, ?, ?, ?, 'reserved', ?, ?, ?)`, ask, attempt, botId, from, caller, key, destination, JSON.stringify(stored), ceiling ?? null, destination, now, now
    )
    return { ask, key, payload, ...(input.operation ? { operation: input.operation } : {}), ...(input.after ? { after: input.after } : {}) }
  }

  byKey(botId: string, key: string): string | undefined {
    const row = this.store.get('SELECT ask_id FROM bot_owner_ask_launches WHERE bot_id = ? AND request_key = ?', botId, key)
    return typeof row?.ask_id === 'string' ? row.ask_id : undefined
  }

  currentLaunch(key: string): { botId: string; ask: string; activationId: string } | undefined {
    const row = this.store.get(
      `SELECT bot_id, ask_id, activation_id FROM bot_owner_ask_launches AS launch WHERE request_key = ?
       AND state NOT IN ('refused', 'transferred') AND attempt = (
         SELECT MAX(attempt) FROM bot_owner_ask_launches WHERE ask_id = launch.ask_id
       )`, key
    )
    if (row) return { botId: String(row.bot_id), ask: String(row.ask_id), activationId: String(row.activation_id) }
  }

  limit(botId: string, key: string): PermissionMode | undefined {
    const value = this.store.get('SELECT device_json FROM bot_owner_ask_launches WHERE bot_id = ? AND request_key = ?', botId, key)?.device_json
    return value == null ? undefined : isPermissionMode(value) ? value : 'ask'
  }

  settle(botId: string, key: string, result: OwnerAskLaunchResult) {
    return this.store.run(
      `UPDATE bot_owner_ask_launches SET state = ?, thread_id = COALESCE(?, thread_id), run_id = COALESCE(?, run_id), work_id = COALESCE(?, work_id), updated_at = ?
       WHERE bot_id = ? AND request_key = ? AND state IN ('reserved', 'uncertain')`,
      result.failure ?? (result.uncertain ? 'uncertain' : 'launched'), result.threadId ?? null, result.runId ?? null, result.workId ?? null, this.store.now(), botId, key
    ) !== 0
  }

  linkItem(memory: BotMemoryStore, botId: string, ask: string, threadId?: string) {
    const id = this.item(botId, ask)
    const item = id && botItem(memory, botId, id)
    if (!item || item.closedAt) return
    const link = threadId ? threadLink(threadId) : undefined
    const links = link && !item.links.includes(link) ? [link] : []
    if (item.state !== 'todo' && !links.length) return
    saveBotItem(memory, botId, { id: item.id, ...(item.state === 'todo' ? { state: 'building' } : {}), links, lane: 'run' })
  }
}
