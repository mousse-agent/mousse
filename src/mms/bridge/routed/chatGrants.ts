import { randomUUID } from 'node:crypto'
import type { NodeId } from '../../../shared/net'
import { CHAT_GRANT_IDLE_MS, CHAT_GRANT_MAX_MS, type BotChatGrantEnd, type BotChatGrantView, type BotOfferRecipient } from '../../../shared/bots/personal/offers'

/**
 * The chat grants of this computer ("Allow for this chat", issue #2490 stage 2): for one bot of another computer, the
 * bots of this computer that bot's offers may be sent to without a Send, while the window that opened the grant shows
 * that chat. Kept in memory alone, so a restart ends every one.
 *
 * A grant covers only the offers of a turn started by a message that window sent while it was open: each such message
 * gets a run token of its own (`issueRun`), which the bot's computer stamps on the turn's offers; an offer is the grant's
 * only when its token is one of the grant's (`holds`). A grant ends once, for one reason, and never opens again: a new
 * one needs a new click, and a token of an ended grant is held by none.
 */

export interface ChatGrant {
  node: NodeId
  botId: string
  /** The window that opened it (its connection id). */
  window: string
  recipients: readonly string[]
  /** The run tokens of the messages its window sent while it was open. */
  runs: Set<string>
  openedAt: number
  /** The last message from its window (what the bot does under it never keeps it open). */
  activeAt: number
  /** Its own hold on the chat's stream, to hear when that ends or comes back anew. */
  stream?: { close(): void }
}

export interface ChatGrantsOptions {
  now(): number
  /** A grant opened or ended: windows read it again. */
  changed(node: NodeId, botId: string): void
  /** A grant ended: the offers made under it that were not sent are expired (the caller tells the bot's computer). */
  ended?(grant: ChatGrant, reason: BotChatGrantEnd): void
  idleMs?: number
  maxMs?: number
}

const keyOf = (node: NodeId, botId: string): string => `${node}\u0000${botId}`

export class ChatGrants {
  private readonly open = new Map<string, ChatGrant>()
  /** Why the last grant of each chat ended, for its windows to say. */
  private readonly lastEnd = new Map<string, BotChatGrantEnd>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly endCounts = new Map<string, number>()
  private readonly idleMs: number
  private readonly maxMs: number

  constructor(private readonly options: ChatGrantsOptions) {
    this.idleMs = options.idleMs ?? CHAT_GRANT_IDLE_MS
    this.maxMs = options.maxMs ?? CHAT_GRANT_MAX_MS
  }

  get(node: NodeId, botId: string): ChatGrant | undefined {
    return this.current(keyOf(node, botId))
  }

  all(): ChatGrant[] {
    return [...this.open.keys()].map((key) => this.current(key)).filter((grant): grant is ChatGrant => grant !== undefined)
  }

  /**
   * How many grants of the chat have ended while this computer runs: a caller that waited on something reads it before
   * and after, and a change means an end (End access among them) came in between, which wins.
   */
  ends(node: NodeId, botId: string): number {
    return this.endCounts.get(keyOf(node, botId)) ?? 0
  }

  /**
   * The chat's open grant, read at its time: one past its end is ended here and now, so nothing is sent under it
   * between its deadline and its timer (a busy event loop runs that late).
   */
  private current(key: string): ChatGrant | undefined {
    const grant = this.open.get(key)
    if (!grant) return undefined
    const due = this.deadline(grant)
    if (due.at > this.options.now()) return grant
    this.finish(grant, due.reason, true)
    return undefined
  }

  /**
   * Opens a grant (the caller checked everything first). The same window allowing the chat again (other bots) takes
   * the place of its grant, with the tokens it issued: a turn under way keeps its offers. Another window's ends first.
   */
  start(input: { node: NodeId; botId: string; window: string; recipients: readonly string[]; stream?: { close(): void } }): ChatGrant {
    const key = keyOf(input.node, input.botId)
    const before = this.current(key)
    const runs = before?.window === input.window ? before.runs : new Set<string>()
    if (before) this.finish(before, 'ended', before.window !== input.window)
    const now = this.options.now()
    const grant: ChatGrant = { node: input.node, botId: input.botId, window: input.window, recipients: [...input.recipients], runs, openedAt: now, activeAt: now, ...(input.stream ? { stream: input.stream } : {}) }
    this.open.set(key, grant)
    this.lastEnd.delete(key)
    this.arm(grant)
    this.options.changed(grant.node, grant.botId)
    return grant
  }

