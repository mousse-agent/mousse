import { useCallback, useSyncExternalStore } from 'react'
import type { BotChatMessage, BotSummary } from '../../shared/bots/personal/chat'
import type { BotReplyEvent } from '../../shared/bots/personal/methods'
import { liveSilentText, readSilentReply } from '../../shared/bots/personal/wakes'
import { withoutNameQuestion } from '../../shared/ownerAddress'
import type { ChatMessage } from '../../shared/types'
import { assistantDisplayText } from '../chat/adapters/mousseToUI'

/**
 * A bot's reply as its chat turn writes it, shown in its chat before the turn ends. Display only: the message the
 * chat keeps is the one the service posts when the turn settles, which replaces this.
 *
 * Its source is the thread serving the chat turn: the service already sends windows that thread's reply as it streams
 * (at most one update every 50 ms, `TEXT_EMIT_MS`). While a window shows a bot of another computer, its chat stream
 * carries the same messages
 * (`bots.reply`, `noteBotReply`). Updates reach
 * the readers at most once per animation frame, and only the live bubble reads the text, so the chat around it never
 * renders for a token.
 *
 * What counts as the reply: the latest plain text of the chat's turn. Once its words show they stay until the turn's
 * next text takes their place or its message is posted: a step (a tool call) after them, or the owner writing again (a
 * steer, which reaches the turn through its runtime and cuts the words where they stood), never takes the chat back to
 * the typing dots. A new message in the turn's thread (its turn starting) ends it, and so does a later message of the
 * turn that is the silent marker, whole: the turn posts nothing. A reply older than a bot message the chat already
 * holds is never shown: it was posted already.
 *
 * Where it shows: at the chat's end, until the owner writes again. What the owner sends after its first words goes under
 * them (`place`), so the words of a turn that still works never sit below newer messages.
 *
 * How it ends:
 * - its message is posted (a bot message of the same activation, after the reply began): it goes at once, even when
 *   the message comes before its first frame, and a late update of that reply never brings it back;
 * - the chat's turn ends with no such message within `SETTLE_MS`: if it was stopped (this window asked its Stop) or
 *   failed (its error came), what it had stays in this window only as a stopped reply (`cuts`), muted and marked so,
 *   never stored or sent, as a thread keeps a stopped reply; a message of that activation that still comes later takes
 *   its place. Any other turn that ends with no message meant to post nothing (a silent turn), so its reply just goes:
 *   when this window cannot tell how a turn ended, it never claims a Stop.
 */

/** Where a reply's first words came in its chat: the owner's messages that were not there yet go under them. */
export interface BotReplyPlace {
  /** The reply message it stands for. */
  messageId: string
  /** The newest chat message held then. */
  afterSeq: number
  /** The owner's messages still being sent then, by row id: they were above the words, whatever seq they get. */
  sending: readonly string[]
}

interface LiveReply {
  /** The reply message it follows. */
  messageId: string
  text: string
  /** When its first words came (ISO): where a stopped reply sits among the chat's rows. */
  startedAt: string
  place: BotReplyPlace
  /** The chat turn it belongs to, once the bot's summary has named it. */
  activationId?: string
  /** Whether the turn answers another bot. */
  fromBot?: true
  /** The newest chat message held when it began: its own message comes after it. */
  afterSeq: number
  /** When its message was written in the turn's thread (that thread's clock), when known. */
  writtenAt?: string
  /** The chat's turn has ended and its message has not come yet. */
  ended?: boolean
  /** This window asked the bot to stop while it was being written. */
  stopAsked?: true
}

/** A reply its turn never finished: kept in this window only, shown muted and marked stopped. */
export interface BotCutReply {
  id: string
  at: string
  text: string
  activationId?: string
}

/** How long after its chat turn ended a reply waits for its message before it is shown as stopped. */
export const SETTLE_MS = 3000

/** What Claude Code writes when it resumes a session a steer cut: never the bot's words (`RUNTIME_PLACEHOLDER_REPLY`). */
const RUNTIME_PLACEHOLDER = /^no response requested\.?$/i

