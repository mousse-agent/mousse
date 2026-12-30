import { NetError, type NodeId } from '../../../shared/net'
import type { LiveBatch, LiveChange } from '../../../shared/bridge/live'
import type { LiveReader, LiveState } from '../../../shared/bridge/liveReader'
import type { BotReplyEvent } from '../../../shared/bots/personal/methods'
import type { RoutedClient } from './RoutedClient'
import type { BotFeedRow, BotStreamEvents } from '../live/bots'
import type { RemoteBotMessage } from '../remote/RemoteBots'
import type { SqliteRemoteBots } from './remoteBotStore'

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)

/** A chat row as the copy takes it: an object with an id and a sequence, nothing else checked here. */
const isMessage = (value: unknown): value is RemoteBotMessage =>
  isRecord(value) && typeof value.id === 'string' && value.id !== '' && Number.isSafeInteger(value.seq)
const isReply = (value: unknown): value is BotReplyEvent =>
  isRecord(value) && typeof value.messageId === 'string' && typeof value.role === 'string' && typeof value.added === 'boolean'

/** What hears a remote bot's chat while it is open. */
export interface RemoteBotChatListener {
  /** The whole chat came: its newest messages as the bot's computer has them now, which may hold some not heard one by one. */
  snapshot?(): void
  /** A message was added or changed (the copy has it already). */
  message?(message: RemoteBotMessage): void
  /** The bot's row, from its chat. */
  row?(bot: BotFeedRow): void
  /** The usage of the provider the bot talks on, as its computer told it with the bot's row (`talk`, `BotTalkRow`), unchecked. */
  usage?(usage: unknown): void
  /** Its live chip or its reply as it is written (`bots.activity`, `bots.reply`), what the bot's voice tool asks this computer (`voice.ask`), or that its open secret cards changed (`secrets.requests.changed`): never kept. */
  delta?(type: string, data: unknown): void
  /** Where the chat stands. `refused`: this computer lost the bot, or its computer does not show it the chat. */
  state?(state: LiveState): void
}

export interface RemoteBotChatsOptions {
  /** Follows a chat on the bot's computer (`RoutedClient.follow`). */
  client: Pick<RoutedClient, 'follow'>
  store: SqliteRemoteBots
  /** Whether the bot's computer lists it to this one, which alone says that this computer has it. */
  listed(node: NodeId, botId: string): boolean
  /** Best effort writes say what failed, once until they work again. */
  safely<T>(what: string, work: () => T): T | undefined
}

interface OpenChat {
  node: NodeId
  botId: string
  listeners: Set<RemoteBotChatListener>
  /** None while the bot is not listed here: the chat is followed once it is. */
  reader?: LiveReader
  /** The replies being written now, by the turn they answer: for a window that opens the chat meanwhile. */
  writing: Map<string, BotReplyEvent>
}

const keyOf = (node: NodeId, botId: string): string => `${node}\u0000${botId}`

/**
 * The bounded copy of the chats of other computers' bots, for reading one while its computer is offline. A chat is
 * filled from its live view (`docs/plans/live-views.md`) while it is open here: the whole state takes the place of the
 * copy, then each message added or changed is written. Display-only notes are passed on and never written. The copy
 * holds the newest messages of each bot, within the caps of `REMOTE_BOT_COPY_LIMITS`, and goes with the bot when this
 * computer loses it (`RemoteBotRegistry`).
 */
export class RemoteBotChats {
  private readonly chats = new Map<string, OpenChat>()
  private readonly observers = new Set<(node: NodeId, botId: string, messages: readonly RemoteBotMessage[]) => void>()

  constructor(private readonly options: RemoteBotChatsOptions) {}

  /**
   * Hears every message a chat brings into the copy (the whole state's, then each added or changed), after it is
   * written, for whichever window opened it: offered messages are sent on and their outcomes told from it (`BotRouter`).
   */
  observe(listener: (node: NodeId, botId: string, messages: readonly RemoteBotMessage[]) => void): () => void {
    this.observers.add(listener)
    return () => this.observers.delete(listener)
  }

  private observed(chat: OpenChat, messages: readonly RemoteBotMessage[]): void {
    for (const observer of [...this.observers]) {
      try {
        observer(chat.node, chat.botId, messages)
      } catch {
        // One observer's failure does not keep the copy or the windows from hearing.
      }
    }
  }

  /** The copy of a bot's chat, oldest first: what was last received, whether its computer is reached or not. */
  messages(node: NodeId, botId: string): RemoteBotMessage[] {
    return this.options.safely('read a bot chat copy', () => this.options.store.messages(node, botId)) ?? []
  }

  /** The chats open here now, for the tests. */
  openChats(): Array<{ node: NodeId; botId: string; attached: boolean }> {
    return [...this.chats.values()].map((chat) => ({ node: chat.node, botId: chat.botId, attached: chat.reader?.state === 'live' }))
  }

  /** Whether the chat is open here and shows what the bot's computer shows. */
  live(node: NodeId, botId: string): boolean {
    return this.chats.get(keyOf(node, botId))?.reader?.state === 'live'
  }

  /** The replies the bot is writing now, as far as they came. */
  writing(node: NodeId, botId: string): BotReplyEvent[] {
    return [...(this.chats.get(keyOf(node, botId))?.writing.values() ?? [])]
  }

