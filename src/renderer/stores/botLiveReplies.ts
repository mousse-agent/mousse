import { useCallback, useSyncExternalStore } from 'react'
import type { BotChatMessage, BotSummary } from '../../shared/bots/personal/chat'
import { liveReplyText, postedFrom } from '../../shared/bots/personal/liveReply'
import type { BotReplyEvent } from '../../shared/bots/personal/methods'
import { showChatOnly } from '../../shared/chatOnly'
import type { ChatMessage } from '../../shared/types'
import { quietEnd } from '../chat/components/agent-elements/reply-flow'

/**
 * What a bot's chat turn writes, shown in its chat until it is posted. Display only: every finished text of the turn
 * becomes one message of the chat (`postWritten` in the bots' engine).
 *
 * Its source is the thread serving the chat turn: the service already sends windows that thread's messages as they stream
 * (at most one update every 50 ms, `TEXT_EMIT_MS`). While a window shows a bot of another computer, its chat stream
 * carries the same (`bots.reply`). Readers hear of new words at most once per animation frame, and only the bubble of a
 * text reads its words, so the chat around it never renders for a token.
 *
 * Each text of the turn is a row of its own, by its thread's row, and several can be there at once: words that carry an
 * applet are posted only as the turn ends. A row goes
 * - when the message posted from it comes (`postedFrom`), which takes its place and its key (`postedReplyKey`), or
 * - when it has nothing left to show, or
 * - `SETTLE_MS` after its turn ended without such a message: that turn meant to say nothing.
 *
 * A turn that answers another bot posts only its last text, so it has one row, whose words the next text replaces.
 */
export interface BotLiveRow {
  /** Names the row, and then the message posted from it, for as long as this window is open. */
  key: string
  /** The thread's row it streams as. */
  rowId: string
  activationId: string
  /** The owner's message the turn had read when the row began: the one it answers. */
  answers?: string
  /** When its words began: on the bot's computer (the clock of the chat's messages), and here (that of one still being sent). */
  since: number
  seenAt: number
  /** Some of its words can show (`useFlowingText`). */
  begun: boolean
  /** The turn went on after it, to a step or its next text: its words are whole. */
  whole?: true
  /** Its turn answers another bot. */
  toBot?: true
}

/** How long after its turn ended a row waits for its message. */
export const SETTLE_MS = 3000

interface LiveChat {
  rows: readonly BotLiveRow[]
  /** The rows with words to show, the same list while only their words grow. */
  begun: readonly BotLiveRow[]
  texts: Map<string, string>
  /** What rows were posted as, by the message's id. */
  posted: Map<string, { key: string; rowId: string }>
  /** The owner's message its chat turn read last (`bots.activity`), ahead of the bot's summary. `named`: the summary has named that turn. */
  read?: { activationId: string; answers: string; named?: true }
  settling: Map<string, ReturnType<typeof setTimeout>>
}

const NO_ROWS: readonly BotLiveRow[] = []
const chats = new Map<string, LiveChat>()
const listeners = new Map<string, Set<() => void>>()
const changed = new Set<string>()
let frame: number | ReturnType<typeof setTimeout> | null = null

interface Sources {
  /** The bots as listed now. */
  bots(): readonly BotSummary[]
  /** The messages held for a bot: its chat's, and those only the list above the message box has. */
  messages(botId: string): readonly BotChatMessage[]
}
let sources: Sources = { bots: () => [], messages: () => [] }

function notify(botId: string): void {
  changed.delete(botId)
  for (const listener of listeners.get(botId) ?? []) listener()
}

function notifySoon(botId: string): void {
  changed.add(botId)
  if (frame !== null) return
  const flush = (): void => {
    frame = null
    for (const id of changed) notify(id)
  }
  frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flush) : setTimeout(flush, 16)
}

function chatOf(botId: string): LiveChat {
  let chat = chats.get(botId)
  if (!chat) chats.set(botId, (chat = { rows: NO_ROWS, begun: NO_ROWS, texts: new Map(), posted: new Map(), settling: new Map() }))
  return chat
}