  /** Ends the chat's grant, if one is open, for `reason`. */
  end(node: NodeId, botId: string, reason: BotChatGrantEnd): boolean {
    const grant = this.current(keyOf(node, botId))
    if (!grant) return false
    this.finish(grant, reason, true)
    return true
  }

  /** Ends every grant `match` names, for `reason`. */
  endWhere(match: (grant: ChatGrant) => boolean, reason: BotChatGrantEnd): number {
    let ended = 0
    for (const grant of this.all()) {
      if (!match(grant)) continue
      this.finish(grant, reason, true)
      ended += 1
    }
    return ended
  }

  /**
   * A token for a message window `window` sends to the chat now, kept with the chat's grant: only when that window
   * opened it. Undefined otherwise (no grant, or another window's), and the message then carries none.
   */
  issueRun(node: NodeId, botId: string, window: string): string | undefined {
    const grant = this.current(keyOf(node, botId))
    if (!grant || grant.window !== window) return undefined
    const run = randomUUID()
    grant.runs.add(run)
    this.touch(grant)
    return run
  }

  /** The grant `run` was issued under, while it is open; undefined for a token of none, or of one that ended. */
  holds(node: NodeId, botId: string, run: string | undefined): ChatGrant | undefined {
    if (!run) return undefined
    const grant = this.current(keyOf(node, botId))
    return grant?.runs.has(run) ? grant : undefined
  }

  /** Its window sent a message: its idle time starts again, and windows read its new end. */
  touch(grant: ChatGrant): void {
    if (this.current(keyOf(grant.node, grant.botId)) !== grant) return
    grant.activeAt = this.options.now()
    this.arm(grant)
    this.options.changed(grant.node, grant.botId)
  }

  /** The chat's grant as window `window` sees it, with the names of its bots from `names`. */
  view(node: NodeId, botId: string, window: string | undefined, names: (botId: string) => BotOfferRecipient | undefined): BotChatGrantView {
    const grant = this.current(keyOf(node, botId))
    if (!grant) {
      const ended = this.lastEnd.get(keyOf(node, botId))
      return { active: false, recipients: [], ...(ended ? { ended } : {}) }
    }
    return {
      active: true,
      ...(window !== undefined && window === grant.window ? { mine: true as const } : {}),
      recipients: grant.recipients.map((id) => names(id) ?? { botId: id, name: 'a bot' }),
      openedAt: new Date(grant.openedAt).toISOString(),
      endsAt: new Date(this.deadline(grant).at).toISOString()
    }
  }

  /** Every grant ends without telling anyone (this computer's Bridge is going away). */
  close(): void {
    for (const grant of [...this.open.values()]) this.finish(grant, 'closed', false)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private deadline(grant: ChatGrant): { at: number; reason: BotChatGrantEnd } {
    const idle = grant.activeAt + this.idleMs
    const hard = grant.openedAt + this.maxMs
    return idle < hard ? { at: idle, reason: 'idle' } : { at: hard, reason: 'expired' }
  }

  private arm(grant: ChatGrant): void {
    const key = keyOf(grant.node, grant.botId)
    const before = this.timers.get(key)
    if (before) clearTimeout(before)
    const { at } = this.deadline(grant)
    const timer = setTimeout(() => {
      if (this.open.get(key) !== grant) return
      const due = this.deadline(grant)
      if (due.at <= this.options.now()) this.finish(grant, due.reason, true)
      else this.arm(grant)
    }, Math.max(0, at - this.options.now()))
    timer.unref?.()
    this.timers.set(key, timer)
  }

  private finish(grant: ChatGrant, reason: BotChatGrantEnd, tell: boolean): void {
    const key = keyOf(grant.node, grant.botId)
    if (this.open.get(key) !== grant) return
    this.open.delete(key)
    this.lastEnd.set(key, reason)
    this.endCounts.set(key, (this.endCounts.get(key) ?? 0) + 1)
    const timer = this.timers.get(key)
    if (timer) clearTimeout(timer)
    this.timers.delete(key)
    const stream = grant.stream
    grant.stream = undefined
    try {
      stream?.close()
    } catch {
      // Its hold on the stream is let go whatever happens.
    }
    if (!tell) return
    try {
      this.options.ended?.(grant, reason)
    } finally {
      this.options.changed(grant.node, grant.botId)
    }
  }
}
