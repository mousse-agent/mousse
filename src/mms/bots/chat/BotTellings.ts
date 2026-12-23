import { randomUUID } from 'node:crypto'
import type { BotAttention, BotTelling } from '../../../shared/bots/personal/telling'
import type { BotStore, BotMessageRow } from '../store/BotStore'
import type { BotChatProjection } from './projection'
import { botNotificationBody } from '../../../shared/bots/personal/notification'
import { TellingSounds, tellingOf } from './tellingPresentation'

/** Durable rows, transient banner presentation. Restarts reset sound counters. */
export class BotTellings {
  private readonly retryAt = new Map<string, number>()
  private windows = 0
  private closedThrough = 0
  private readonly banners = new Map<string, BotMessageRow[]>()
  private fold: { id: string; until: number; rows: BotMessageRow[] } | undefined
  /**
   * A bot this computer muted or hid (`bot-marks.json`) tells nothing: its due rows are marked told without a word, so
   * unmuting it later never brings them back. Asked only for rows that are due.
   */
  private quiet: (botId: string) => boolean = () => false
  constructor(private readonly store: BotStore, private readonly chat: BotChatProjection,
    private readonly name: (id: string) => string, private readonly emit: (event: BotTelling) => void,
    private readonly retryMs = 60_000,
    /** Shared with the other computers' bots' notifications (`RemoteBotTellings`). */
    readonly sounds = new TellingSounds()) {}

  /** Which bots this computer keeps quiet: muted or hidden here. */
  setQuiet(quiet: (botId: string) => boolean): void { this.quiet = quiet }
  private isQuiet(botId: string): boolean {
    try { return this.quiet(botId) } catch { return false }
  }

  attach(windows: number): void {
    if (windows && !this.windows) this.closedThrough = Number(this.store.get(`SELECT MAX(seq) AS seq FROM bot_messages
      WHERE tell IS NOT NULL AND tell != 'later' AND told_at IS NULL`)?.seq ?? 0)
    this.windows = windows
  }
  read(): void {
    for (const [id, rows] of this.banners) {
      if (rows.some(r => this.unread(r))) continue
      const now = Date.parse(this.store.now())
      if (rows.some(r => (this.retryAt.get(r.botId) ?? 0) > now)) continue
      this.attempt(rows, now, () => {
        this.emit({ id, rows: [], title: '', body: '', kind: 'completed', sound: false })
        this.banners.delete(id)
      })
    }
  }
  next(botId?: string): number | undefined {
    if (!this.windows) return undefined
    const rows = this.store.all(`SELECT bot_id, MIN(tell_at) AS at FROM bot_messages
      WHERE tell IS NOT NULL AND tell != 'later' AND told_at IS NULL${botId ? ' AND bot_id = ?' : ''} GROUP BY bot_id`, ...(botId ? [botId] : []))
    const times = rows.map(row => Math.max(Date.parse(String(row.at)), this.retryAt.get(String(row.bot_id)) ?? 0))
    return times.length ? Math.min(...times) : undefined
  }
  private attempt(rows: BotMessageRow[], now: number, run: () => void): boolean {
    try {
      run()
      for (const row of rows) this.retryAt.delete(row.botId)
      return true
    } catch {
      for (const row of rows) this.retryAt.set(row.botId, now + this.retryMs)
      return false
    }
  }

  /**
   * The bot's messages past `readSeq` that asked to be told now or soon and still want the owner, newest first, at most
   * `limit`: what another device's notification of the bot follows, withdrawn once one leaves this list.
   */
  attention(botId: string, readSeq: number, limit = 20): BotAttention[] {
    const ids = this.store.all(`SELECT id FROM bot_messages WHERE bot_id = ? AND seq > ? AND tell IN ('now', 'soon') ORDER BY seq DESC LIMIT ?`, botId, readSeq, limit)
    const open: BotAttention[] = []
    for (const { id } of ids) {
      const row = this.store.message(String(id))
      if (!row || !this.unread(row)) continue
      const message = this.chat.toMessage(row)
      const told = this.chat.outsideChat(botId, message)
      open.push({ id: row.id, seq: row.seq, tell: row.tell as 'now' | 'soon', ...(told === message ? {} : { words: botNotificationBody(told) }) })
    }
    return open
  }

