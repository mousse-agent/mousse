import { useEffect, useRef, useState, useSyncExternalStore, type FocusEvent, type PointerEvent } from 'react'
import { Clock, Pause, Play, X } from '../../lib/icons'
import { useBotsStore, watchBotDetail } from '../../stores/botsStore'
import { qualifyId } from '../../../shared/threadRef'
import type { BotReminderItem, BotRunItem } from '../../../shared/bots/personal/chat'
import { errorText } from '../../lib/errorText'
import { currentProfileBinding, isCurrentProfileBinding } from '../../lib/providerSnapshots'
import {
  automationRow, cancelGoing, cancelLater, cancelPending, cancelsVersion, cancelUndoing, COUNTDOWN_MS, reminderRow, rowKeyOf, rowTime, rowTimeSizes,
  subscribeCancels, undoCancel, type ReminderRowCard
} from './reminderRows'
import './botReminderRows.css'

/**
 * The reminders a bot set or listed, as rows under its reply (`automation` and `reminder` cards): an accent clock, the
 * reminder's words as written, and its time on the right ("Thu 9:00 PM", "Daily 9:00 AM"), counting down within the
 * hour. A dot at the end says it is on. Hover, keyboard focus or a tap swaps the dot for Pause (an automation) and
 * Cancel. Cancel acts at once (a reminder is cancelled, an automation paused, so neither goes off meanwhile) and says
 * "Cancelled … Undo" for a moment; then an automation is removed. One the owner made or snoozed shows with no buttons.
 * Nothing in a row changes its height: the words wrap in full, the time keeps one width, and the buttons always have
 * their place.
 */
export function BotReminderRows({ botId, cards }: { botId: string; cards: readonly ReminderRowCard[] }) {
  useEffect(() => watchBotDetail(botId), [botId])
  const detail = useBotsStore((s) => s.details[botId])
  // A bot of another computer set it up there: Pause names it as this computer names that computer's.
  const there = useBotsStore((s) => s.bots.find((bot) => bot.id === botId)?.lives?.node)
  useSyncExternalStore(subscribeCancels, cancelsVersion)
  // Before the bot's runs are read, a row shows its card as it is; a service that lists no reminders (an older one)
  // leaves a one-off reminder on.
  return <ul className="bot-reminder-rows" aria-label="Reminders">
    {cards.map((card) => <ReminderRowItem key={rowKeyOf(card)} botId={botId} card={card} runs={detail?.runs} reminders={detail?.reminders} loaded={Boolean(detail)} there={there} />)}
  </ul>
}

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

function ReminderRowItem({ botId, card, runs, reminders, loaded, there }: {
  botId: string; card: ReminderRowCard; runs: readonly BotRunItem[] | undefined; reminders: readonly BotReminderItem[] | undefined; loaded: boolean; there?: string
}) {
  const key = `${botId}\u0000${rowKeyOf(card)}`
  const rowAt = (at: number) => (card.type === 'automation' ? automationRow(card, runs, new Date(at)) : reminderRow(card, reminders, new Date(at)))
  // The clock only draws the row again (each second within the hour); the row reads the time as it is drawn.
  const now = Date.now()
  const row = rowAt(now)
  useRowClock(row.state === 'on' ? row.dueAt : undefined)
  const state = cancelGoing(key) ? 'gone' : row.state
  const shown = { ...row, state }
  const time = rowTime(shown, now)
  const sizes = rowTimeSizes(shown)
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

  const togglePause = () => {
    if (busy || card.type !== 'automation') return
    setBusy(true)
    setFailed(null)
    const jobId = there ? qualifyId(there, card.jobId) : card.jobId
    const scheduled = window.mousse.scheduled
    void (paused ? scheduled.resume(jobId) : scheduled.pause(jobId))
      .then(() => store().loadDetail(botId))
      .catch((cause: unknown) => setFailed(errorText(cause)))
      .finally(() => setBusy(false))
  }
  const cancel = () => {
    // The profile the window is on now: what is left to do after Undo's moment is done only while it still is, never in
    // a profile the window moved to meanwhile.
    const binding = currentProfileBinding()
    const here = () => isCurrentProfileBinding(binding)
    if (card.type === 'reminder') {
      cancelLater(key, {
        now: () => store().cancelReminder(botId, card.reminderId),
        undo: () => (here() ? store().restoreReminder(botId, card.reminderId) : Promise.resolve()),
        finish: () => Promise.resolve()
      })
      return
    }
    const scheduleId = row.scheduleId
    if (!scheduleId || !loaded) return
    const jobId = there ? qualifyId(there, card.jobId) : card.jobId
    const scheduled = window.mousse.scheduled
    // Paused at once, so it doesn't run while the row says "Cancelled"; one already paused stays as it is.
    const pausing = state === 'on'
    cancelLater(key, {
      now: () => (pausing ? scheduled.pause(jobId).then(() => store().loadDetail(botId)) : Promise.resolve()),
      undo: () => (pausing && here() ? scheduled.resume(jobId).then(() => store().loadDetail(botId)) : Promise.resolve()),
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

  return <li ref={item} className="bot-reminder-row" data-testid="bot-reminder-row" data-state={state} data-soon={time.soon || undefined} data-revealed={revealed || undefined}
    tabIndex={-1} onPointerDown={reveal} onBlur={hide} title={failed ?? undefined}>
    <span className="bot-reminder-icon" aria-hidden="true"><Clock size={14} /></span>
    <p className="bot-reminder-text">
      <span className="bot-reminder-title">{row.title}</span>
      {row.detail && <span className="bot-reminder-detail">{' · '}{row.detail}</span>}
    </p>
    <span className="bot-reminder-time">
      {/* Every text it may say, unseen, so the column keeps one width. */}
      {sizes.map((size) => <span key={size} className="bot-reminder-time-size" aria-hidden="true">{size}</span>)}
      <span className="bot-reminder-time-rest" aria-hidden={time.hover !== time.rest || undefined}>{time.rest}</span>
      {time.hover !== time.rest && <span className="bot-reminder-time-hover">{time.hover}</span>}
    </span>
    <span className="bot-reminder-end">
      {state === 'on' && <span className="bot-reminder-dot" aria-hidden="true" />}
      {live && <span className="bot-reminder-actions">
        {card.type === 'automation'
          ? <button type="button" className="bot-reminder-action" disabled={busy || !row.scheduleId} title={paused ? 'Resume' : 'Pause'} aria-label={`${paused ? 'Resume' : 'Pause'} ${row.title}`} onClick={togglePause}>
            {paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />}
          </button>
          : <span className="bot-reminder-action-slot" aria-hidden="true" />}
        {/* An automation's Cancel waits for its schedule, from the bot's runs. */}
        <button type="button" className="bot-reminder-action" disabled={undoing || (card.type === 'automation' && !row.scheduleId)} title="Cancel" aria-label={`Cancel ${row.title}`} onClick={cancel}>
          <X size={13} aria-hidden />
        </button>
      </span>}
    </span>
    {undoing && <div className="bot-reminder-undo" role="status">
      <span className="bot-reminder-undo-text">Cancelled <span className="bot-reminder-undo-name">{row.title}</span></span>
      <button ref={undo} type="button" className="bot-reminder-undo-button" disabled={cancelUndoing(key)} onClick={() => undoCancel(key)}>Undo</button>
    </div>}
  </li>
}
