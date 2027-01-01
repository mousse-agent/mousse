import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Plus, Smile } from '../../lib/icons'
import { EmojiGrid, moveFocus, useDismiss } from './BotEmoji'

/**
 * The owner's reaction on a bot's message, as in a messenger: six quick emoji and "+" for the composer's grid, on top of
 * the message's menu (`BotMessageMenu`), or behind "Add reaction" on a Group's row. The reaction shows as a badge on the
 * bubble's corner. One per message: another replaces it, and the same one again (or the badge) removes it. It never
 * starts a turn (`bots.chat.react`).
 */

/** The six quick reactions. */
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'] as const

/** What picking `emoji` sets: it, or nothing when it is the reaction already there. */
export const toggled = (current: string | undefined, emoji: string): string | null => (current === emoji ? null : emoji)

/** The six quick emoji and "+". */
function QuickReactions({ role = 'menu', current, several, onPick, onMore, className = '' }: { role?: 'menu' | 'group'; current: readonly string[]; several?: boolean; onPick(emoji: string): void; onMore(): void; className?: string }) {
  return <div className={`bot-emoji-grid bot-react-quick-grid ${className}`} role={role} aria-label="Reactions" onKeyDown={(event) => moveFocus(event, QUICK_REACTIONS.length + 1)}>
    {QUICK_REACTIONS.map((emoji) => <button key={emoji} type="button" role={several ? 'menuitemcheckbox' : 'menuitemradio'} aria-checked={current.includes(emoji)} data-chosen={current.includes(emoji) || undefined}
      aria-label={current.includes(emoji) ? `Remove your reaction ${emoji}` : `React ${emoji}`} title={current.includes(emoji) ? 'Remove your reaction' : undefined} onClick={() => onPick(emoji)}>{emoji}</button>)}
    <button type="button" role="menuitem" className="bot-react-more" aria-label="More reactions" title="More reactions" onClick={onMore}>
      <Plus size={14} aria-hidden />
    </button>
  </div>
}

/** The reactions on top of a message's menu; "+" puts every emoji in their place. */
export function MenuReactions({ current, onPick }: { current: readonly string[]; onPick(emoji: string): void }) {
  const [all, setAll] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (all) (root.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? root.current?.querySelector('button'))?.focus() }, [all])
  return <div ref={root}>
    {all ? <EmojiGrid role="group" label="Reactions" chosen={current} onPick={onPick} /> : <QuickReactions role="group" current={current} onPick={onPick} onMore={() => setAll(true)} />}
  </div>
}

/** "Add reaction" on a Group's row, on hover or focus; it opens the quick reactions, and their "+" every emoji. */
export function BotReactionBar({ label = 'Add reaction', current, onPick, onPicked }: {
  label?: string
  /** This person's reactions there. */
  current: readonly string[]
  onPick(emoji: string): void
  /** After a pick: the message hides the bar and takes the focus back, so nothing holds the bar open. */
  onPicked?(): void
}) {
  // Closed, the six quick reactions, or every emoji.
  const [open, setOpen] = useState<false | 'quick' | 'all'>(false)
  const root = useRef<HTMLDivElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => setOpen(false), [])
  const refocus = useCallback(() => add.current?.focus(), [])
  useDismiss(open !== false, close, root, refocus)
  // Opened (or widened to every emoji): it moves left as far as needed to stay inside the transcript, goes over the
  // button where there is no room under it, and the focus goes to the reaction there now, else the first, so arrows and
  // Enter work.
  useLayoutEffect(() => {
    const menu = open ? root.current?.querySelector<HTMLElement>('[role="menu"]') : null
    if (!menu) return
    const lane = menu.closest('.chat-transcript')
    if (lane?.clientWidth) {
      const box = menu.getBoundingClientRect()
      const { left, top, bottom } = lane.getBoundingClientRect()
      menu.dataset.side = box.bottom > bottom && root.current!.getBoundingClientRect().top - box.height - 8 > top ? 'top' : 'bottom'
      const over = box.right - (left + lane.clientWidth - 8)
      if (over > 0) menu.style.translate = `${-Math.ceil(Math.min(over, Math.max(0, box.left - left - 8)))}px 0`
    }
    ;(menu.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? menu.querySelector<HTMLButtonElement>('button'))?.focus()
  }, [open])
  const pick = (emoji: string) => {
    setOpen(false)
    onPick(emoji)
    onPicked?.()
  }
  return <div className={`bot-react-bar${open ? ' is-open' : ''}`} ref={root} role="toolbar" aria-label="React to this message">
    <button ref={add} type="button" className="bot-react-add" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open !== false}
      onClick={() => setOpen((was) => (was ? false : 'quick'))}>
      <Smile size={14} aria-hidden />
    </button>
    {open === 'quick' && <QuickReactions current={current} several onPick={pick} onMore={() => setOpen('all')} className="bot-react-grid" />}
    {open === 'all' && <EmojiGrid label="Reactions" chosen={current} several onPick={pick} className="bot-react-grid" />}
  </div>
}

/** The owner's reaction on the bubble's corner; pressing it removes it. */
export function BotReactionBadge({ emoji, onRemove }: { emoji: string; onRemove(): void }) {
  return <button type="button" className="bot-reaction is-mine" aria-label={`Your reaction ${emoji}. Remove it`} title="Remove your reaction" onClick={onRemove}>{emoji}</button>
}
