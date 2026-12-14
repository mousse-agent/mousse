import type { NodeId } from '../../../shared/net'
import { qualifyId } from '../../../shared/threadRef'
import type { RemoteBotChatListener, RemoteBotChats } from './RemoteBotChats'
import { qualifyBotResult, type BotIdsHere } from './botIds'
import { qualifyThreadLinks } from '../../../shared/bridge/routedIds'
import { readBotTalkRow, type BotTalkUsage, type BotTalkUsageEvent } from '../../../shared/bots/personal/talkUsage'

/** The events a window hears of a bot of another computer while it shows its chat, named as this computer names it. */
export type AttachedBotEvent = 'bots.message' | 'bots.changed' | 'bots.activity' | 'bots.reply' | 'bots.usage'

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export interface AttachedBotsOptions {
  chats: Pick<RemoteBotChats, 'open'>
  /** Whether the bot is listed here and its computer reached now, so its chat stream can be opened. */
  openable(node: NodeId, botId: string): boolean
  /** Hears when the listed bots change: a feed arrived, a computer came back or went. */
  onChange(listener: () => void): () => void
  /** Tells this computer's windows. */
  emit(type: AttachedBotEvent, data: Record<string, unknown>): void
  /** How this computer names the computers the bot's computer names (`qualifyBotResult`). */
  here?(node: string): BotIdsHere
}

interface Held {
  node: NodeId
  botId: string
  qualified: string
  /** The windows that show it now, by connection. */
  leases: Set<string>
  handle?: { close(): void }
  opening?: Promise<void>
  /** The usage its computer told last (`bots.usage`): undefined before any, null when that computer is too old to tell. */
  usage?: BotTalkUsage | null
  /** The revision of the bot's model rows it told with it, at Full (`BotTalkRow.rows`). */
  rows?: string
}

const keyOf = (node: NodeId, botId: string): string => `${node}\u0000${botId}`
/** How soon a chat whose stream ended is opened again, if it is still shown, listed and reached. */
const REOPEN_MS = 1_000

/**
 * The chats of other computers' bots that this computer's windows have in view. A bot's chat stream (`bridge.bot.open`,
 * through `RemoteBotChats`) is open while at least one window shows the chat, and closed when the last one lets go or
 * goes away, so the bot's computer sends it only while it is looked at. A chat that can't be opened now (its computer
 * is away, its feed has not listed it yet) keeps its windows' leases and opens when the listed bots change.
 */
export class AttachedBots {
  private readonly held = new Map<string, Held>()
  private readonly byLease = new Map<string, Set<string>>()
  private readonly offChange: () => void
  private closed = false

  constructor(private readonly options: AttachedBotsOptions) {
    this.offChange = options.onChange(() => this.reopen())
  }

  /** A window shows the chat of `botId` on `node`. Resolves once its stream is open, or can't be now. */
  async focus(lease: string, node: NodeId, botId: string): Promise<void> {
    if (this.closed) return
    const key = keyOf(node, botId)
    let held = this.held.get(key)
    if (!held) this.held.set(key, (held = { node, botId, qualified: qualifyId(node, botId), leases: new Set() }))
    held.leases.add(lease)
    let leased = this.byLease.get(lease)
    if (!leased) this.byLease.set(lease, (leased = new Set()))
    leased.add(key)
    // A window that shows a chat already open here hears the usage its stream told before.
    if (held.usage !== undefined) this.emitUsage(held)
    await this.open(held)
  }

  /** A window no longer shows it: the stream closes when no window does. */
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

  /** Whether window `lease` shows the chat of `botId` on `node` now, with its stream open. */
  shows(lease: string, node: NodeId, botId: string): boolean {
    const key = keyOf(node, botId)
    return !!this.byLease.get(lease)?.has(key) && !!this.held.get(key)?.handle
  }

  /** The chats in view, for the tests and the device screens. */
  state(): Array<{ node: NodeId; botId: string; windows: number; open: boolean }> {
    return [...this.held.values()].map((held) => ({ node: held.node, botId: held.botId, windows: held.leases.size, open: !!held.handle }))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.offChange()
    for (const held of this.held.values()) {
      const handle = held.handle
      held.handle = undefined
      handle?.close()
    }
    this.held.clear()
    this.byLease.clear()
  }

  private release(held: Held): void {
    if (held.leases.size) return
    this.held.delete(keyOf(held.node, held.botId))
    const handle = held.handle
    held.handle = undefined
    handle?.close()
  }

  /** Opens what windows show and is not open: the listed bots changed, so some may be reachable now. */
  private reopen(): void {
    for (const held of this.held.values()) if (!held.handle && !held.opening) void this.open(held)
  }

  private open(held: Held): Promise<void> {
    if (this.closed || held.handle || !held.leases.size) return Promise.resolve()
    if (held.opening) return held.opening
    if (!this.options.openable(held.node, held.botId)) return Promise.resolve()
    held.opening = this.options.chats
      .open(held.node, held.botId, this.listener(held))
      .then((handle) => {
        // Let go of meanwhile: the stream closes again at once.
        if (this.closed || !held.leases.size || this.held.get(keyOf(held.node, held.botId)) !== held) handle.close()
        else held.handle = handle
      })
      // Away, or lost: the lease stays, and the next change of the listed bots tries again if it is listed.
      .catch(() => undefined)
      .finally(() => {
        held.opening = undefined
      })
    return held.opening
  }

  private emitUsage(held: Held): void {
    this.options.emit('bots.usage', { botId: held.qualified, usage: held.usage ?? null, ...(held.rows ? { rows: held.rows } : {}) } satisfies BotTalkUsageEvent)
  }

  private listener(held: Held): RemoteBotChatListener {
    const { node, qualified } = held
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
      message: (message) => this.options.emit('bots.message', { botId: qualified, message: qualifyBotResult(node, message, this.options.here?.(node)) as Record<string, unknown> }),
      row: (bot) => this.options.emit('bots.changed', { botId: qualified, bot: qualifyBotResult(node, { ...bot, id: qualified }, this.options.here?.(node)) as Record<string, unknown> }),
      // The stream opened, or opened again: a window that shows the chat reads it again, for what came while it was shut.
      snapshot: () => this.options.emit('bots.changed', { botId: qualified, reread: true }),
      delta: (type, data) => {
        if (!isRecord(data)) return
        if (type === 'bots.activity') this.options.emit('bots.activity', { ...data, botId: qualified })
        // Its reply as it is written: only what the window shows of it, the bot named as this computer names it.
        else if (type === 'bots.reply' && data.botId === held.botId && typeof data.messageId === 'string' && typeof data.role === 'string' && typeof data.added === 'boolean')
          this.options.emit('bots.reply', {
            botId: qualified,
            messageId: data.messageId,
            ...(typeof data.botMessageActivationId === 'string' ? { botMessageActivationId: data.botMessageActivationId } : {}),
            role: data.role,
            ...(typeof data.kind === 'string' ? { kind: data.kind } : {}),
            // The bot's words as they are written: its plain thread links name threads of its computer (`botIds.ts`).
            ...(typeof data.text === 'string' ? { text: qualifyThreadLinks(data.text, node, this.options.here?.(node).names) } : {}),
            added: data.added,
            ...(typeof data.timestamp === 'string' ? { timestamp: data.timestamp } : {})
          })
      },
      // The stream ended; the windows' leases stay, and it opens again when the bot is listed and reached.
      ended: () => {
        held.handle = undefined
        if (this.closed || !held.leases.size) return
        const again = setTimeout(() => this.reopen(), REOPEN_MS)
        again.unref?.()
      }
    }
  }
}
