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

/** Reply, beside the owner's bubble or on a Group's row, on hover. */
export function ReplyButton({ onReply, disabled }: { onReply(): void; disabled?: boolean }) {
  return (
    <button type="button" className="bot-reply-button" aria-label="Reply" title="Reply" onClick={onReply} disabled={disabled} data-reply-action>
      <Reply size={14} aria-hidden />
    </button>
  )
}

/** The small clock on a message that is on its way, in bot chats and Group channels. */
export function SendingIcon({ label = 'Sending' }: { label?: string }) {
  return <Clock size={10} strokeWidth={1.5} className="bot-bubble-sending" role="img" aria-label={label} />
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
