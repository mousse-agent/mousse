import type { BotAutomationCard, BotReminderCard } from '../../../shared/bots/personal/cards'
import type { BotChatCard, BotReminderItem, BotRunItem } from '../../../shared/bots/personal/chat'
import { clockText, dayOffset, humanCron, parseSimpleCron, WEEKDAY_NAMES, type BotScheduleWhen } from '../../../shared/scheduleLabel'

/**
 * The reminders of a bot's reply (`BotReminderRows`): the line that stands for them all ("3 reminders set"), and each
 * one's row, worked out from its card and the bot's live runs and reminders: its name, what the bot did to it, whether
 * it is on, paused or gone, and its time, the way a phone's alarm list says it ("Thu 9:00 PM", "Daily 9:00 AM").
 * Anything due within the hour counts down instead ("in 1:35", then "in 42s"). Pure: `now` and the locale come in.
 */

export type ReminderRowCard = BotAutomationCard | BotReminderCard

/** On; paused (an automation only); gone since (removed or cancelled); or said already (a one-off reminder). */
export type ReminderRowState = 'on' | 'paused' | 'gone' | 'done'

export interface ReminderRow {
  /** The automation's job or the reminder, unique in a bot's chat. */
  key: string
  /** Its name, emoji and all: its own, or the start of its words (`reminderName`). */
  title: string
  /** What it says or does beyond its name, in full. */
  detail?: string
  state: ReminderRowState
  /** When it next goes off (ms since epoch), while on. */
  dueAt?: number
  /** Its time at rest: "Thu 9:00 PM", "Daily 9:00 AM", "Every 30 min". */
  when: string
  /** An automation's schedule, which Cancel removes; absent for a one-off reminder, and until the bot's runs are read. */
  scheduleId?: string
  /**
   * Not the bot's to change from its reply: an automation the owner made in Automations, or a reminder the owner
   * snoozed. Its row shows it, with no Pause or Cancel.
   */
  readOnly?: true
}

/** Within this long of its time, a row counts down. */
export const COUNTDOWN_MS = 60 * 60_000

export const rowKeyOf = (card: ReminderRowCard): string => (card.type === 'automation' ? `automation:${card.jobId}` : `reminder:${card.reminderId}`)

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/** A clock time in the person's own format: "9:00 PM" or "21:00". */
const clockOf = (date: Date, locale?: string) => date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })

/** A moment as a reminder list says it: "Today 12:49 AM", "Tomorrow 9:00 AM", "Thu 9:00 PM", "14 Nov 9:00 AM". */
export function reminderAtText(at: number | string, now: Date, locale?: string): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  const clock = clockOf(date, locale)
  const offset = dayOffset(date, now)
  if (offset === 0) return `Today ${clock}`
  if (offset === 1) return `Tomorrow ${clock}`
  if (offset === -1) return `Yesterday ${clock}`
  if (offset > 1 && offset < 7) return `${date.toLocaleDateString(locale, { weekday: 'short' })} ${clock}`
  const day = date.toLocaleDateString(locale, { day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) })
  return `${day} ${clock}`
}

const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]
const sameDays = (days: number[], wanted: number[]) => days.length === wanted.length && days.every((day, index) => day === wanted[index])

function everyText(minutes: number, next: Date | undefined, locale?: string): string {
  if (minutes === 1440) return next ? `Daily ${clockOf(next, locale)}` : 'Daily'
  if (minutes > 1440 && minutes % 1440 === 0) return `Every ${minutes / 1440} days`
  if (minutes === 60) return 'Hourly'
  if (minutes > 60 && minutes % 60 === 0) return `Every ${minutes / 60} hours`
  return minutes === 1 ? 'Every minute' : `Every ${minutes} min`
}

/**
 * A repeating time in a few words: "Daily 9:00 AM", "Weekdays 8:30 AM", "Thu 9:00 PM", "Every 2 hours at :35". One that
 * repeats in no simple way says when it next goes off, else "Custom".
 */
