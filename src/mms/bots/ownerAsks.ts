import { createHash, randomUUID } from 'node:crypto'
import { attachmentLink, botItem, botItems, saveBotItem } from './memory/items'
import { completionHold } from './memory/itemEvidence'
import type { ReviewRead } from './memory/itemReviews'
import type { BotMemoryStore } from './memory/BotMemoryStore'
import type { BotStore } from './store/BotStore'
import { BOT_JOB_ENDED } from '../../shared/bots/personal/jobs'
import type { BotWaitingFile } from '../../shared/bots/personal/authority'
import { MAX_BOT_ITEM_TEXT_CHARS, type BotItem } from '../../shared/bots/personal/items'
import { threadLink } from '../../shared/threadLink'

export const OWNER_ASK_REQUEST_PREFIX = 'bot-owner-ask:'
/** The ids of the asks Mousse saves by itself from a turn's work (`OwnerAsks.autoSave`). */
const AUTO_ASK_PREFIX = 'ask_auto_'

/** The launch key a run's request key names: a message whose join was refused is sent under `<key>:send`. */
export function ownerAskLaunchKey(requestKey: string | null | undefined): string | undefined {
  return requestKey?.startsWith(OWNER_ASK_REQUEST_PREFIX) ? requestKey.replace(/:send$/, '') : undefined
}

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

/** Why the report of work on an ask is not its answer now (`OwnerAsks.reportHold`). */
export type OwnerAskReportHold = { replaced: true; running: boolean } | { reason: string; matching?: true; words?: true }

/**
 * What an unattended event (a wake, a job's notice, a handed-on message) was issued for, fixed when it was issued and
 * never read again from the ask's state then: its ask, the attempt current at that time (absent when the ask had no
 * launch yet: then only its first one), the run its thread last ran then, and whether it was issued to carry that run on
 * after a restart cut it off (`recover`). `handoff`: the key of the handoff that assigned the ask to this bot. `thread`: the
 * thread a thread event (a wake on it) was registered for, which this ask's attempt held then.
 */
export interface OwnerAskBinding {
  ask: string
  attempt?: string
  run?: string
  recover?: true
  handoff?: string
  thread?: string
}

/** Bindings stored on a wake in `bot_reminders.owner_asks_json`. */
export function ownerAskBindingsOf(value: unknown): OwnerAskBinding[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): OwnerAskBinding[] => {
    if (!entry || typeof entry !== 'object' || typeof (entry as { ask?: unknown }).ask !== 'string') return []
    const { ask, attempt, run, recover, handoff, thread } = entry as Record<string, unknown>
    return [{
      ask: ask as string,
      ...(typeof attempt === 'string' ? { attempt } : {}),
      ...(typeof run === 'string' ? { run } : {}),
      ...(recover === true ? { recover: true as const } : {}),
      ...(typeof handoff === 'string' ? { handoff } : {}),
      ...(typeof thread === 'string' ? { thread } : {})
    }]
  })
}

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
  /** A restart the owner tapped: the run it starts the thread again after, which no other run may have followed. */
  fence?: string
  /** Reserved by this call and never sent: a refusal before sending may free it. A replayed row never is. */
  fresh?: true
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
function frozenOf<T>(json: unknown): { payload: T; operation?: OwnerAskOperation; after?: string; fence?: string; handoff?: true } {
  const value = JSON.parse(String(json)) as Record<string, unknown>
  if (!value || typeof value !== 'object' || (value.$op !== 'continue' && value.$op !== 'recover')) return { payload: value as T, ...(value && typeof value === 'object' && value.$op === 'handoff' ? { handoff: true as const } : {}) }
  const { $op, $after, $fence, ...payload } = value
  return { payload: payload as T, operation: $op as OwnerAskOperation, ...(typeof $after === 'string' ? { after: $after } : {}), ...(typeof $fence === 'string' ? { fence: $fence } : {}) }
}

/** The operation a stored row of `bot_owner_ask_launches` did, from its frozen payload: undefined for a launch. */
export function ownerAskOperationOf(payloadJson: unknown): OwnerAskOperation | 'handoff' | undefined {
  try {
    const frozen = frozenOf(payloadJson)
    return frozen.operation ?? (frozen.handoff ? 'handoff' : undefined)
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
    ...(frozen.after ? { after: frozen.after } : {}),
    ...(frozen.fence ? { fence: frozen.fence } : {})
  }
}

/**
 * The chat rows an owner's ask is saved from: the owner's own message, or the row of a message from one of their own
 * bots (`BotOwnerBotMark`, `bm_botmsg_…`), which Mousse handles as theirs. Only the engine names the message, and only
 * the one that started a turn that reads as the owner's (`BotEngine.answeredOwnerMessageOf`).
 */
