import { useEffect, useId, useRef, useState, useSyncExternalStore, type FocusEvent, type PointerEvent, type RefObject } from 'react'
import { ChevronDown, Clock, Pause, Play, X } from '../../lib/icons'
import { useBotsStore, watchBotDetail } from '../../stores/botsStore'
import type { BotReminderItem, BotRunItem } from '../../../shared/bots/personal/chat'
import { errorText } from '../../lib/errorText'
import { currentProfileBinding, isCurrentProfileBinding } from '../../lib/providerSnapshots'
import { BotStepsFold } from './BotStepsFold'
import {
  cancelGoing, cancelLater, cancelPending, cancelsVersion, cancelUndoing, changeText, COUNTDOWN_MS, reminderSummary, rowKeyOf, rowOf, rowTime, rowTimeSizes,
  saysEachChange, subscribeCancels, undoCancel, type ReminderEntry
} from './reminderRows'
import './botReminderRows.css'

/** "◷ 3 reminders set ⌄", on a reply's last line beside its time: opens the reminders under it (`BotReminderRows`). */
export function BotRemindersToggle({ entries, open, onToggle }: { entries: readonly ReminderEntry[]; open: boolean; onToggle(): void }) {
  return <button type="button" className="bot-reminders-toggle" aria-expanded={open} onClick={onToggle}>
    <Clock size={12} aria-hidden />
    {reminderSummary(entries)}
    <ChevronDown size={12} className="bot-reminders-chevron" data-open={open || undefined} aria-hidden />
  </button>
}

/**
 * The reminders a bot set, changed, removed or listed in a reply, opened from its last line: each one's name and its
 * time ("Thu 9:00 PM", "Daily 9:00 AM"), counting down within the hour, with what the bot did to it when it did not do
 * the same to all. A name opens all its words. Hover, keyboard focus or a tap shows Pause (an automation) and Cancel.
 * Cancel acts at once (a reminder is cancelled, an automation paused, so neither goes off meanwhile) and says
 * "Cancelled … Undo" for a moment; then an automation is removed. One the owner made or snoozed shows with no buttons.
 * The time keeps one width and the buttons always have their place, so nothing moves under the pointer. A refusal says
 * why on a line of its own, under the name. `bubble` and `onMove` are the fold's (`BotStepsFold`).
 */
export function BotReminderRows({ botId, entries, ...fold }: { botId: string; entries: readonly ReminderEntry[] } & FoldProps) {
  useEffect(() => watchBotDetail(botId), [botId])
  const detail = useBotsStore((s) => s.details[botId])
  useSyncExternalStore(subscribeCancels, cancelsVersion)
  // Before the bot's runs are read, a row shows its card as it is.
  const each = saysEachChange(entries)
  return <ul className="bot-reminder-rows" aria-label="Reminders">
    {entries.map((entry) => <ReminderRowItem key={rowKeyOf(entry.card)} botId={botId} entry={entry} each={each} runs={detail?.runs} reminders={detail?.reminders} {...fold} />)}
  </ul>
}

interface FoldProps { bubble: RefObject<HTMLElement | null>; onMove(moving: boolean): void }

/** Draws the row again each second while `dueAt` is within the hour, and once when it comes within the hour. */
function useRowClock(dueAt: number | undefined): void {
  const [, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (dueAt === undefined) return
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      const at = Date.now()
      setNow(at)
      const left = dueAt - at
      if (left <= 0) return
      // On the second the countdown changes; otherwise when it comes within the hour (at most a day ahead at a time).
      const wait = left <= COUNTDOWN_MS ? ((left % 1000) || 1000) + 5 : Math.min(left - COUNTDOWN_MS + 5, 86_400_000)
      timer = setTimeout(tick, wait)
    }
    tick()
    return () => clearTimeout(timer)
  }, [dueAt])
}