function setRows(chat: LiveChat, rows: readonly BotLiveRow[]): void {
  chat.rows = rows
  chat.begun = rows.filter((row) => row.begun)
}

function drop(chat: LiveChat, gone: (row: BotLiveRow) => boolean): boolean {
  const rows = chat.rows.filter((row) => !gone(row))
  if (rows.length === chat.rows.length) return false
  for (const { key } of chat.rows) {
    if (rows.some((row) => row.key === key)) continue
    chat.texts.delete(key)
    clearTimeout(chat.settling.get(key))
    chat.settling.delete(key)
  }
  setRows(chat, rows)
  return true
}

const botOf = (botId: string): BotSummary | undefined => sources.bots().find((bot) => bot.id === botId)
const runs = (bot: BotSummary | undefined, activationId: string): boolean =>
  bot?.chat?.activationId === activationId || bot?.botMessageChat?.activationId === activationId

/** The turn that answers `bot`'s owner now: a turn that just began is known before the bot's summary names it (`noteBotRead`). */
export function ownerTurnOf(bot: BotSummary): string | undefined {
  return bot.chat?.fromBot ? undefined : chats.get(bot.id)?.read?.activationId ?? bot.chat?.activationId
}

/** The owner's message that turn has read last. */
export function ownerReadOf(bot: BotSummary): string | undefined {
  return bot.chat?.fromBot ? undefined : chats.get(bot.id)?.read?.answers ?? bot.chat?.answers
}

/** A message of a thread was added or updated (`orchestrator:thread-message`, `-updated`). */
export function noteThreadMessage(threadId: string, message: ChatMessage | undefined): void {
  const bot = message && sources.bots().find((entry) => entry.homeThreadId === threadId)
  if (bot) noteMessage(bot, message)
}

/** The same for a bot of another computer, and for a turn that answers another bot. */
export function noteBotReply(event: BotReplyEvent | undefined): void {
  const bot = event && botOf(event.botId)
  if (bot) noteMessage(bot, { id: event.messageId, role: event.role, kind: event.kind, content: event.text ?? '', timestamp: event.timestamp }, event)
}

interface TurnMessage extends Pick<ChatMessage, 'id' | 'content' | 'hidden'> {
  role: string
  kind?: string
  timestamp?: string
  /** Whose step it is: a subagent's says nothing of the reply. */
  activity?: { parentId?: string }
}

function noteMessage(bot: BotSummary, message: TurnMessage, from: Pick<BotReplyEvent, 'botMessageActivationId' | 'answers'> = {}): void {
  const toBot = from.botMessageActivationId !== undefined
  const activationId = from.botMessageActivationId ?? ownerTurnOf(bot)
  if (!activationId || message.hidden || message.role === 'user' || message.activity?.parentId) return
  const chat = chatOf(bot.id)
  const isText = message.role === 'assistant' && (message.kind === undefined || message.kind === 'message')
  const key = toBot ? activationId : message.id
  const at = chat.rows.findIndex((row) => row.key === key)
  // Something after the rows of this turn: their words are whole.
  if (at < 0 && chat.rows.some((row) => row.activationId === activationId && !row.whole)) {
    setRows(chat, chat.rows.map((row) => (row.activationId === activationId ? { ...row, whole: true as const } : row)))
    notifySoon(bot.id)
  }
  if (!isText) return
  const text = liveReplyText(message.content, toBot)
  const held = chat.rows[at]
  if (!text) {
    if (drop(chat, (row) => row.key === key)) notify(bot.id)
    return
  }
  if (held?.rowId === message.id) {
    if (chat.texts.get(key) === text) return
  } else if ([...chat.posted.values()].some((posted) => posted.rowId === message.id) || sources.messages(bot.id).some((entry) => postedFrom(entry, message.id))) return
  chat.texts.set(key, text)
  const begun = quietEnd(showChatOnly(text, { live: true })) > 0
  if (held?.rowId !== message.id) {
    const answers = toBot ? undefined : from.answers ?? ownerReadOf(bot)
    const row: BotLiveRow = {
      key, rowId: message.id, activationId, since: Date.parse(message.timestamp ?? ''), seenAt: Date.now(), begun,
      ...(answers ? { answers } : {}), ...(toBot ? { toBot } : {})
    }
    setRows(chat, held ? chat.rows.map((entry) => (entry === held ? row : entry)) : [...chat.rows, row])
  } else if (begun && !held.begun) setRows(chat, chat.rows.map((entry) => (entry === held ? { ...held, begun } : entry)))
  notifySoon(bot.id)
}