const OWNER_SOURCE = "(kind = 'owner_msg' OR (kind = 'notice' AND source_key LIKE 'bm:bm!_botmsg!_%' ESCAPE '!'))"

/** The chat message and its durable item are fixed before a tool can reserve an effect. */
export class OwnerAsks {
  constructor(private readonly store: BotStore) {}

  /**
   * A repeated line keeps its ID. Add new lines only when every earlier explicit ask for this message is accounted
   * for. Otherwise a reworded retry could silently start work under the wrong ID. A tap authorizes just its one ask.
   */
  save(botId: string, messageId: string, activationId: string, texts: readonly string[], memory: BotMemoryStore,
    options: { tap?: true; read?: readonly string[] } = {}) {
    const source = this.store.get(
      `SELECT seq FROM bot_journal WHERE bot_id = ? AND source_key = ? AND ${OWNER_SOURCE} AND redacted_at IS NULL`,
      botId, `bm:${messageId}`
    )?.seq
    if (typeof source !== 'number') throw new Error("The owner's message is unavailable. No work started.")
    return this.store.db.transaction(() => {
      const known = this.store.all(
        `SELECT ask_id, item_id, message_id FROM bot_owner_asks WHERE bot_id = ? AND (message_id = ?
         OR message_id IN (SELECT value FROM json_each(?))) ORDER BY rowid`, botId, messageId, JSON.stringify(options.read ?? [])
      ).map((row) => {
        const ask = String(row.ask_id)
        const item = botItem(memory, botId, String(row.item_id))
        return { ask, item: String(row.item_id), text: item?.text, closed: row.message_id !== messageId && !!item?.closedAt, own: row.message_id === messageId && !ask.startsWith(AUTO_ASK_PREFIX) }
      })
      const previous = known.filter((entry) => entry.own)
      const saved = ({ ask, item, text }: { ask: string; item: string; text?: string }) => ({ ask, item, text })
      if ((options.tap || !texts.length) && previous.length) return previous.map(saved)
      if (!texts.length) throw new Error('Give at least one ask.')
      const hide = memory.hiding(botId)
      const labels = texts.map((text) => {
        const label = text.trim().replace(/\s+/g, ' ')
        if (!label || label.length > MAX_BOT_ITEM_TEXT_CHARS) throw new Error(`Give each ask one non-empty line of at most ${MAX_BOT_ITEM_TEXT_CHARS} characters (got ${label.length}).`)
        return label
      })
      // Each saved ask is taken by one line, the message's own first: two lines with the same words are two asks.
      const left = [...previous, ...known.filter((entry) => !entry.own).sort((a, b) => Number(a.closed) - Number(b.closed))]
      const found = labels.map((label) => {
        const masked = hide(label)
        const at = left.findIndex((entry) => entry.text === masked)
        return at < 0 ? undefined : left.splice(at, 1)[0]
      })
      // Equal labels may identify separate requests. A partial replay cannot select one by position.
      const ambiguous = found.find((entry) => entry && left.some((other) => other.text === entry.text))
      if (ambiguous) {
        const ids = known.filter((entry) => entry.text === ambiguous.text).map((entry) => entry.ask)
        throw new Error(`Nothing was saved. Several requests have the same words (${ids.join(', ')}). Use the intended ask ID or repeat all matching lines.`)
      }
      if (left.some((entry) => entry.own) && found.includes(undefined))
        throw new Error(`Nothing was saved. This message already has these saved asks: ${previous.map((entry) => `${entry.ask} "${entry.text ?? 'removed'}"`).join(', ')}. For one of them in other words, use its ask. To add another ask, save again with those lines exactly as they are here and the new one.`)
      const closed = found.find((entry) => entry?.closed)
      if (closed) throw new Error(`Nothing was saved. "${closed.text}" is saved ask ${closed.ask} of an earlier message here, and it is closed. Leave it out, or if your owner asks for it again, say what is new in its line.`)
      let next = this.nextOrdinal(botId, messageId)
      return labels.map((label, index) => {
        const same = found[index]
        if (same) return saved(same)
        return this.insertAsk(botId, messageId, next++, activationId, `ask_${randomUUID()}`, label, source, memory)
      })
    })
  }

