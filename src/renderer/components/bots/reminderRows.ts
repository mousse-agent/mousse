import type { BotAutomationCard, BotReminderCard } from '../../../shared/bots/personal/cards'
import type { BotReminderItem, BotRunItem } from '../../../shared/bots/personal/chat'
import { clockText, dayOffset, parseSimpleCron, WEEKDAY_NAMES, type BotScheduleWhen } from '../../../shared/scheduleLabel'

/**
 * A reminder row under a bot's reply (`BotReminderRows`), worked out from its card and the bot's live runs and reminders:
 * its words, whether it is on, paused or gone, and its time, the way a phone's alarm list says it ("Thu 9:00 PM",
 * "Daily 9:00 AM"). Anything due within the hour counts down instead ("in 1:35", then "in 42s"). Pure: `now` and the
 * locale come in.
 */

export type ReminderRowCard = BotAutomationCard | BotReminderCard

/** On; paused (an automation only); gone since (removed or cancelled); or said already (a one-off reminder). */
export type ReminderRowState = 'on' | 'paused' | 'gone' | 'done'

export interface ReminderRow {
  /** The automation's job or the reminder, unique in a bot's chat. */
  key: string
  /** Its name as written, emoji and all; a name that is only its words cut short is those words in full. */
  title: string
  /** What it says or does, when that is more than its name. */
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
 * A repeating time in a few words: "Daily 9:00 AM", "Weekdays 8:30 AM", "Thu 9:00 PM", "Every 30 min". One that
 * repeats in no simple way says when it next goes off, else "Custom".
 */
export function scheduleWhenText(when: BotScheduleWhen | undefined, nextAt: string | undefined, now: Date, locale?: string): string | undefined {
  const next = nextAt && Number.isFinite(Date.parse(nextAt)) ? new Date(nextAt) : undefined
  if (when?.kind === 'interval') return everyText(when.minutes, next, locale)
  const cron = when?.kind === 'cron' ? parseSimpleCron(when.expr) : null
  if (cron?.kind === 'minutes') return everyText(cron.every, next, locale)
  if (cron?.kind === 'hours') return everyText(cron.every * 60, next, locale)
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

/** An automation's words: its name, then what it says or does when that is more than the name. Never the same twice. */
export function automationWords(name: string, says: string | undefined, does: string | undefined): { title: string; detail?: string } {
  const title = oneLine(name)
  const words = says !== undefined ? oneLine(says) : does !== undefined ? oneLine(does) : ''
  if (!words || words === title) return { title }
  if (cutOf(title, words)) return { title: words }
  return { title, detail: words }
}

/** The longest time an older card's label may give a row: anything longer is not a time. */
const MAX_TIME_CHARS = 40

/**
 * An older card's label ('Says “Take your pills” · every day · 09:00') as its line and its time, where they can be told
 * apart: a label cut before its time (a long line, `keptCardOf`) gives neither, rather than words in the time column.
 */
export function splitLabel(label: string): { says?: string; time?: string } {
  const bounded = (time: string) => (time && time.length <= MAX_TIME_CHARS ? { time } : {})
  if (!label.startsWith('Says “')) return bounded(label)
  const end = label.lastIndexOf('” · ')
  if (end < 0) return {}
  return { says: label.slice('Says “'.length, end), ...bounded(label.slice(end + '” · '.length)) }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * An automation's row: from its run in About while the bot's runs are read (`runs`), paused or gone as they say; from
 * the card alone before then (its said line and time, or as far as an older card's label tells them).
 */
export function automationRow(card: BotAutomationCard, runs: readonly BotRunItem[] | undefined, now: Date, locale?: string): ReminderRow {
  const run = runs?.find((entry) => entry.jobId === card.jobId)
  const older = card.say === undefined && card.time === undefined ? splitLabel(card.label) : {}
  const says = run?.say ?? card.say ?? older.says
  const { title, detail } = automationWords(run?.name ?? card.name, says, says !== undefined ? undefined : run?.does)
  const due = run?.nextAt && !run.paused ? Date.parse(run.nextAt) : NaN
  const time = card.time ?? older.time
  const when = scheduleWhenText(run?.when, run?.nextAt, now, locale) ?? (time ? capital(time) : '')
  return {
    key: rowKeyOf(card),
    title,
    ...(detail ? { detail } : {}),
    state: runs !== undefined && !run ? 'gone' : run?.paused ? 'paused' : 'on',
    ...(Number.isFinite(due) ? { dueAt: due } : {}),
    when,
    ...(run ? { scheduleId: run.id } : {}),
    ...(run?.createdBy === 'owner' ? { readOnly: true as const } : {})
  }
}

/**
 * A one-off reminder's row: on while the bot's reminders list it (`reminders`), else said already (its time has passed)
 * or cancelled. A service that lists none (`undefined`) leaves it on.
 */
export function reminderRow(card: BotReminderCard, reminders: readonly BotReminderItem[] | undefined, now: Date, locale?: string): ReminderRow {
  const waiting = reminders?.find((entry) => entry.id === card.reminderId)
  const dueAt = Date.parse(waiting?.dueAt ?? card.dueAt)
  const state: ReminderRowState = waiting || reminders === undefined ? 'on' : dueAt <= now.getTime() ? 'done' : 'gone'
  return {
    key: rowKeyOf(card),
    title: oneLine(waiting?.text ?? card.text),
    state,
    ...(state === 'on' && Number.isFinite(dueAt) ? { dueAt } : {}),
    when: Number.isFinite(dueAt) ? reminderAtText(dueAt, now, locale) : '',
    ...(waiting?.snoozed || waiting?.wake !== undefined ? { readOnly: true as const } : {})
  }
}

/** What a row's time says at rest and while the pointer is on it, and whether it is counting down. */
export function rowTime(row: ReminderRow, now: number, locale?: string): { rest: string; hover: string; soon: boolean } {
  if (row.state === 'paused') return { rest: 'paused', hover: row.when, soon: false }
  if (row.state === 'gone') return { rest: row.key.startsWith('reminder:') ? 'cancelled' : 'removed', hover: row.when, soon: false }
  if (row.state === 'on' && row.dueAt !== undefined && row.dueAt - now <= COUNTDOWN_MS) {
    return { rest: countdownText(row.dueAt - now), hover: reminderAtText(row.dueAt, new Date(now), locale), soon: true }
  }
  return { rest: row.when, hover: row.when, soon: false }
}

/**
 * Every text a row's time may say, so its column keeps one width whatever it says (a countdown ticking, a pause, the
 * time it goes off): the row's words never wrap differently, and the row never changes height. The same set in every
 * state: the time it goes off is measured by the widest it can be within the hour, since a paused row has none.
 */
export function rowTimeSizes(row: ReminderRow, locale?: string): string[] {
  const soon = [clockText(10, 58, locale), clockText(12, 58, locale), clockText(22, 58, locale)].flatMap((clock) => [`Today ${clock}`, `Tomorrow ${clock}`])
  return [...new Set([row.when, ...soon, 'in 59:59', 'paused', 'removed', 'cancelled'].filter(Boolean))]
}

// -- Cancel, with Undo ------------------------------------------------------------------------------------------------

/** How long "Cancelled … Undo" shows. */
export const UNDO_MS = 5_000

/**
 * What Cancel does on the service: `now` at once (a reminder is cancelled, an automation paused, so neither goes off
 * while the row says "Cancelled"), `undo` to put that back, and `finish` once Undo is gone (an automation is removed).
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
const settled = (step: () => Promise<unknown>) => step().catch(() => undefined)

/**
 * Cancels a reminder: its `now` step at once, then "Cancelled … Undo" for `UNDO_MS`, then its `finish` step. `key`
 * names it in a bot's chat (its bot and row key): every row showing it shows the Undo line. Kept outside the row, so it
 * still finishes when the row scrolls out of the chat's window.
 */
export function cancelLater(key: string, steps: CancelSteps, ms = UNDO_MS): void {
  if (pending.has(key) || going.has(key)) return
  const done = settled(steps.now)
  pending.set(key, {
    done,
    steps,
    timer: setTimeout(() => {
      if (undoing.has(key)) return
      pending.delete(key)
      going.add(key)
      changed()
      void done.then(() => settled(steps.finish)).finally(() => { going.delete(key); changed() })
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
  void entry.done.then(() => settled(entry.steps.undo)).finally(() => { pending.delete(key); undoing.delete(key); changed() })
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