const replies = new Map<string, LiveReply>()
const cuts = new Map<string, BotCutReply[]>()
const listeners = new Map<string, Set<() => void>>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
/**
 * Text updates held for the next frame, by bot. Each keeps the chat as it stood when its words came (the newest seq,
 * the turn): its message, if it is posted before the frame, comes after that and still ends it.
 */
type ReplyUpdate = Pick<LiveReply, 'messageId' | 'text' | 'afterSeq' | 'activationId' | 'fromBot' | 'writtenAt'>
const held = new Map<string, ReplyUpdate>()
// A bot-message reply can advance on the notices thread while the owner’s turn is shown.
const botMessageReplies = new Map<string, ReplyUpdate>()
// Voice can finish an owner reply after the screen moves on to a bot-message turn.
const pendingOwnerReplies = new Map<string, { reply: LiveReply; timer: ReturnType<typeof setTimeout> }>()
/** The last replies, by bot, whose message was posted or that settled: a late update of one never shows it again. */
const finished = new Map<string, string[]>()
const FINISHED_KEPT = 8
/** A tool call of a bot's chat turn, for voice chat's wait cues. Never shown in the chat. */
export interface BotLiveTool {
  rowId: string
  /** The tool's name or row kind (`toolCueCategory` sorts it). */
  name?: string
  /** The live reply message shown when it started: the tool comes after those words. */
  afterMessageId?: string
}
/** The owner's words each bot's chat turns read, by bot, newest last; `n` counts on. Without `text`, the note named none. */
const reads = new Map<string, Array<{ n: number; text?: string }>>()
const READS_KEPT = 20
let readCount = 0
/** The tool calls of each bot's current chat turn, by bot. */
const tools = new Map<string, { activationId?: string; rows: BotLiveTool[] }>()
let frame: number | ReturnType<typeof setTimeout> | null = null

interface Sources {
  /** The bots as listed now. */
  bots(): readonly BotSummary[]
  /** The chat messages held for a bot. */
  messages(botId: string): readonly BotChatMessage[]
  /** The owner's messages to a bot still being sent. */
  sending?(botId: string): readonly BotChatMessage[]
}
let sources: Sources = { bots: () => [], messages: () => [] }

function notify(botId: string): void {
  for (const listener of listeners.get(botId) ?? []) listener()
}