  /**
   * The owner's ask Mousse saves by itself when a turn their message started sends work with no ask (`label`: one line
   * of that work). Its id comes from the message and the work (`request`), so the same work asked for again, by a retry
   * or after a restart, finds the same ask, whose launch then replays instead of starting a second time.
   */
  autoSave(botId: string, messageId: string, activationId: string, request: string, label: string, memory: BotMemoryStore): string {
    const source = this.store.get(
      `SELECT seq FROM bot_journal WHERE bot_id = ? AND source_key = ? AND ${OWNER_SOURCE} AND redacted_at IS NULL`,
      botId, `bm:${messageId}`
    )?.seq
    if (typeof source !== 'number') throw new Error("The owner's message is unavailable. No work started.")
    const ask = `${AUTO_ASK_PREFIX}${createHash('sha256').update(JSON.stringify([botId, messageId, request])).digest('hex').slice(0, 32)}`
    return this.store.db.transaction(() => {
      if (this.store.get('SELECT 1 FROM bot_owner_asks WHERE ask_id = ?', ask)) return ask
      const line = label.trim().replace(/\s+/g, ' ')
      const text = !line ? 'Work you asked for' : line.length > MAX_BOT_ITEM_TEXT_CHARS ? `${line.slice(0, MAX_BOT_ITEM_TEXT_CHARS - 1).trimEnd()}…` : line
      this.insertAsk(botId, messageId, this.nextOrdinal(botId, messageId), activationId, ask, text, source, memory)
      return ask
    })
  }

  private nextOrdinal(botId: string, messageId: string): number {
    const max = this.store.get('SELECT MAX(ordinal) AS n FROM bot_owner_asks WHERE bot_id = ? AND message_id = ?', botId, messageId)?.n
    return typeof max === 'number' ? max + 1 : 0
  }

