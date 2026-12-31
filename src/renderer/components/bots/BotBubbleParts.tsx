import { useEffect, type RefObject } from 'react'
import { ChevronRight, Clock, Reply } from '../../lib/icons'
import { formatDurationLong, formatSpanShort, formatWorkedFor } from '../../utils/responseTimeline'
import { botGroupTime } from './messageGroups'

/** The line above the first message of a day: "Today", "Yesterday", "3 Nov". */
export function DayLine({ day }: { day: string }) {
  return (
    <div className="bot-day" role="separator" aria-label={day}>
      <span>{day}</span>
    </div>
  )
}

/** Reply, beside a bubble on hover. A double-click on the message presses it (`replyOnDoubleClick`). */
export function ReplyButton({ onReply, disabled }: { onReply(): void; disabled?: boolean }) {
  return (
    <button type="button" className="bot-reply-button" aria-label="Reply" title="Reply" onClick={onReply} disabled={disabled} data-reply-action>
      <Reply size={14} aria-hidden />
    </button>
  )
}

/** The small clock on a message that is on its way, in bot chats and Group channels. */
export function SendingIcon() {
  return <Clock size={10} strokeWidth={1.5} className="bot-bubble-sending" role="img" aria-label="Sending" />
}

/** The time in a bubble's corner; while the message is on its way, a small clock beside it, as in a messaging app. */
export function BubbleTime({
  at,
  label,
  pending = false
}: {
  at: string
  label?: string
  pending?: boolean
}) {
  const formatted = botGroupTime(at)
  if (!formatted && !label && !pending) return null
  return (
    <time className="bot-bubble-time" dateTime={at}>
      {label}
      {formatted}
      {pending && <SendingIcon />}
    </time>
  )
}

/**
 * "Worked for 32s ›", as under a thread's prompt: the steps of the reply's work fold behind it. `brief`, in a bot's
 * chat, shows only "32s", with the chevron while it is hovered, has keyboard focus or is open; its name stays "Worked
 * for 32s".
 */
export function WorkedToggle({ ms, open, brief, onToggle }: { ms?: number; open: boolean; brief?: boolean; onToggle(): void }) {
  const label = ms === undefined ? 'Steps' : formatWorkedFor(ms)
  return (
    <button
      type="button"
      className="bot-worked"
      data-brief={brief || undefined}
      aria-label={label}
      aria-expanded={open}
      title={ms === undefined ? 'What I did' : `Worked for ${formatDurationLong(ms)}`}
      onClick={onToggle}
    >
      {brief && ms !== undefined ? formatSpanShort(ms) : label}
      <ChevronRight size={13} className="bot-worked-chevron" data-open={open || undefined} aria-hidden />
    </button>
  )
}

/**
 * A reply's tools hang off its bubble's right edge. Beside a bubble too wide for them (a table, long words in a narrow
 * chat) they move into the bubble's lower right corner instead, marked `data-inside`: there they sit on the bubble's
 * own fill and its time steps aside while they show (bots.css), so the two are never drawn over each other; a Steps
 * button there keeps its place, the tools left of it. Measured by their contents, which sit where they will show even
 * while the box is still folded (its fold or open can lag the pointer by a frame). With its steps open under the time,
 * they stay beside the time (`data-foot`), never over a step.
 */
export function clampBotTools(element: HTMLElement) {
  const lane = element.closest('.chat-transcript')
  if (!lane || !lane.clientWidth) return
  element.style.removeProperty('--bot-tools-shift')
  delete element.dataset.inside
  delete element.dataset.foot
  const bubble = element.parentElement?.querySelector(':scope > .bot-bubble')
  const steps = bubble?.querySelector<HTMLElement>(':scope > .bot-steps-fold')
  if (bubble && steps) {
    // Where the bubble ended before they opened.
    element.style.setProperty('--bot-tools-foot', `${steps.offsetTop + parseFloat(getComputedStyle(bubble).paddingBottom)}px`)
    element.dataset.foot = ''
  }
  const boxes = Array.from(element.children, (child) => child.getBoundingClientRect())
  const right = Math.max(...boxes.map((box) => box.right))
  if (!Number.isFinite(right)) return
  const edge = lane.getBoundingClientRect().left + lane.clientWidth - 8
  if (right <= edge) return
  // Inside the bubble's corner, clear of its rounded edge; never past the transcript's edge either.
  let target = bubble ? Math.min(edge, bubble.getBoundingClientRect().right - 8) : edge
  // A reply's Steps button sits in that corner when it has no time beside it: the tools then sit left of it, so it stays
  // in sight and in reach.
  const worked = bubble?.querySelector(':scope > .bot-bubble-foot > .bot-worked')?.getBoundingClientRect()
  const width = right - Math.min(...boxes.map((box) => box.left))
  if (worked && worked.right > target - width - 4) target = Math.min(target, worked.left - 8)
  element.style.setProperty('--bot-tools-shift', `${-Math.ceil(right - target)}px`)
  element.dataset.inside = ''
}

/**
 * Tools left open while the transcript changes width (the pointer still on the reply, the focus in them, the emoji grid
 * open, a reply read aloud) move again, so they never hang past it. Hidden tools take no width and are skipped. They
 * move in the next frame: moving them inside the observer's callback changes the layout it is reporting.
 */
export function useReclampOpenTools(transcript: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const lane = transcript.current
    if (!lane || typeof ResizeObserver === 'undefined') return
    let width = lane.clientWidth
    let pending = 0
    const observer = new ResizeObserver(() => {
      if (lane.clientWidth === width || pending) return
      pending = requestAnimationFrame(() => {
        pending = 0
        width = lane.clientWidth
        const open = Array.from(lane.querySelectorAll<HTMLElement>('.bot-message-tools')).filter((tools) => tools.getBoundingClientRect().width > 0)
        open.forEach(clampBotTools)
      })
    })
    observer.observe(lane)
    return () => { observer.disconnect(); cancelAnimationFrame(pending) }
  }, [transcript])
}