/** The bot's chat turn read what its owner wrote (`bots.activity`): what it writes from now on answers `answers`. */
export function noteBotRead(botId: string, activationId: string, answers: string): void {
  const chat = chatOf(botId)
  if (chat.read?.activationId === activationId && chat.read.answers === answers) return
  chat.read = { activationId, answers }
  notify(botId)
}

/** The bots or their chats changed: a row whose message came gives it its place, and one whose turn ended waits for it. */
export function noteBots(): void {
  for (const [botId, chat] of chats) {
    const bot = botOf(botId)
    if (chat.read) {
      if (runs(bot, chat.read.activationId)) chat.read.named = true
      else if (chat.read.named) chat.read = undefined
    }
    if (!chat.rows.length) continue
    const messages = sources.messages(botId)
    for (const { key, rowId } of chat.rows) {
      const message = messages.find((entry) => postedFrom(entry, rowId))
      if (message) chat.posted.set(message.id, { key, rowId })
    }
    if (drop(chat, (row) => [...chat.posted.values()].some((posted) => posted.rowId === row.rowId))) notify(botId)
    for (const { key, activationId } of chat.rows) {
      if (runs(bot, activationId) || chat.settling.has(key)) continue
      chat.settling.set(key, setTimeout(() => {
        chat.settling.delete(key)
        dropEndedReplies(botId, key)
      }, SETTLE_MS))
    }
  }
}

/** Drops the rows of turns that are over: the chat was just read whole, or `key` waited long enough for its message. */
export function dropEndedReplies(botId: string, key?: string): void {
  const chat = chats.get(botId)
  const bot = botOf(botId)
  if (chat && drop(chat, (row) => (key === undefined || row.key === key) && !runs(bot, row.activationId))) notify(botId)
}

/** Where the bots and their chats are read from (the bots store). */
export function setBotLiveReplySources(next: Sources): void {
  sources = next
}

/** Drops everything: the profile changed, and tests. */
export function clearBotLiveReplies(): void {
  for (const chat of chats.values()) for (const timer of chat.settling.values()) clearTimeout(timer)
  const bots = [...chats.keys()]
  chats.clear()
  for (const botId of bots) notify(botId)
}

export function subscribeBotLiveReply(botId: string, listener: () => void): () => void {
  let set = listeners.get(botId)
  if (!set) listeners.set(botId, (set = new Set()))
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(botId)
  }
}

/** The texts `botId`'s chat turn answers its owner with that are not posted yet, oldest first. */
export function ownerLiveReplies(botId: string): Array<BotLiveRow & { text: string }> {
  const chat = chats.get(botId)
  return (chat?.rows ?? NO_ROWS).filter((row) => !row.toBot).map((row) => ({ ...row, text: chat!.texts.get(row.key) ?? '' }))
}

/** The key of the row message `messageId` was posted from, when this window had it. */
export function postedReplyKey(botId: string, messageId: string): string | undefined {
  return chats.get(botId)?.posted.get(messageId)?.key
}

function useBot<T>(botId: string, read: () => T): T {
  const subscribe = useCallback((listener: () => void) => subscribeBotLiveReply(botId, listener), [botId])
  return useSyncExternalStore(subscribe, read, read)
}

/** The rows `botId`'s chat shows live; the same list while only their words grow. */
export function useBotLiveRows(botId: string): readonly BotLiveRow[] {
  return useBot(botId, () => chats.get(botId)?.begun ?? NO_ROWS)
}

/** The words of the live row `key`, as far as they have come. Renders as they grow. */
export function useBotLiveText(botId: string, key: string | undefined): string {
  return useBot(botId, () => (key === undefined ? '' : chats.get(botId)?.texts.get(key) ?? ''))
}