export function scheduleWhenText(when: BotScheduleWhen | undefined, nextAt: string | undefined, now: Date, locale?: string): string | undefined {
  const next = nextAt && Number.isFinite(Date.parse(nextAt)) ? new Date(nextAt) : undefined
  if (when?.kind === 'interval') return everyText(when.minutes, next, locale)
  const cron = when?.kind === 'cron' ? parseSimpleCron(when.expr) : null
  if (when?.kind === 'cron' && (cron?.kind === 'minutes' || cron?.kind === 'hours')) return humanCron(when.expr, false, locale) ?? undefined
  if (cron?.kind === 'days') {
    const clock = clockText(cron.hour, cron.minute, locale)
    const days = cron.days
    if (days === 'all' || days.length === 7) return `Daily ${clock}`
    if (sameDays(days, [1, 2, 3, 4, 5])) return `Weekdays ${clock}`
    if (sameDays(days, [0, 6])) return `Weekends ${clock}`
    return `${WEEK_ORDER.filter((day) => days.includes(day)).map((day) => WEEKDAY_NAMES[day]!.slice(0, 3)).join(', ')} ${clock}`
  }
  if (next) return reminderAtText(next.getTime(), now, locale)
  return when ? 'Custom' : undefined
}

/** "in 35:12", "in 1:35", then "in 42s" in the last minute; "now" once it is due. */
export function countdownText(ms: number): string {
  if (ms <= 0) return 'now'
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 60) return `in ${seconds}s`
  return `in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** Whether `name` is only `words` cut short with an ellipsis, as an automation is named from its first line. */
function cutOf(name: string, words: string): boolean {
  if (!name.endsWith('…')) return false
  const start = name.slice(0, -1).trimEnd()
  return start.length > 0 && words.startsWith(start)
}

const MAX_NAME_CHARS = 60

/**
 * A short name from a reminder's words: their first sentence ("Plant check. Read garden.md, …" is "Plant check"), cut
 * at a word when that is long. A short word before a full stop ("Dr.", "e.g.") ends no sentence.
 */
export function reminderName(words: string): string {
  const text = oneLine(words)
  const sentence = /^.*?(?:[^\s.]{4,}\.|[!?])(?=\s)/u.exec(text)?.[0].replace(/\.$/, '') ?? text
  if (sentence.length <= MAX_NAME_CHARS) return sentence
  const cut = sentence.slice(0, MAX_NAME_CHARS - 1)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : undefined).replace(/[\s,;:\uD800-\uDBFF]+$/, '')}…`
}

/** A reminder's name, and the words it has beyond that: what follows a name they start with, all of them under a cut one. */
function named(title: string, words: string): { title: string; detail?: string } {
  const all = words.trim()
  const detail = all.startsWith(title) ? all.slice(title.length).replace(/^[\s.]+/, '') : oneLine(all) === title ? '' : all
  return detail ? { title, detail } : { title }
}