function ReminderRowItem({ botId, entry, each, runs, reminders, bubble, onMove }: {
  botId: string; entry: ReminderEntry; each: boolean; runs: readonly BotRunItem[] | undefined; reminders: readonly BotReminderItem[] | undefined
} & FoldProps) {
  const { card } = entry
  const key = `${botId}\u0000${rowKeyOf(card)}`
  // The clock only draws the row again (each second within the hour); the row reads the time as it is drawn.
  const now = Date.now()
  const row = rowOf(card, runs, reminders, new Date(now))
  useRowClock(row.state === 'on' ? row.dueAt : undefined)
  const state = cancelGoing(key) ? 'gone' : row.state
  const shown = { ...row, state }
  const time = rowTime(shown, now, entry.change === 'removed')
  const change = changeText(entry, shown, each, new Date(now))
  const [open, setOpen] = useState(false)
  const timeId = useId()
  const undoing = cancelPending(key)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  // A tap shows the buttons, as the pointer does; they go once the focus leaves the row.
  const [revealed, setRevealed] = useState(false)
  const paused = state === 'paused'
  // Its buttons: while it is on or paused, and the bot's own (not the owner's, `readOnly`).
  const live = (state === 'on' || state === 'paused') && !row.readOnly
  const store = useBotsStore.getState
  // Cancel pressed from the keyboard hands the focus to Undo, as its button hides under the line.
  const item = useRef<HTMLLIElement>(null)
  const undo = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (undoing && item.current?.contains(document.activeElement)) undo.current?.focus({ preventScroll: true })
  }, [undoing])

  /** A step of the row's own; when it is refused, the row says why. */
  const saying = (step: Promise<unknown>) => step.catch((cause: unknown) => { setFailed(errorText(cause)); throw cause })
  const togglePause = () => {
    if (busy || !row.scheduleId) return
    setBusy(true)
    setFailed(null)
    void saying(store().setSchedulePaused(botId, row.scheduleId, !paused)).catch(() => undefined).finally(() => setBusy(false))
  }
  const cancel = () => {
    setFailed(null)
    // The profile the window is on now: what is left to do after Undo's moment is done only while it still is, never in
    // a profile the window moved to meanwhile.
    const binding = currentProfileBinding()
    const here = () => isCurrentProfileBinding(binding)
    if (card.type === 'reminder') {
      cancelLater(key, {
        now: () => store().cancelReminder(botId, card.reminderId).then((cancelled) => { if (!cancelled) throw new Error('not cancelled') }),
        undo: () => (here() ? saying(store().restoreReminder(botId, card.reminderId)) : Promise.resolve()),
        finish: () => Promise.resolve()
      })
      return
    }
    const scheduleId = row.scheduleId
    if (!scheduleId) return
    // Paused at once, so it doesn't run while the row says "Cancelled"; one already paused stays as it is.
    const pausing = state === 'on'
    cancelLater(key, {
      now: () => (pausing ? saying(store().setSchedulePaused(botId, scheduleId, true)) : Promise.resolve()),
      undo: () => (pausing && here() ? saying(store().setSchedulePaused(botId, scheduleId, false)) : Promise.resolve()),
      finish: () => (here() ? store().removeSchedule(botId, scheduleId) : Promise.resolve())
    })
  }
  const reveal = (event: PointerEvent<HTMLLIElement>) => {
    if (event.pointerType !== 'touch' || !live) return
    setRevealed(true)
    event.currentTarget.focus({ preventScroll: true })
  }
  const hide = (event: FocusEvent<HTMLLIElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setRevealed(false)
  }

  return <li ref={item} className="bot-reminder-row" data-testid="bot-reminder-row" data-state={state} data-soon={time.soon || undefined} data-revealed={revealed || undefined} data-undoing={undoing || undefined}
    tabIndex={-1} onPointerDown={reveal} onBlur={hide}>
    <div className="bot-reminder-line">
      {row.detail
        // Its press takes the whole line, but for the buttons (botReminderRows.css).
        ? <button type="button" className="bot-reminder-name" aria-expanded={open} aria-describedby={`${timeId}-change ${timeId}`} onClick={() => setOpen((was) => !was)}>
          {row.title}<ChevronDown size={12} className="bot-reminders-chevron" data-open={open || undefined} aria-hidden />
        </button>
        : <span className="bot-reminder-name">{row.title}</span>}
      {live && <span className="bot-reminder-actions">
        {card.type === 'automation' && <button type="button" className="bot-reminder-action" disabled={busy || !row.scheduleId} title={paused ? 'Resume' : 'Pause'} aria-label={`${paused ? 'Resume' : 'Pause'} ${row.title}`} onClick={togglePause}>
          {paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />}
        </button>}
        {/* An automation's Cancel waits for its schedule, from the bot's runs. */}
        <button type="button" className="bot-reminder-action" disabled={undoing || (card.type === 'automation' && !row.scheduleId)} title="Cancel" aria-label={`Cancel ${row.title}`} onClick={cancel}>
          <X size={13} aria-hidden />
        </button>
      </span>}
      {change && <span id={`${timeId}-change`} className="bot-reminder-change">{change}</span>}
      <span id={timeId} className="bot-reminder-time">
        {/* Every text it may say, unseen, so it keeps one width. */}
        {rowTimeSizes(shown).map((size) => <span key={size} className="bot-reminder-time-size" aria-hidden="true">{size}</span>)}
        <span className="bot-reminder-time-rest" aria-hidden={time.hover !== time.rest || undefined}>{time.rest}</span>
        {time.hover !== time.rest && <span className="bot-reminder-time-hover">{time.hover}</span>}
      </span>
      {undoing && <div className="bot-reminder-undo" role="status">
        <span className="bot-reminder-undo-text">Cancelled <span className="bot-reminder-undo-name">{row.title}</span></span>
        <button ref={undo} type="button" className="bot-reminder-undo-button" disabled={cancelUndoing(key)} onClick={() => undoCancel(key)}>Undo</button>
      </div>}
    </div>
    {failed && <p className="bot-reminder-failed" role="alert">{failed}</p>}
    {row.detail && <BotStepsFold open={open} bubble={bubble} onMove={onMove}><p className="bot-reminder-detail">{row.detail}</p></BotStepsFold>}
  </li>
}