  private unread(row: BotMessageRow): boolean {
    const bot = this.store.registry(row.botId)
    if (!bot || bot.deletedAt || row.seq <= bot.readSeq) return false
    const live = this.store.message(row.id)
    if (!live) return false
    const message = this.chat.toMessage(live)
    // A reply that asks several questions still needs the owner while any of them is open.
    const questions = message.questions ?? (message.question ? [message.question] : [])
    return (!message.action || message.action.status === 'open') && (!message.ask || message.ask.status === 'open') && (!questions.length || questions.some((question) => question.status === 'open'))
  }
  release(now: number): void {
    // Later rows expire after a day, even when no window is attached.
    try {
      const cutoff = new Date(now - 86_400_000).toISOString()
      this.store.run(`UPDATE bot_messages INDEXED BY bot_messages_tell_due SET told_at = ?
        WHERE tell IS NOT NULL AND told_at IS NULL AND tell = 'later' AND at <= ?`, new Date(now).toISOString(), cutoff)
    } catch { /* The next upkeep pass retries expiration; it never arms the due timer. */ }
    if (!this.windows) return
    for (const [id, rows] of this.banners) if (rows.every(r => now - Date.parse(r.at) > 86_400_000)) this.banners.delete(id)
    const ids = this.store.all(`SELECT id FROM bot_messages INDEXED BY bot_messages_tell_due WHERE tell IS NOT NULL AND tell != 'later' AND told_at IS NULL AND tell_at <= ? ORDER BY seq`, new Date(now).toISOString())
    const due: BotMessageRow[] = []
    for (const { id } of ids) {
      const row = this.store.message(String(id))!
      if ((this.retryAt.get(row.botId) ?? 0) > now) continue
      if (!this.unread(row) || row.seq <= this.closedThrough && now - Date.parse(row.at) > 86_400_000 || this.isQuiet(row.botId)) { this.attempt([row], now, () => this.told(row, now)); continue }
      due.push(row)
    }
    // Only project later rows if this release can count them in a fold.
    if (due.some(r => r.tell === 'soon') || due.some(r => r.seq <= this.closedThrough)) {
      for (const { id } of this.store.all(`SELECT id FROM bot_messages INDEXED BY bot_messages_tell_due
        WHERE tell IS NOT NULL AND tell = 'later' AND told_at IS NULL AND tell_at <= ? ORDER BY seq`, new Date(now).toISOString())) {
        const row = this.store.message(String(id))!
        if ((this.retryAt.get(row.botId) ?? 0) > now) continue
        if (this.isQuiet(row.botId)) this.attempt([row], now, () => this.told(row, now))
        else due.push(row)
      }
    }
    const closed = due.filter(r => r.seq <= this.closedThrough && r.tell !== 'later')
    if (closed.length) {
      closed.push(...due.filter(r => r.tell === 'later' && r.seq <= this.closedThrough))
      if (!this.attempt(closed, now, () => this.releaseBacklog(closed, now))) {
        for (const bot of new Set(closed.map(r => r.botId))) {
          const rows = closed.filter(r => r.botId === bot)
          if (rows.some(r => r.tell !== 'later')) this.attempt(rows, now, () => this.releaseBacklog(rows, now))
        }
      }
    }
    const closedIds = new Set(closed.map(r => r.id))
    const live = due.filter(r => !closedIds.has(r.id))
    for (const row of live.filter(r => r.tell === 'now')) {
      this.attempt([row], now, () => { this.announce([row], true); this.told(row, now) })
    }
    const rest = live.filter(r => r.tell !== 'now')
    if (!rest.some(r => r.tell === 'soon')) return
    for (const bot of new Set(rest.filter(r => r.tell === 'soon').map(r => r.botId))) {
      const rows = rest.filter(r => r.botId === bot || r.tell === 'later' && !this.store.message(r.id)?.toldAt && (this.retryAt.get(r.botId) ?? 0) <= now)
      const previous = this.fold
      if (!this.attempt(rows, now, () => {
        // Updates that come while the owner is away join one notification: the open one takes them while any of its
        // updates is still unread, however long that is (docs/plans/bot-one-person.md, "The bot notices you").
        const base = previous && (previous.until >= now || previous.rows.some((r) => this.unread(r))) ? previous : { id: `bt_${randomUUID()}`, until: now + 120_000, rows: [] }
        this.fold = { ...base, rows: [...base.rows.filter(r => this.unread(r) && !this.isQuiet(r.botId) && (this.retryAt.get(r.botId) ?? 0) <= now), ...rows] }
        const sound = this.sounds.soundFor([bot], now)
        this.announce(this.fold.rows, sound, this.fold.id)
        for (const row of rows) this.told(row, now)
      })) this.fold = previous
    }
  }
  /** What came while Mousse was closed is released as one silent fold. */
  releaseBacklog(rows: BotMessageRow[], now: number): void {
    this.announce(rows, false, `bt_${randomUUID()}`, 'While Mousse was closed')
    for (const row of rows) this.told(row, now)
  }

  private told(row: BotMessageRow, now: number): void {
    this.store.run('UPDATE bot_messages SET told_at = ? WHERE id = ? AND told_at IS NULL', new Date(now).toISOString(), row.id)
  }
  private announce(rows: BotMessageRow[], sound: boolean, id = `bt_${randomUUID()}`, closed: false | string = false): void {
    rows = rows.map(r => this.store.message(r.id)!).filter(Boolean)
    const items = rows.map(row => {
      const action = this.chat.isActionMessage(row)
      const heading = () => {
        const message = this.chat.outsideChat(row.botId, this.chat.toMessage(row))
        return { message, asks: Boolean(action || message.action || message.ask || message.question) }
      }
      return { botId: row.botId, name: this.name(row.botId), messageId: row.id, seq: row.seq, tell: row.tell!, heading,
        needsYou: Boolean(row.askId || row.questionId || row.error || action) }
    })
    this.emit(tellingOf(id, items, sound, closed))
    this.banners.set(id, rows)
  }
}
