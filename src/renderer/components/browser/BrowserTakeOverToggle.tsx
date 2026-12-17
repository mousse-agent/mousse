import { Pause, Play } from '../../lib/icons'

/**
 * The one take-over control of every browser view, play/pause style: Pause while the agent has the page (a press takes
 * it over), Play while the person has it (a press hands it straight back). Its name stays "Take over" and `aria-pressed`
 * says whether the person has it; the tooltip says what a press does now. Both icons are one size, so nothing moves.
 */
export function BrowserTakeOverToggle({ held, busy, user, waiting, title, size = 16, onToggle }: {
  /** The person has the page (taken over, using it, or handed it by the agent). */
  held: boolean
  /** A take over or hand back is on its way. */
  busy: boolean
  /** Who has it otherwise, in a sentence's middle ("the agent", a bot's name). */
  user: string
  /** The agent waits for the page back: the Play icon pulses. */
  waiting?: boolean
  /** The tooltip, when the view says more than who has it. */
  title?: string
  size?: number
  onToggle(): void
}) {
  const Icon = held ? Play : Pause
  return (
    <button type="button" className={`browser-toolbar-btn browser-take-over${held && waiting ? ' is-waiting' : ''}`}
      aria-label="Take over" aria-pressed={held} title={title ?? (held ? `Hand back to ${user}` : `Take over from ${user}`)}
      disabled={busy} onClick={onToggle}>
      <Icon size={size} aria-hidden="true" />
    </button>
  )
}
