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

export interface OwnerAskLaunch<T = unknown> {
  ask: string
  key: string
  payload: T
  threadId?: string
  runId?: string
  workId?: string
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

  attempt(botId: string, ask: string): string | undefined {
    const key = this.store.get('SELECT request_key FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? ORDER BY attempt DESC LIMIT 1', botId, ask)?.request_key
    return typeof key === 'string' ? key : undefined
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

  workThread(botId: string, ask: string): string | undefined {
    const row = this.store.get(
      'SELECT a.thread_id FROM bot_owner_ask_launches l JOIN bot_activations a ON a.id = l.work_id WHERE l.bot_id = ? AND l.ask_id = ? ORDER BY l.attempt DESC LIMIT 1', botId, ask
    )
    return typeof row?.thread_id === 'string' ? row.thread_id : undefined
  }

  reserve<T>(input: {
    botId: string; ask: string; from: string; caller: string; kind: OwnerAskLaunchKind; destination: string
    payload: T; mayStart: boolean; retryFrom?: string; workEnded: (workId: string) => boolean; limit?: PermissionMode
  }): OwnerAskLaunch<T> {
    return this.store.db.transaction(() => {
      const { botId, ask, from, caller, kind, destination, payload, mayStart, retryFrom, workEnded } = input
      if (!this.item(botId, ask)) throw new Error('That saved ask is unavailable.')
      const previous = this.store.get(
        'SELECT * FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? ORDER BY attempt DESC LIMIT 1', botId, ask
      )
      if (previous) {
        if (previous.state === 'transferred') throw new Error('Check this launch on the computer that started it.')
        if (previous.state === 'refused' && !mayStart) throw new Error('Only the owner’s request can retry this refused launch.')
        if (previous.state === 'refused' && mayStart && (retryFrom === undefined || previous.request_key === retryFrom)) {
          // No worker or effect exists, so correct the refused request with a fresh operation key.
        } else if (retryFrom === undefined || previous.request_key !== retryFrom) {
          if (kind === 'send' && previous.state === 'launched' && previous.thread_id === destination && previous.kind !== 'send')
            throw new Error('This ask already has a thread. Send a note to its active run.')
          if (previous.kind !== kind || previous.destination !== destination)
            throw new Error('This ask already has a launch. Use its original kind and destination.')
          return {
            ask, key: String(previous.request_key), payload: JSON.parse(String(previous.payload_json)) as T,
            ...(previous.state === 'launched' && typeof previous.thread_id === 'string' ? { threadId: previous.thread_id } : {}),
            ...(typeof previous.run_id === 'string' ? { runId: previous.run_id } : {}),
            ...(typeof previous.work_id === 'string' ? { workId: previous.work_id } : {})
          }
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
      const attempt = Number(previous?.attempt ?? 0) + 1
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