  private insertAsk(botId: string, messageId: string, ordinal: number, activationId: string, ask: string, label: string, source: number, memory: BotMemoryStore) {
    const result = saveBotItem(memory, botId, { text: label, source, lane: 'chat', activationId, inConversation: true, ownerAsk: ask })
    if ('error' in result) throw new Error(result.reason)
    this.store.run(
      'INSERT INTO bot_owner_asks(ask_id, bot_id, message_id, ordinal, activation_id, item_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ask, botId, messageId, ordinal, activationId, result.item.id, this.store.now()
    )
    return { ask, item: result.item.id, text: result.item.text }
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

  /**
   * The row of the ask's newest launch or replacement attempt: its newest row that is no continuation or handoff,
   * whichever bot made it (an ask handed to another bot keeps one ledger: `handoff`).
   */
  private launchRow(_botId: string, ask: string): Record<string, unknown> | undefined {
    return this.store.get(
      `SELECT * FROM bot_owner_ask_launches WHERE ask_id = ? AND json_extract(payload_json, '$."$op"') IS NULL
       ORDER BY attempt DESC LIMIT 1`, ask)
  }

  /** The bot whose owner saved the ask: it keeps the ask's item. */
  homeOf(ask: string): string | undefined {
    const id = this.store.get('SELECT bot_id FROM bot_owner_asks WHERE ask_id = ?', ask)?.bot_id
    return typeof id === 'string' ? id : undefined
  }

  /** The ask's current handoff to another bot (`handoff`): its row, while it is the ask's assignment. */
  private handoffRow(ask: string): Record<string, unknown> | undefined {
    const row = this.store.get(
      `SELECT * FROM bot_owner_ask_launches WHERE ask_id = ? AND json_extract(payload_json, '$."$op"') = 'handoff' AND state = 'launched'
       ORDER BY attempt DESC LIMIT 1`, ask)
    return row
  }

  /**
   * The continuation turn `from` already made for the ask in thread `destination`, while it is the ask's newest row and
   * was not refused: asking again replays it, before anything is checked anew (it makes no new effect).
   */
  ownContinuation<T>(ask: string, from: string, destination: string): OwnerAskLaunch<T> | undefined {
    const latest = this.store.get('SELECT * FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask)
    if (!latest || latest.activation_id !== from || latest.kind !== 'send' || latest.destination !== destination || latest.state === 'refused') return undefined
    return frozenOf(latest.payload_json).operation ? launchOf<T>(ask, latest) : undefined
  }

  /** The words of the ask the owner's tap handed on under handoff key `key`, as the choice showed them. */
  handoffText(key: string): string | undefined {
    const row = this.store.get(`SELECT payload_json FROM bot_owner_ask_launches WHERE request_key = ? AND json_extract(payload_json, '$."$op"') = 'handoff'`, key)
    const text = row ? (JSON.parse(String(row.payload_json)) as { text?: unknown }).text : undefined
    return typeof text === 'string' ? text : undefined
  }

  /** The bot the ask is assigned to: the bot its owner's tap handed it to (`handoff`), else the bot that saved it. */
  assignee(ask: string): string | undefined {
    const handed = this.handoffRow(ask)
    if (handed) return String((JSON.parse(String(handed.payload_json)) as { to: string }).to)
    return this.homeOf(ask)
  }

  /**
   * The ask that bot `to`'s turn started by bot `from`'s message `messageId` was handed (`handoff`), while that handoff
   * is still the ask's assignment: its ask and the handoff's key. Undefined for an ordinary message, which grants nothing.
   */
  /** Whether bot `botId` handed saved ask `ask` on with its message `messageId` (`handoff`). */
  handedWith(botId: string, ask: string, messageId: string): boolean {
    return Boolean(this.store.get(
      `SELECT 1 FROM bot_owner_ask_launches WHERE bot_id = ? AND ask_id = ? AND json_extract(payload_json, '$."$op"') = 'handoff'
       AND json_extract(payload_json, '$.message') = ?`, botId, ask, messageId))
  }

  handedBy(to: string, from: string, messageId: string): { ask: string; key: string } | undefined {
    const row = this.store.get(
      `SELECT ask_id, request_key FROM bot_owner_ask_launches WHERE bot_id = ? AND json_extract(payload_json, '$."$op"') = 'handoff'
       AND json_extract(payload_json, '$.to') = ? AND json_extract(payload_json, '$.message') = ? AND state = 'launched'`, from, to, messageId)
    if (typeof row?.ask_id !== 'string') return undefined
    return this.handoffRow(row.ask_id)?.request_key === row.request_key ? { ask: row.ask_id, key: String(row.request_key) } : undefined
  }

  /**
   * Hands saved ask `ask` of bot `botId` to bot `to`, for the owner's tap that approved exactly that (the caller checked
   * it), in the transaction that delivers bot `to` the message `messageId`: one row of the ask's ledger, so the ask, its
   * item and its ledger stay where they are and only the assignment moves. Refused while the ask is someone else's, has
   * a launch that was not refused, or was handed on already: a handoff never races its sender's own launch.
   */
  handoff(input: { botId: string; ask: string; from: string; caller: string; to: string; messageId: string; text: string }): string {
    return this.store.db.transaction(() => {
      const { botId, ask, from, caller, to, messageId, text } = input
      if (this.homeOf(ask) !== botId || this.assignee(ask) !== botId) throw new Error('That saved ask is not yours to hand on.')
      const launched = this.store.get(
        `SELECT request_key, thread_id FROM bot_owner_ask_launches WHERE ask_id = ? AND state <> 'refused' ORDER BY attempt DESC LIMIT 1`, ask)
      if (launched) throw new Error(`That ask already has work${typeof launched.thread_id === 'string' ? ` in thread ${launched.thread_id}` : ''}, so it stays with you. Carry it on yourself.`)
      const latest = this.store.get('SELECT MAX(attempt) AS n FROM bot_owner_ask_launches WHERE ask_id = ?', ask)?.n
      const attempt = Number(latest ?? 0) + 1
      const key = `${OWNER_ASK_REQUEST_PREFIX}${ask}:${attempt}`
      const now = this.store.now()
      this.store.run(
        `INSERT INTO bot_owner_ask_launches(ask_id, attempt, bot_id, activation_id, caller_thread_id, kind, request_key, destination, payload_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'send', ?, ?, ?, 'launched', ?, ?)`, ask, attempt, botId, from, caller, key, `bot:${to}`,
        JSON.stringify({ $op: 'handoff', to, message: messageId, text }), now, now
      )
      return key
    })
  }

  /** The ask's current attempt row: its newest launch the destination did not refuse, whichever bot made it. */
  private currentAttemptRow(ask: string): Record<string, unknown> | undefined {
    return this.store.get(
      `SELECT * FROM bot_owner_ask_launches WHERE ask_id = ? AND state <> 'refused' AND json_extract(payload_json, '$."$op"') IS NULL
       ORDER BY attempt DESC LIMIT 1`, ask)
  }

  /** The key of the ask's current attempt (`currentAttemptRow`): undefined while it has none. */
  currentAttempt(ask: string): string | undefined {
    const key = this.currentAttemptRow(ask)?.request_key
    return typeof key === 'string' ? key : undefined
  }

  /**
   * The attempt of ask `ask` that worked in thread `threadId` at `at`: used to bind a message from that thread.
   * Undefined when the ask then had no attempt there.
   */
  attemptOnThreadAt(ask: string, threadId: string, at: string): string | undefined {
    const row = this.store.get(
      `SELECT request_key, thread_id FROM bot_owner_ask_launches WHERE ask_id = ? AND state <> 'refused' AND json_extract(payload_json, '$."$op"') IS NULL AND created_at <= ?
       ORDER BY attempt DESC LIMIT 1`, ask, at)
    return row?.thread_id === threadId && typeof row.request_key === 'string' ? row.request_key : undefined
  }

  /**
   * Whether an event bound to `binding` may still act on its ask for turn `from`: the attempt it was issued for is the
   * ask's current one, or the turn launched the current one itself. A binding issued before the ask had any launch
   * (`attempt` absent) holds only for its first one: a replacement started later is new work it was never given.
   */
  bindingHolds(binding: OwnerAskBinding, from: string): boolean {
    const current = this.currentAttemptRow(binding.ask)
    if (!current) return binding.attempt === undefined
    if (binding.attempt === current.request_key || current.activation_id === from) return true
    if (binding.attempt !== undefined) return false
    return !this.store.get(
      `SELECT 1 FROM bot_owner_ask_launches WHERE ask_id = ? AND state <> 'refused' AND json_extract(payload_json, '$."$op"') IS NULL AND attempt < ?`,
      binding.ask, Number(current.attempt))
  }

  /** Whether more work of the ask was sent after its run `runId`, into another run. */
  followed(ask: string, runId: string): boolean {
    return Boolean(this.store.get(
      `SELECT 1 FROM bot_owner_ask_launches later JOIN bot_owner_ask_launches own ON own.ask_id = later.ask_id AND own.run_id = ?
       WHERE later.ask_id = ? AND later.attempt > own.attempt AND later.state <> 'refused' AND later.run_id IS NOT own.run_id`, runId, ask))
  }

  askForItem(botId: string, item: string): string | undefined {
    const id = this.store.get('SELECT ask_id FROM bot_owner_asks WHERE bot_id = ? AND item_id = ?', botId, item)?.ask_id
    return typeof id === 'string' ? id : undefined
  }

  messageFor(botId: string, ask: string): string | undefined {
    const id = this.store.get('SELECT message_id FROM bot_owner_asks WHERE bot_id = ? AND ask_id = ?', botId, ask)?.message_id
    return typeof id === 'string' ? id : undefined
  }

  /** The asks saved from the owner's message (or tapped answer) `messageId`. */
  forMessage(botId: string, messageId: string): string[] {
    return this.store.all('SELECT ask_id FROM bot_owner_asks WHERE bot_id = ? AND message_id = ?', botId, messageId)
      .map((row) => String(row.ask_id))
  }

  forActivation(botId: string, activationId: string): string[] {
    return this.store.all('SELECT ask_id FROM bot_owner_asks WHERE bot_id = ? AND activation_id = ?', botId, activationId)
      .map((row) => String(row.ask_id))
  }

  isCurrentThread(_botId: string, ask: string, threadId: string): boolean {
    const row = this.store.get('SELECT thread_id FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask)
    return row?.thread_id === threadId
  }

  remoteRunMatches(_botId: string, ask: string, threadId: string, runId: string): boolean {
    const row = this.store.get('SELECT thread_id, run_id FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask)
    return row?.thread_id === threadId && row.run_id === runId
  }

  /** The run the newest attempt of the ask works in on `threadId`, when that is where it works. */
  runOn(ask: string, threadId: string): string | undefined {
    const row = this.store.get('SELECT thread_id, run_id FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask)
    return row?.thread_id === threadId && typeof row.run_id === 'string' ? row.run_id : undefined
  }

  forThread(botId: string, threadId: string): string | undefined {
    const id = this.store.get(
      'SELECT ask_id FROM bot_owner_ask_launches WHERE bot_id = ? AND thread_id = ? ORDER BY rowid DESC LIMIT 1', botId, threadId
    )?.ask_id
    return typeof id === 'string' ? id : undefined
  }

  /**
   * Every bot's launches on `threadId` that were not refused, oldest first: what says whose work each run there is.
   * `attempt`: the key of the launch it is part of, its own or, for a continuation, that of the attempt it carries on.
   */
  launchesOn(threadId: string): Array<{ ask: string; key: string; attempt: string; runId?: string }> {
    return this.store.all(
      `SELECT ask_id, request_key, run_id, (
         SELECT base.request_key FROM bot_owner_ask_launches AS base WHERE base.ask_id = launch.ask_id AND base.attempt <= launch.attempt
           AND base.state <> 'refused' AND json_extract(base.payload_json, '$."$op"') IS NULL ORDER BY base.attempt DESC LIMIT 1
       ) AS base_key FROM bot_owner_ask_launches AS launch
       WHERE (thread_id = ? OR (kind = 'send' AND destination = ?)) AND state <> 'refused' ORDER BY rowid`, threadId, threadId
    ).map((row) => ({ ask: String(row.ask_id), key: String(row.request_key), attempt: String(row.base_key ?? row.request_key), ...(typeof row.run_id === 'string' ? { runId: row.run_id } : {}) }))
  }

  /** The saved asks bot `botId` works on that now work in `threadId`, the first to come there first. */
  asksOn(botId: string, threadId: string): string[] {
    return [...new Set(this.launchesOn(threadId).map((launch) => launch.ask))]
      .filter((ask) => this.assignee(ask) === botId && this.isCurrentThread(botId, ask, threadId))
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
  currentThread(_botId: string, ask: string): string | undefined {
    const row = this.currentAttemptRow(ask)
    return row?.state !== 'transferred' && typeof row?.thread_id === 'string' ? row.thread_id : undefined
  }

  /** The ask whose send to `threadId` is reserved or unconfirmed: the run that thread starts now is that ask's work. */
  pendingSendOn(botId: string, threadId: string): string | undefined {
    const row = this.store.get(
      "SELECT ask_id FROM bot_owner_ask_launches WHERE bot_id = ? AND kind = 'send' AND destination = ? AND state IN ('reserved', 'uncertain') ORDER BY rowid DESC LIMIT 1", botId, threadId
    )
    return typeof row?.ask_id === 'string' ? row.ask_id : undefined
  }

  workThread(_botId: string, ask: string): string | undefined {
    const row = this.store.get(
      'SELECT a.thread_id FROM bot_owner_ask_launches l JOIN bot_activations a ON a.id = l.work_id WHERE l.ask_id = ? ORDER BY l.attempt DESC LIMIT 1', ask
    )
    return typeof row?.thread_id === 'string' ? row.thread_id : undefined
  }

  reserve<T>(input: {
    botId: string; ask: string; from: string; caller: string; kind: OwnerAskLaunchKind; destination: string
    payload: T; mayStart: boolean; retryFrom?: string; workEnded: (workId: string) => boolean
    /** More work on the ask's own thread (`continue`), or carrying on the run a restart cut off there (`recover`, `after`). */
    operation?: OwnerAskOperation; after?: string; fence?: string
  }): OwnerAskLaunch<T> {
    return this.store.db.transaction(() => {
      const { botId, ask, from, caller, kind, destination, payload, mayStart, retryFrom, workEnded } = input
      // The ask's assignee works on it: the bot that saved it, or the one its owner's tap handed it to (`handoff`).
      if (this.assignee(ask) !== botId) throw new Error('That is not one of your saved asks. For a new request, leave ask out: Mousse saves one.')
      const latest = this.store.get(
        'SELECT * FROM bot_owner_ask_launches WHERE ask_id = ? ORDER BY attempt DESC LIMIT 1', ask
      )
      if (input.operation) return this.reserveContinuation(input, latest)
      // A launch or its replacement is decided against the ask's launch, never a continuation of it: the same launch asked
      // again replays it, and a replacement waits until no continuation's send is unconfirmed.
      if (latest?.state === 'transferred') throw new Error('Check this launch on the computer that started it.')
      // A handoff assigned the ask without launching it: the recipient's first launch follows it.
      const marked = latest ? frozenOf(latest.payload_json) : undefined
      const previous = latest && (marked?.operation || marked?.handoff) ? this.launchRow(botId, ask) : latest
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
      this.store.run(
        `INSERT INTO bot_owner_ask_launches(ask_id, attempt, bot_id, activation_id, caller_thread_id, kind, request_key, destination, payload_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`, ask, attempt, botId, from, caller, kind, key, destination, JSON.stringify(payload), now, now
      )
      return { ask, key, payload, fresh: true }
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
    payload: T; operation?: OwnerAskOperation; after?: string; fence?: string
  }, previous: Record<string, unknown> | undefined): OwnerAskLaunch<T> {
    const { botId, ask, from, caller, destination, payload } = input
    if (this.assignee(ask) !== botId) throw new Error('That saved ask is unavailable.')
    if (!previous) throw new Error('This ask has no work to continue yet. Start it with its saved ask first.')
    if (previous.state === 'transferred') throw new Error('Check this ask on the computer that started it.')
    if (input.kind !== 'send' || this.currentThread(botId, ask) !== destination)
      throw new Error('A continuation goes to the thread the ask already works in.')
    if (previous.activation_id === from && previous.kind === 'send' && previous.destination === destination && previous.state !== 'refused')
      return launchOf<T>(ask, previous)
    if (previous.state === 'reserved' || previous.state === 'uncertain')
      throw new Error(`The last send of this ask (${String(previous.request_key)}) is not confirmed yet. Read the thread with thread_read to see whether it arrived; the turn that sent it may retry it.`)
    // As a first launch: another ask's send there not confirmed yet would leave which ask a run there is for unknown.
    if (this.store.get(
      "SELECT 1 FROM bot_owner_ask_launches WHERE bot_id = ? AND kind = 'send' AND destination = ? AND ask_id <> ? AND state IN ('reserved', 'uncertain')",
      botId, destination, ask
    )) throw new Error('Another ask has a pending send to this thread.')
    const attempt = Number(previous.attempt) + 1
    const key = `${OWNER_ASK_REQUEST_PREFIX}${ask}:${attempt}`
    const now = this.store.now()
    const stored = { ...(payload as Record<string, unknown>), $op: input.operation, ...(input.after ? { $after: input.after } : {}), ...(input.fence ? { $fence: input.fence } : {}) }
    this.store.run(
      `INSERT INTO bot_owner_ask_launches(ask_id, attempt, bot_id, activation_id, caller_thread_id, kind, request_key, destination, payload_json, state, thread_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'send', ?, ?, ?, 'reserved', ?, ?, ?)`, ask, attempt, botId, from, caller, key, destination, JSON.stringify(stored), destination, now, now
    )
    return { ask, key, payload, fresh: true, ...(input.operation ? { operation: input.operation } : {}), ...(input.after ? { after: input.after } : {}), ...(input.fence ? { fence: input.fence } : {}) }
  }

  byKey(botId: string, key: string): string | undefined {
    const row = this.store.get('SELECT ask_id FROM bot_owner_ask_launches WHERE bot_id = ? AND request_key = ?', botId, key)
    return typeof row?.ask_id === 'string' ? row.ask_id : undefined
  }

  /** The operation of key `key` while it is its ask's newest: who made it, and for a recovery the run it carries on, and where. */
  currentLaunch(key: string): { botId: string; ask: string; activationId: string; destination: string; operation?: OwnerAskOperation; after?: string; thread?: string } | undefined {
    const row = this.store.get(
      `SELECT bot_id, ask_id, activation_id, payload_json, destination FROM bot_owner_ask_launches AS launch WHERE request_key = ?
       AND state NOT IN ('refused', 'transferred') AND attempt = (
         SELECT MAX(attempt) FROM bot_owner_ask_launches WHERE ask_id = launch.ask_id
       )`, key
    )
    if (!row) return undefined
    const { after, operation } = frozenOf(row.payload_json)
    return {
      botId: String(row.bot_id), ask: String(row.ask_id), activationId: String(row.activation_id), destination: String(row.destination),
      ...(operation ? { operation } : {}), ...(after ? { after, thread: String(row.destination) } : {})
    }
  }

  settle(botId: string, key: string, result: OwnerAskLaunchResult) {
    return this.store.run(
      `UPDATE bot_owner_ask_launches SET state = ?, thread_id = COALESCE(?, thread_id), run_id = COALESCE(?, run_id), work_id = COALESCE(?, work_id), updated_at = ?
       WHERE bot_id = ? AND request_key = ? AND state IN ('reserved', 'uncertain')`,
      result.failure ?? (result.uncertain ? 'uncertain' : 'launched'), result.threadId ?? null, result.runId ?? null, result.workId ?? null, this.store.now(), botId, key
    ) !== 0
  }

  /**
   * What on record keeps the report of work `work` from being the answer to ask `ask` now; undefined when nothing does.
   * `replaced`: a newer attempt has the ask, `running` while that one is known to have started and not to have failed.
   * Else `reason` says it for the bot to read, `matching` that this work cannot clear it by itself, and `words` that it is
   * the owner's words or a note, which its next turn starts with. A held call can also use findings read in this turn.
   */
  reportHold(memory: BotMemoryStore, botId: string, ask: string, work: { id: string; idempotencyKey: string }, call?: { read: readonly ReviewRead[] }): OwnerAskReportHold | undefined {
    const attempt = this.currentAttemptRow(ask)
    if (attempt && work.idempotencyKey !== `work:${attempt.request_key}`) {
      const next = typeof attempt.work_id === 'string' ? this.store.activation(attempt.work_id) : undefined
      return { replaced: true, running: attempt.state === 'launched' && !!next && next.status !== 'failed' && next.status !== 'cancelled'
        && this.store.dispatch(next.id, 1)?.startedAt != null }
    }
    const id = this.item(botId, ask)
    const item = id && botItem(memory, botId, id)
    if (!item || item.ownerAsk !== ask || item.closedAt) return call ? { reason: 'the saved request is closed or unavailable' } : undefined
    if (call && this.store.pendingWorkNotes(work.id).length) return { reason: 'a note was added to it', words: true }
    const hold = completionHold(memory, botId, item, call?.read, [])
    if (hold && !hold.matching) return hold
    if (this.missedOwner(work.id, item, !!call)) return { reason: `read ${item.id} again (item_list): your owner added to it or changed it`, words: true }
    return hold
  }

  /**
   * Work `work` reported on ask `ask`: closes its item, unless the report is out of date by what is on record now
   * (`stale`, or `reportHold`). The item then stays open and says so to the bot, which rechecks it.
   */
  finishItem(memory: BotMemoryStore, botId: string, ask: string, work: { id: string; idempotencyKey: string }, stale = false) {
    const id = this.item(botId, ask)
    const item = id && botItem(memory, botId, id)
    if (!item || item.closedAt) return
    const hold = this.reportHold(memory, botId, ask, work)
    // An earlier attempt's late report: the ask is with the attempt that replaced it.
    if (hold && 'replaced' in hold) return
    if (!hold && !stale) {
      const result = saveBotItem(memory, botId, { id: item.id, state: 'done', lane: 'chat' })
      if (!('error' in result)) return
    }
    saveBotItem(memory, botId, { id: item.id, state: item.state, held: true, lane: 'run' })
  }

  /** Match a lost file by link. Only a turn with a single remaining request can infer ownership without one. */
  closedWithout(memory: BotMemoryStore, botId: string, turn: string, asks: ReadonlySet<string> | undefined, files: readonly BotWaitingFile[]): BotItem[] {
    const all = botItems(memory, botId)
    const closed = new Set(all.filter((item) => item.state === 'done' && item.activationId === turn && item.closedFrom))
    if (!closed.size) return []
    // Work launched for another request delivers its files with its own report.
    const handedOn = (item: BotItem) => item.ownerAsk !== undefined && this.store.get(
      "SELECT 1 FROM bot_owner_ask_launches WHERE ask_id = ? AND activation_id = ? AND state <> 'refused' LIMIT 1", item.ownerAsk, turn) !== undefined
    const [candidate] = closed
    const only = closed.size === 1 && candidate?.ownerAsk && asks?.has(candidate.ownerAsk)
      && !all.some((item) => !closed.has(item) && (item.activationId === turn || (item.ownerAsk && asks.has(item.ownerAsk))) && !handedOn(item))
      ? [candidate] : []
    const lost = new Set(files.flatMap((file) => {
      const ref = attachmentLink(botId, file)
      const linked = all.filter((item) => (!item.closedAt || closed.has(item)) && item.links.some((link) => link === ref || link === file.path || link === file.source))
      return linked.length ? linked.filter((item) => closed.has(item)) : only
    }))
    return [...lost]
  }

  /** `closedWithout`'s items stand as they did before that turn closed them, marked for the bot. In the caller's transaction. */
  reopen(memory: BotMemoryStore, botId: string, items: readonly BotItem[]): void {
    for (const item of items) {
      if (!item.closedFrom) continue
      const result = saveBotItem(memory, botId, { id: item.id, state: item.closedFrom, held: 'file', lane: 'run' })
      if ('error' in result) throw new Error(result.reason)
    }
  }

  /**
   * Whether the owner's words reached the ask after work `workId` last took any in: a note it never got, or a new wording
   * later than its last turn's start and its last note. A note from the same chat turn can explain a report, but
   * cannot prove that a Send used the new words. The owner may have changed the request again in that turn.
   */
  private missedOwner(workId: string, item: BotItem, sending: boolean): boolean {
    if (this.store.pendingWorkNotes(workId).length) return true
    const { reworded } = item
    if (!reworded || reworded.activationId === workId) return false
    const dispatch = this.store.lastMainDispatch(workId)
    // By revision, never by time: a change and a start can share a millisecond.
    if (dispatch?.prompt.askWordingRev === reworded.rev) return false
    if (sending) return true
    const from = reworded.activationId ?? ''
    return !this.store.get(
      `SELECT 1 FROM bot_work_notes WHERE activation_id = ? AND applied_at IS NOT NULL AND (applied_at > ? OR from_message = ?
       OR from_message IN (SELECT id FROM bot_messages WHERE activation_id = ?)) LIMIT 1`, workId, reworded.at, `activation:${from}`, from)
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