/** An automation's words: its own name, or one from what it says or does when it was named from that, then all of it. */
export function automationWords(name: string, says: string | undefined, does: string | undefined): { title: string; detail?: string } {
  const own = oneLine(name)
  const words = says ?? does ?? ''
  const line = oneLine(words)
  if (!line) return named(reminderName(own), own)
  return named(line === own || cutOf(own, line) ? reminderName(line) : own, words)
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

// -- What the bot did -------------------------------------------------------------------------------------------------

/** What the bot did to a reminder in its reply. `changed`: it removed one and set one of the same name, its only way to. */
export type ReminderChange = 'set' | 'changed' | 'removed'

export interface ReminderEntry {
  card: ReminderRowCard
  /** Absent: the bot only listed it. */
  change?: ReminderChange
  /** What it was before it changed. */
  was?: ReminderRowCard
}

export const isReminderCard = (card: BotChatCard): card is ReminderRowCard => card.type === 'automation' || card.type === 'reminder'

const nameOf = (card: ReminderRowCard) => (card.type === 'automation' ? automationWords(card.name, card.say, undefined).title : reminderName(card.text)).toLowerCase()

/** The reminders a reply shows: those it set or changed, those it removed, then those it only listed. */
export function reminderEntries(cards: readonly BotChatCard[] | undefined): ReminderEntry[] {
  const all = (cards ?? []).filter(isReminderCard)
  const removed = all.filter((card) => card.did === 'removed')
  const set = all.filter((card) => card.did === 'set').map((card): ReminderEntry => {
    const at = removed.findIndex((gone) => nameOf(gone) === nameOf(card))
    return at < 0 ? { card, change: 'set' } : { card, change: 'changed', was: removed.splice(at, 1)[0]! }
  })
  return [...set, ...removed.map((card): ReminderEntry => ({ card, change: 'removed' })), ...all.filter((card) => !card.did).map((card) => ({ card }))]
}

/** All of them in a few words: "3 reminders set", "1 reminder removed", "5 reminder changes", or "4 reminders" it only listed. */
export function reminderSummary(entries: readonly ReminderEntry[]): string {
  const changes = entries.flatMap((entry) => entry.change ?? [])
  const count = changes.length || entries.length
  if (new Set(changes).size > 1) return `${count} reminder changes`
  return [count, count === 1 ? 'reminder' : 'reminders', ...changes.slice(0, 1)].join(' ')
}

/** Whether rows say what was done to each: not when the line above them says it of all. */
export const saysEachChange = (entries: readonly ReminderEntry[]): boolean => new Set(entries.map((entry) => entry.change)).size > 1

/** What was done to a reminder, before its time: "Set", "Removed", or "Was Daily 8:00, now" when its time changed. */
export function changeText({ change, was }: ReminderEntry, row: ReminderRow, each: boolean, now: Date, locale?: string): string | undefined {
  // One that is gone since says only that.
  if (!change || (row.state === 'gone' && change !== 'removed')) return undefined
  const before = was && rowOf(was, undefined, undefined, now, locale).when
  if (before && before !== row.when) return `Was ${before}, now`
  return each ? capital(change) : undefined
}

export function rowOf(card: ReminderRowCard, runs: readonly BotRunItem[] | undefined, reminders: readonly BotReminderItem[] | undefined, now: Date, locale?: string): ReminderRow {
  return card.type === 'automation' ? automationRow(card, runs, now, locale) : reminderRow(card, reminders, now, locale)
}

/**
 * An automation's row: from its run in About while the bot's runs are read (`runs`), paused or gone as they say; from
 * the card alone before then, and once it is removed (its words and time).
 */
export function automationRow(card: BotAutomationCard, runs: readonly BotRunItem[] | undefined, now: Date, locale?: string): ReminderRow {
  const run = runs?.find((entry) => entry.jobId === card.jobId)
  const says = run?.say ?? card.say
  const { title, detail } = automationWords(run?.name ?? card.name, says, run?.instructions ?? run?.does ?? card.does)
  const due = run?.nextAt && !run.paused ? Date.parse(run.nextAt) : NaN
  const when = scheduleWhenText(run ? run.when : card.when, run?.nextAt, now, locale) ?? (card.time ? capital(card.time) : '')
  return {
    key: rowKeyOf(card),
    title,
    ...(detail ? { detail } : {}),
    state: card.did === 'removed' || (runs !== undefined && !run) ? 'gone' : run?.paused ? 'paused' : 'on',
    ...(Number.isFinite(due) ? { dueAt: due } : {}),
    when,
    ...(run ? { scheduleId: run.id } : {}),
    ...(run?.createdBy === 'owner' ? { readOnly: true as const } : {})
  }
}

/**
 * A one-off reminder's row: on while the bot's reminders list it (`reminders`), else said already (its time has passed)
 * or cancelled. On while the reminders are not read yet (`undefined`).
 */
export function reminderRow(card: BotReminderCard, reminders: readonly BotReminderItem[] | undefined, now: Date, locale?: string): ReminderRow {
  const waiting = reminders?.find((entry) => entry.id === card.reminderId)
  const dueAt = Date.parse(waiting?.dueAt ?? card.dueAt)
  const state: ReminderRowState = card.did === 'removed' ? 'gone' : waiting || reminders === undefined ? 'on' : dueAt <= now.getTime() ? 'done' : 'gone'
  return {
    key: rowKeyOf(card),
    ...named(reminderName(waiting?.text ?? card.text), waiting?.text ?? card.text),
    state,
    ...(state === 'on' && Number.isFinite(dueAt) ? { dueAt } : {}),
    when: Number.isFinite(dueAt) ? reminderAtText(dueAt, now, locale) : '',
    ...(waiting?.snoozed || waiting?.wake !== undefined ? { readOnly: true as const } : {})
  }
}

/**
 * What a row's time says at rest and while the pointer is on it, and whether it is counting down. One the bot removed
 * (`removed`) says the time it had; one gone since says so.
 */
export function rowTime(row: ReminderRow, now: number, removed = false, locale?: string): { rest: string; hover: string; soon: boolean } {
  if (removed) return { rest: row.when, hover: row.when, soon: false }
  if (row.state === 'paused') return { rest: 'paused', hover: row.when, soon: false }
  if (row.state === 'gone') return { rest: row.key.startsWith('reminder:') ? 'cancelled' : 'removed', hover: row.when, soon: false }
  if (row.state === 'on' && row.dueAt !== undefined && row.dueAt - now <= COUNTDOWN_MS) {
    return { rest: countdownText(row.dueAt - now), hover: reminderAtText(row.dueAt, new Date(now), locale), soon: true }
  }
  return { rest: row.when, hover: row.when, soon: false }
}

/**
 * Every text the time of a row with buttons may say, so it keeps one width whatever it says (a countdown ticking, a
 * pause, the time it goes off), and the buttons beside it stay under the pointer. The same set on or paused: the time it
 * goes off is measured by the widest it can be today, since a paused row has none.
 */
export function rowTimeSizes(row: ReminderRow, locale?: string): string[] {
  if (row.state === 'gone' || row.state === 'done') return []
  return [...new Set([row.when, ...[10, 12, 22].map((hour) => `Today ${clockText(hour, 58, locale)}`), 'in 59:59', 'paused'].filter(Boolean))]
}

// -- Cancel, with Undo ------------------------------------------------------------------------------------------------

/** How long "Cancelled … Undo" shows. */
export const UNDO_MS = 5_000

/**
 * What Cancel does on the service: `now` at once (a reminder is cancelled, an automation paused, so neither goes off
 * while the row says "Cancelled"; when it rejects, nothing was cancelled), `undo` to put that back, and `finish` once Undo is gone (an automation is removed).
 */
export interface CancelSteps {
  now(): Promise<unknown>
  undo(): Promise<unknown>
  finish(): Promise<unknown>
}

const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; done: Promise<unknown>; steps: CancelSteps }>()
/** Undo pressed, and on its way to the service. */
const undoing = new Set<string>()
/** Finishing: shown as gone until the bot's runs or reminders say so too. */
const going = new Set<string>()
const listeners = new Set<() => void>()
let version = 0
const changed = () => { version += 1; for (const listener of listeners) listener() }
/** What `now` came to when it was refused. */
const NOT_CANCELLED = Symbol('not cancelled')
const settled = (step: () => Promise<unknown>) => step().catch(() => undefined)

