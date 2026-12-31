import type { NodeId } from '../../../shared/net'
import type { BotReplyEvent } from '../../../shared/bots/personal/methods'
import type { BotEventType } from '../../../shared/bridge/refDeclarations'
import { qualifyId } from '../../../shared/threadRef'
import type { RemoteBotChatListener, RemoteBotChats } from './RemoteBotChats'
import { qualifyBotEvent, type BotIdsHere } from './botIds'
import { readBotTalkRow, type BotTalkUsage, type BotTalkUsageEvent } from '../../../shared/bots/personal/talkUsage'

/** The events a window hears of a bot of another computer while it shows its chat, named as this computer names it. */
export type AttachedBotEvent = BotEventType

export interface AttachedBotsOptions {
  chats: Pick<RemoteBotChats, 'open' | 'live' | 'writing'>
  /** Tells this computer's windows. */
  emit(type: AttachedBotEvent, data: Record<string, unknown>): void
  /** How this computer names the computers the bot's computer names (`qualifyBotResult`). */
  here?(): BotIdsHere
}

interface Held {
  node: NodeId
  botId: string
  qualified: string
  /** The windows that show it now, by connection. */
  leases: Set<string>
  chat?: { close(): void }
  /** The usage its computer told last (`bots.usage`): undefined before any, null when that computer is too old to tell. */
  usage?: BotTalkUsage | null
  /** The revision of the bot's model rows it told with it (`BotTalkRow.rows`). */
  rows?: string
}

const keyOf = (node: NodeId, botId: string): string => `${node}\u0000${botId}`

/**
 * The chats of other computers' bots that this computer's windows have in view. A bot's chat is followed (through
 * `RemoteBotChats`) while at least one window shows it, and let go when the last one does or goes away, so the bot's
 * computer sends it only while it is looked at.
 */
export class AttachedBots {
  private readonly held = new Map<string, Held>()
  private readonly byLease = new Map<string, Set<string>>()

  constructor(private readonly options: AttachedBotsOptions) {}

  /** A window shows the chat of `botId` on `node`. */
  focus(lease: string, node: NodeId, botId: string): void {
    const key = keyOf(node, botId)
    let held = this.held.get(key)
    if (!held) this.held.set(key, (held = { node, botId, qualified: qualifyId(node, botId), leases: new Set() }))
    held.leases.add(lease)
    let leased = this.byLease.get(lease)
    if (!leased) this.byLease.set(lease, (leased = new Set()))
    leased.add(key)
    if (!held.chat) {
      held.chat = this.options.chats.open(node, botId, this.listener(held))
      return
    }
    // A window that shows a chat already open here hears what was told before: the usage, and a reply being written.
    if (held.usage !== undefined) this.emitUsage(held)
    for (const reply of this.options.chats.writing(node, botId)) this.emitReply(held, reply)
  }

  /** A window no longer shows it: it is let go when no window does. */
  unfocus(lease: string, node: NodeId, botId: string): void {
    const key = keyOf(node, botId)
    const leased = this.byLease.get(lease)
    leased?.delete(key)
    if (leased && !leased.size) this.byLease.delete(lease)
    const held = this.held.get(key)
    if (!held) return
    held.leases.delete(lease)
    this.release(held)
  }

  /** The window is gone: every chat it showed is let go. */
  dropLeases(lease: string): void {
    const leased = this.byLease.get(lease)
    if (!leased) return
    this.byLease.delete(lease)
    for (const key of leased) {
      const held = this.held.get(key)
      if (!held) continue
      held.leases.delete(lease)
      this.release(held)
    }
  }

  /** Whether window `lease` shows the chat of `botId` on `node` as it is there now. */
  shows(lease: string, node: NodeId, botId: string): boolean {
    return !!this.byLease.get(lease)?.has(keyOf(node, botId)) && this.options.chats.live(node, botId)
  }

  /** The chats in view, for the tests and the device screens. */
  state(): Array<{ node: NodeId; botId: string; windows: number; open: boolean }> {
    return [...this.held.values()].map((held) => ({ node: held.node, botId: held.botId, windows: held.leases.size, open: this.options.chats.live(held.node, held.botId) }))
  }

  close(): void {
    for (const held of this.held.values()) held.chat?.close()
    this.held.clear()
    this.byLease.clear()
  }

  private release(held: Held): void {
    if (held.leases.size) return
    this.held.delete(keyOf(held.node, held.botId))
    held.chat?.close()
  }

  private emitUsage(held: Held): void {
    this.emitOf(held, 'bots.usage', { botId: held.botId, usage: held.usage ?? null, ...(held.rows ? { rows: held.rows } : {}) } satisfies BotTalkUsageEvent)
  }

  /** Tells the windows an event of `held`'s chat, its references named as its declaration says (`BOT_EVENT_REFS`). */
  private emitOf(held: Held, type: AttachedBotEvent, data: Record<string, unknown>): void {
    this.options.emit(type, qualifyBotEvent(type, data, { node: held.node, qualified: held.qualified, here: this.options.here?.() }))
  }

  /** Its reply as it is written: only what the window shows of it, the bot named as this computer names it. */
  private emitReply(held: Held, reply: BotReplyEvent): void {
    this.emitOf(held, 'bots.reply', {
      botId: held.botId,
      messageId: reply.messageId,
      ...(typeof reply.botMessageActivationId === 'string' ? { botMessageActivationId: reply.botMessageActivationId } : {}),
      role: reply.role,
      ...(typeof reply.kind === 'string' ? { kind: reply.kind } : {}),
      // The bot's words as they are written: its plain thread links name threads of its computer (`BOT_EVENT_REFS`).
      ...(typeof reply.text === 'string' ? { text: reply.text } : {}),
      added: reply.added,
      ...(typeof reply.timestamp === 'string' ? { timestamp: reply.timestamp } : {}),
      ...(typeof reply.answers === 'string' ? { answers: reply.answers } : {})
    })
  }

  private listener(held: Held): RemoteBotChatListener {
    const { botId } = held
    return {
      // Only what the header shows, checked; a computer from before it tells nothing, and the window says to update it.
      usage: (value) => {
        const told = value === undefined ? null : readBotTalkRow(value)
        if (told === undefined) return
        // The row goes again for anything about the bot: the windows hear the usage only when it changed.
        const usage = told?.usage ?? null
        if (held.usage !== undefined && JSON.stringify([held.usage, held.rows]) === JSON.stringify([usage, told?.rows])) return
        held.usage = usage
        held.rows = told?.rows
        this.emitUsage(held)
      },
      message: (message) => this.emitOf(held, 'bots.message', { botId, message }),
      row: (bot) => this.emitOf(held, 'bots.changed', { botId, bot }),
      // The whole chat came: a window that shows it reads it again, for what came while it was not followed.
      snapshot: () => {
        this.emitOf(held, 'bots.changed', { botId, reread: true })
        this.emitOf(held, 'secrets.requests.changed', { botId })
      },
      delta: (type, data) => {
        if (type === 'bots.activity' || type === 'voice.ask') this.emitOf(held, type, data as Record<string, unknown>)
        else if (type === 'secrets.requests.changed') this.emitOf(held, type, { botId })
        else if (type === 'bots.reply') this.emitReply(held, data as BotReplyEvent)
      }
    }
  }
}