  /**
   * Follows a bot's chat on its computer, and keeps the copy filled, while `listener` holds it; a chat already open
   * here takes the listener alongside the others. The chat of a bot not listed here, or away, comes once it is there.
   */
  open(node: NodeId, botId: string, listener: RemoteBotChatListener = {}): { close(): void } {
    const key = keyOf(node, botId)
    let chat = this.chats.get(key)
    if (!chat) this.chats.set(key, (chat = { node, botId, listeners: new Set(), writing: new Map() }))
    chat.listeners.add(listener)
    this.follow(chat)
    return { close: () => this.release(chat, listener) }
  }

  private follow(chat: OpenChat): void {
    const { node, botId } = chat
    if (!this.options.listed(node, botId)) return
    // Refused while the bot is listed: one of the two came first, and the list is the newer word now.
    if (chat.reader) return chat.reader.state === 'refused' ? chat.reader.retry() : undefined
    chat.reader = this.options.client.follow(node, { kind: 'bot', botId }, {
      apply: (batch) => this.take(chat, batch),
      notice: (change) => this.event(chat, change),
      changed: (state) => this.each(chat, (listener) => listener.state?.(state))
    })
  }

  private take(chat: OpenChat, batch: LiveBatch): void {
    if ('changes' in batch) return batch.changes.forEach((change) => this.event(chat, change))
    const { full } = batch
    if (!isRecord(full) || !isRecord(full.page) || !Array.isArray(full.page.messages))
      throw new NetError('internal', 'The other computer sent an unreadable chat.')
    const messages = full.page.messages.filter(isMessage)
    this.options.safely('copy a bot chat', () => this.options.store.replaceChat(chat.node, chat.botId, messages, this.kept()))
    if (isRecord(full.bot)) this.row(chat, full.bot)
    this.each(chat, (listener) => listener.snapshot?.())
    this.observed(chat, messages)
    chat.writing.clear()
    for (const data of Array.isArray(full.replies) ? full.replies : []) this.event(chat, { type: 'bots.reply', data })
  }

  private event(chat: OpenChat, { type, data }: LiveChange): void {
    if (!isRecord(data) || data.botId !== chat.botId) return
    if (type === 'bots.message') {
      const { message } = data as unknown as BotStreamEvents['bots.message']
      if (!isMessage(message)) return
      // One that is not in the chat yet (`waiting`) is its bot's list's: a copy of the chat has none.
      if (!message.waiting) this.options.safely('copy a bot chat message', () => this.options.store.putMessage(chat.node, chat.botId, message, this.kept()))
      if (message.author === 'bot') chat.writing.clear()
      this.each(chat, (listener) => listener.message?.(message))
      this.observed(chat, [message])
    } else if (type === 'bots.changed') {
      if (isRecord(data.bot)) this.row(chat, data.bot)
    } else if (type === 'bots.activity') {
      if (!data.chip) chat.writing.clear()
      this.each(chat, (listener) => listener.delta?.(type, data))
    } else if (type === 'voice.ask' || type === 'secrets.requests.changed') this.each(chat, (listener) => listener.delta?.(type, data))
    else if (type === 'bots.reply' && isReply(data)) {
      const turn = data.botMessageActivationId ?? ''
      if (data.text) chat.writing.set(turn, { ...data, added: false })
      else if (data.added) chat.writing.delete(turn)
      this.each(chat, (listener) => listener.delta?.(type, data))
    }
  }

  /** The bot's row from its chat: the usage it carries (`talk`) is told apart, and the row goes on without it. */
  private row(chat: OpenChat, bot: Record<string, unknown>): void {
    const { talk, ...row } = bot
    this.each(chat, (listener) => listener.row?.(row as unknown as BotFeedRow))
    this.each(chat, (listener) => listener.usage?.(talk))
  }

  /** The chats open here, which the total cap never takes. */
  private kept(): Array<{ node: NodeId; bot: string }> {
    return [...this.chats.values()].map((chat) => ({ node: chat.node, bot: chat.botId }))
  }

  private each(chat: OpenChat, call: (listener: RemoteBotChatListener) => void): void {
    for (const listener of [...chat.listeners]) {
      try {
        call(listener)
      } catch {
        // One window's failure does not keep the others from hearing.
      }
    }
  }

  private release(chat: OpenChat, listener: RemoteBotChatListener): void {
    chat.listeners.delete(listener)
    if (chat.listeners.size) return
    chat.reader?.close()
    if (this.chats.get(keyOf(chat.node, chat.botId)) === chat) this.chats.delete(keyOf(chat.node, chat.botId))
  }

  /** The bot list of `node` came: the chats open here of the bots on it are followed. */
  listed(node: NodeId): void {
    for (const chat of this.chats.values()) if (chat.node === node) this.follow(chat)
  }

  /**
   * The chats of `node` that are open here, or those of `botIds`, are followed no longer: this computer lost the bots
   * (`refused`) or Bridge is off here (`offline`). Whoever holds one hears it again once its bot is listed (`listed`).
   * The copies are the caller's to drop.
   */
  stop(node: NodeId, state: 'refused' | 'offline', botIds?: ReadonlySet<string>): void {
    for (const chat of this.chats.values()) {
      if (chat.node !== node || (botIds && !botIds.has(chat.botId)) || !chat.reader) continue
      chat.reader.close()
      chat.reader = undefined
      chat.writing.clear()
      this.each(chat, (listener) => listener.state?.(state))
    }
  }

  close(): void {
    for (const chat of this.chats.values()) chat.reader?.close()
    this.chats.clear()
  }
}