/** What of a home-thread reply the chat may show: its words, without a Stop's mark, an applet's source or the runtime's placeholder. */
export function liveReplyText(content: string): string {
  // The silent marker never shows, wherever it stands, nor its first characters while it is being written; a reply the
  // marker makes silent shows nothing (`liveSilentText`).
  // Nor the name question a bot marks for its chat, from its marker on (the service takes it out too; a service of
  // another computer, or an older one, may not): the posted reply shows it as a message of its own.
  let text = withoutNameQuestion(liveSilentText(assistantDisplayText(content)))
  // An applet is shown from what the turn published, once its message is posted: its source never shows.
  const applet = text.search(/^ {0,3}(`{3,}|~{3,})[ \t]*mousse-applet/m)
  if (applet >= 0) text = text.slice(0, applet)
  // Its end stays as written: white space after a word is what says that word is whole (`useFlowingText`).
  const kept = text.split(/(\n\s*\n)/).filter((part) => !RUNTIME_PLACEHOLDER.test(part.trim())).join('').trimStart()
  return kept.trim() ? kept : ''
}

/**
 * Whether `bot`'s chat shows a turn of its own now, as its typing bubble does (`BotChatView`): the service names one
 * (`chat`), or a service from before work (no `chat`, `work` or `threads`) says the bot works.
 */
function chatTurnShown(bot: BotSummary): boolean {
  return Boolean(bot.chat) || (bot.chat === undefined && bot.work === undefined && bot.threads === undefined && bot.state === 'working')
}

/** What of a home-thread message the live reply reads: a thread's own message, or a bot of another computer's (`bots.reply`). */
interface ReplyNote {
  id: string
  role: string
  kind?: string
  content: string
  hidden?: boolean
  timestamp?: string
  /** A tool row's tool name, when the thread message names it. */
  toolName?: string
  /** Whose step it is: a subagent's says nothing of the reply. */
  activity?: { parentId?: string }
}

function isToolRow(message: ReplyNote): boolean {
  const kind = message.kind
  return !message.hidden && !message.activity?.parentId && kind !== undefined &&
    (kind === 'tool_call' || kind.endsWith('_tool_call') || kind.endsWith('_tool_result'))
}

/** Notes a tool call of the chat turn shown, once per row; the turn's earlier words stay on screen. */
function noteTool(bot: BotSummary, message: ReplyNote): void {
  const activationId = bot.chat?.activationId
  let entry = tools.get(bot.id)
  if (!entry || entry.activationId !== activationId) tools.set(bot.id, (entry = { activationId, rows: [] }))
  if (entry.rows.some((row) => row.rowId === message.id)) return
  const shown = held.get(bot.id) ?? replies.get(bot.id)
  entry.rows.push({ rowId: message.id, name: message.toolName ?? message.kind, afterMessageId: shown?.messageId })
  notify(bot.id)
}

function isReplyText(message: ReplyNote): boolean {
  return message.role === 'assistant' && !message.hidden && (message.kind === undefined || message.kind === 'message')
}

/**
 * Whether `message` says its turn ends with nothing to post, after the words `reply` showed: the silent marker, whole
 * (`readSilentReply`), in a message of that thread written since. Its first characters as they are written (`[SIL`) are
 * not, since a reply may begin with "[", nor is a late update of an earlier one.
 */
function endsSilent(message: ReplyNote, reply: Pick<ReplyUpdate, 'writtenAt'> | undefined): boolean {
  const read = readSilentReply(assistantDisplayText(message.content))
  if (!read.marked || !read.silent) return false
  const at = Date.parse(message.timestamp ?? ''), since = Date.parse(reply?.writtenAt ?? '')
  return Number.isNaN(at) || Number.isNaN(since) || at >= since
}

/** The newest seq held in `botId`'s chat. */
function lastSeq(botId: string): number {
  return sources.messages(botId).at(-1)?.seq ?? 0
}

/** Whether `botId`'s chat holds a bot message posted after `at` (a home-thread message's time; both are the bot's computer's). */
function postedAfter(botId: string, at: string | undefined): boolean {
  const time = at ? Date.parse(at) : NaN
  return !Number.isNaN(time) && sources.messages(botId).some((message) => message.author === 'bot' && Date.parse(message.at) > time)
}

function finish(botId: string, messageId: string): void {
  const list = finished.get(botId) ?? []
  if (!list.includes(messageId)) finished.set(botId, [...list, messageId].slice(-FINISHED_KEPT))
}

function drop(botId: string): void {
  held.delete(botId)
  const timer = timers.get(botId)
  if (timer) clearTimeout(timer)
  timers.delete(botId)
  if (replies.delete(botId)) notify(botId)
}

/** Whether `botId`'s chat holds the message that ends `reply`: the bot's own, of its turn, posted after it began. */
function answered(botId: string, reply: Pick<LiveReply, 'activationId' | 'afterSeq'>): boolean {
  return sources.messages(botId).some((message) => message.author === 'bot' && message.seq > reply.afterSeq && message.kind !== 'error' &&
    (reply.activationId === undefined || message.activationId === reply.activationId))
}

function flush(): void {
  frame = null
  for (const [botId, update] of held) {
    held.delete(botId)
    const bot = sources.bots().find((entry) => entry.id === botId)
    if (update.activationId && bot?.chat && update.activationId !== bot.chat.activationId) continue
    const current = replies.get(botId)
    if (current?.messageId === update.messageId) {
      if (current.text === update.text) continue
      replies.set(botId, { ...current, text: update.text })
    } else {
      // A new reply of the turn (after a thought, or the next dispatch) replaces the one before.
      const activationId = update.activationId ?? bot?.chat?.activationId ?? (current && !current.ended ? current.activationId : undefined)
      const place = { messageId: update.messageId, afterSeq: update.afterSeq, sending: (sources.sending?.(botId) ?? []).map((message) => message.id) }
      const reply: LiveReply = { ...update, startedAt: new Date().toISOString(), place, ...(activationId ? { activationId } : {}) }
      // Its message was posted before this frame: it never shows beside it.
      if (answered(botId, reply)) {
        finish(botId, reply.messageId)
        drop(botId)
        continue
      }
      replies.set(botId, reply)
    }
    notify(botId)
  }
}

function schedule(): void {
  if (frame !== null) return
  frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flush) : setTimeout(flush, 16)
}

/** A message of a thread was added or updated (`orchestrator:thread-message`, `-updated`). */
export function noteThreadMessage(threadId: string, message: ChatMessage | undefined, added: boolean): void {
  if (!message) return
  const bot = sources.bots().find((entry) => !entry.chat?.fromBot && entry.homeThreadId === threadId)
  if (bot) noteReply(bot, { ...message, toolName: message.toolCall?.toolName }, added)
}

/**
 * A bot reply that arrives with its source already named. The window can keep it while its summary catches up.
 */
export function noteBotReply(event: BotReplyEvent | undefined): void {
  if (!event?.botId || typeof event.messageId !== 'string') return
  const bot = sources.bots().find((entry) => entry.id === event.botId)
  if (!bot) return
  const message = { id: event.messageId, role: event.role, kind: event.kind, content: event.text ?? '', timestamp: event.timestamp }
  if (event.botMessageActivationId) noteBotMessageReply(bot, event.botMessageActivationId, message, event.added)
  else if (!bot.chat?.fromBot) noteReply(bot, message, event.added)
}

function noteBotMessageReply(bot: BotSummary, activationId: string, message: ReplyNote, added: boolean): void {
  if (message.hidden) return
  const showing = bot.chat?.activationId === activationId
  if (added && message.role === 'user') {
    if (botMessageReplies.get(bot.id)?.activationId === activationId) botMessageReplies.delete(bot.id)
    if (showing) drop(bot.id)
    return
  }
  if (!isReplyText(message) || finished.get(bot.id)?.includes(message.id)) return
  const prior = botMessageReplies.get(bot.id)
  const at = message.timestamp ? Date.parse(message.timestamp) : NaN
  if (sources.messages(bot.id).some((row) => row.activationId === activationId && row.author === 'bot' && row.kind !== 'error' && Date.parse(row.at) > at)) return
  const text = liveReplyText(message.content)
  if (!text) {
    // Its words became nothing to show, or a later message of the turn is the silent marker: what it showed goes.
    const own = prior?.activationId === activationId ? prior : undefined
    const silent = own !== undefined && own.messageId !== message.id && endsSilent(message, own)
    if (prior?.messageId === message.id || silent) botMessageReplies.delete(bot.id)
    if (showing && (silent || replies.get(bot.id)?.messageId === message.id || held.get(bot.id)?.messageId === message.id)) drop(bot.id)
    return
  }
  const update: ReplyUpdate = {
    messageId: message.id, text, afterSeq: prior?.messageId === message.id ? prior.afterSeq : lastSeq(bot.id), activationId, fromBot: true,
    ...(message.timestamp ? { writtenAt: message.timestamp } : {})
  }
  botMessageReplies.set(bot.id, update)
  if (showing) {
    held.set(bot.id, update)
    schedule()
  }
}

function noteReply(bot: BotSummary, message: ReplyNote, added: boolean): void {
  if (added && message.role === 'user') {
    reads.set(bot.id, [...(reads.get(bot.id) ?? []), { n: ++readCount, ...(message.content ? { text: message.content } : {}) }].slice(-READS_KEPT))
    drop(bot.id)
    tools.delete(bot.id)
    notify(bot.id)
    return
  }
  if (isToolRow(message) && chatTurnShown(bot)) {
    noteTool(bot, message)
    return
  }
  if (!isReplyText(message)) return
  // A wake-up or a thread's notice only shows what it posts. The service names the turn that can stream.
  if (!chatTurnShown(bot)) return
  const text = liveReplyText(message.content)
  if (!text) {
    // Its words became nothing to show (the silent marker): what it showed goes. So do the words before a step when the
    // turn's message after it is the silent marker.
    const shown = [held.get(bot.id), replies.get(bot.id)]
    if (shown.some((reply) => reply && (reply.messageId === message.id || endsSilent(message, reply)))) drop(bot.id)
    return
  }
  if (finished.get(bot.id)?.includes(message.id)) return
  const prior = held.get(bot.id)
  // A reply this window first hears of after a later bot message was posted is an earlier one, already posted (its
  // update came late or again, as over another computer's link): never the next turn's.
  if (prior?.messageId !== message.id && replies.get(bot.id)?.messageId !== message.id && postedAfter(bot.id, message.timestamp)) {
    finish(bot.id, message.id)
    return
  }
  const since = prior?.messageId === message.id ? prior : { afterSeq: lastSeq(bot.id), activationId: bot.chat?.activationId }
  held.set(bot.id, { ...since, messageId: message.id, text, ...(message.timestamp ? { writtenAt: message.timestamp } : {}) })
  schedule()
}

/**
 * The bots or their chats changed: a reply learns its turn, goes once its message is posted, and is shown as stopped
 * once its turn ended without one. A stopped reply goes when its message still comes.
 */
export function noteBots(): void {
  for (const [botId, reply] of replies) {
    if (answered(botId, reply)) {
      finish(botId, reply.messageId)
      drop(botId)
      continue
    }
    const chat = sources.bots().find((bot) => bot.id === botId)?.chat
    if (!reply.activationId && chat) replies.set(botId, { ...reply, activationId: chat.activationId })
    else if (reply.activationId && chat?.activationId !== reply.activationId) {
      if (chat && chat.fromBot !== reply.fromBot) {
        if (!reply.fromBot) {
          const previous = pendingOwnerReplies.get(botId)
          if (previous) clearTimeout(previous.timer)
          const timer = setTimeout(() => {
            pendingOwnerReplies.delete(botId)
            notify(botId)
          }, SETTLE_MS)
          pendingOwnerReplies.set(botId, { reply, timer })
        }
        drop(botId)
        continue
      }
      if (reply.ended) continue
      replies.set(botId, { ...reply, ended: true })
      timers.set(botId, setTimeout(() => settle(botId, reply.messageId), SETTLE_MS))
    }
  }
  for (const [botId, { reply, timer }] of pendingOwnerReplies) {
    if (answered(botId, reply) || failed(botId, reply)) {
      clearTimeout(timer)
      pendingOwnerReplies.delete(botId)
    }
  }
  for (const [botId, update] of botMessageReplies) {
    const bot = sources.bots().find((entry) => entry.id === botId)
    if (!bot || answered(botId, update)) {
      botMessageReplies.delete(botId)
    } else if (bot.chat?.activationId === update.activationId && replies.get(botId)?.messageId !== update.messageId) {
      held.set(botId, update)
      schedule()
    }
  }
  for (const [botId, list] of cuts) {
    const kept = list.filter((cut) => !(cut.activationId && lateAnswer(botId, cut)))
    if (kept.length !== list.length) {
      cuts.set(botId, kept)
      notify(botId)
    }
  }
}

/** Whether a message of a stopped reply's turn came after all. */
function lateAnswer(botId: string, cut: BotCutReply): boolean {
  return sources.messages(botId).some((message) => message.author === 'bot' && message.kind !== 'error' && message.activationId === cut.activationId && Date.parse(message.at) >= Date.parse(cut.at))
}

/** Whether `reply`'s turn failed or stopped short: the service posted its error (`failActivation`, `stoppedRow`). */
function failed(botId: string, reply: LiveReply): boolean {
  return reply.activationId !== undefined && sources.messages(botId).some((message) => message.author === 'bot' && message.kind === 'error' &&
    message.seq > reply.afterSeq && message.activationId === reply.activationId)
}

/** This window asked `botId` to stop: a reply it is writing, if its message does not come, is a stopped one. */
export function noteBotStopAsked(botId: string): void {
  if (held.has(botId)) flush()
  const reply = replies.get(botId)
  if (reply && !reply.stopAsked) replies.set(botId, { ...reply, stopAsked: true })
}

function settle(botId: string, messageId: string): void {
  timers.delete(botId)
  const reply = replies.get(botId)
  if (!reply || reply.messageId !== messageId) return
  replies.delete(botId)
  finish(botId, messageId)
  if (!answered(botId, reply) && (reply.stopAsked || failed(botId, reply))) cuts.set(botId, [...(cuts.get(botId) ?? []), { id: `cut:${reply.messageId}`, at: reply.startedAt, text: reply.text, ...(reply.activationId ? { activationId: reply.activationId } : {}) }])
  notify(botId)
}

/** Where the bots and their chats are read from (the bots store). */
export function setBotLiveReplySources(next: Sources): void {
  sources = next
}

/** Drops every live and stopped reply: the profile changed, and tests. */
export function clearBotLiveReplies(): void {
  const bots = new Set([...replies.keys(), ...cuts.keys()])
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  for (const { timer } of pendingOwnerReplies.values()) clearTimeout(timer)
  pendingOwnerReplies.clear()
  held.clear()
  botMessageReplies.clear()
  finished.clear()
  replies.clear()
  cuts.clear()
  for (const botId of tools.keys()) bots.add(botId)
  tools.clear()
  reads.clear()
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

export function getOwnerBotLiveReply(botId: string): Readonly<LiveReply> | undefined {
  const reply = replies.get(botId)
  return (reply?.fromBot ? undefined : reply) ?? pendingOwnerReplies.get(botId)?.reply
}

/** How many of the owner's messages the bots have read here: what is read after now has a higher number. */
export function botReadsSoFar(): number {
  return readCount
}

/** Whether a chat turn of `botId` read `words` after read `since` (`botReadsSoFar`). */
export function botHasRead(botId: string, words: string, since: number): boolean {
  const plain = (text: string) => text.replace(/\s+/g, ' ').trim()
  return (reads.get(botId) ?? []).some((read) => read.n > since && (read.text === undefined || plain(read.text).includes(plain(words))))
}

const NO_TOOLS: readonly BotLiveTool[] = []
/** The tool calls of `botId`'s current owner chat turn (`activationId`), oldest first. */
export function getOwnerBotLiveTools(botId: string, activationId: string | undefined): readonly BotLiveTool[] {
  const entry = tools.get(botId)
  return entry && entry.activationId === activationId ? entry.rows : NO_TOOLS
}

function useBot<T>(botId: string, read: () => T): T {
  const subscribe = useCallback((listener: () => void) => subscribeBotLiveReply(botId, listener), [botId])
  return useSyncExternalStore(subscribe, read, read)
}

/** The reply `botId`'s chat turn is writing, as far as it has come; undefined when none. Renders as it grows. */
export function useBotLiveReply(botId: string): { messageId: string; text: string } | undefined {
  return useBot(botId, () => replies.get(botId))
}

/** Where the reply `botId` is writing began; the same object for all of a reply, so it renders nothing as the words grow. */
export function useBotReplyPlace(botId: string): BotReplyPlace | undefined {
  return useBot(botId, () => replies.get(botId)?.place)
}

const NO_CUTS: BotCutReply[] = []
/** The replies of `botId`'s turns that stopped before they finished, oldest first; this window's only. */
export function useBotCutReplies(botId: string): readonly BotCutReply[] {
  return useBot(botId, () => cuts.get(botId) ?? NO_CUTS)
}