/**
 * Cancels a reminder: its `now` step at once, then "Cancelled … Undo" for `UNDO_MS`, then its `finish` step. `key`
 * names it in a bot's chat (its bot and row key): every row showing it shows the Undo line. Kept outside the row, so it
 * still finishes when the row scrolls out of the chat's window.
 */
export function cancelLater(key: string, steps: CancelSteps, ms = UNDO_MS): void {
  if (pending.has(key) || going.has(key)) return
  const done = steps.now().catch(() => {
    // Not cancelled after all: the row is as it was, and its `now` step says why.
    const entry = pending.get(key)
    if (entry) clearTimeout(entry.timer)
    pending.delete(key)
    changed()
    return NOT_CANCELLED
  })
  pending.set(key, {
    done,
    steps,
    timer: setTimeout(() => {
      if (undoing.has(key)) return
      pending.delete(key)
      going.add(key)
      changed()
      void done.then((result) => (result === NOT_CANCELLED ? undefined : settled(steps.finish))).finally(() => { going.delete(key); changed() })
    }, ms)
  })
  changed()
}

/** Undo: puts back what Cancel did, once that reached the service. The line stays until Undo has too. */
export function undoCancel(key: string): void {
  const entry = pending.get(key)
  if (!entry || undoing.has(key)) return
  clearTimeout(entry.timer)
  undoing.add(key)
  changed()
  void entry.done.then((result) => (result === NOT_CANCELLED ? undefined : settled(entry.steps.undo))).finally(() => { pending.delete(key); undoing.delete(key); changed() })
}

export const cancelPending = (key: string) => pending.has(key)
export const cancelUndoing = (key: string) => undoing.has(key)
export const cancelGoing = (key: string) => going.has(key)
export function subscribeCancels(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export const cancelsVersion = () => version

/** Drops every pending cancel without finishing it (tests). */
export function resetCancels(): void {
  for (const { timer } of pending.values()) clearTimeout(timer)
  pending.clear()
  undoing.clear()
  going.clear()
  changed()
}
