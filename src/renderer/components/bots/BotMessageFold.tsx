import { useCallback, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronDown } from '../../lib/icons'
import { useRevealFoldOnFind, useTallEnoughToFold } from '../../chat/components/agent-elements/message-fold'
import { botTranscriptScroll } from './useBotTranscriptScroll'

/** Clamped rendered height (px) for a collapsed long message in a bot chat (~14 lines). */
export const BOT_MESSAGE_FOLD_HEIGHT = 320
/**
 * Minimum rendered height (px) before a bot-chat message collapses: at least ~3 lines hidden so "Show more" always
 * saves meaningful space instead of hiding a single line behind the button.
 */
export const BOT_MESSAGE_FOLD_THRESHOLD = 384

/** Space kept above a message brought back into view after collapsing it from below. */
const COLLAPSE_LANDING_MARGIN = 16

export interface BotMessageFoldProps {
  /** Stable id of the message (used when notifying the parent of expand/collapse changes). */
  id: string
  /** Content text/key used to re-measure when a message's content changes. */
  measureKey: string
  /** External expanded state so expansion survives re-renders, streaming updates, and transcript windowing. */
  expanded?: boolean
  /** Callback to persist expand/collapse state in the chat view. */
  onToggle?(id: string, expanded: boolean): void
  /** While true (e.g. a live streaming reply), never fold. */
  disabled?: boolean
  /** Optional footer content (e.g. bubble timestamp) aligned beside the toggle when foldable, or rendered directly after when not. */
  foot?: ReactNode
  children: ReactNode
}

/**
 * Clamps a tall message body in a bot chat to `BOT_MESSAGE_FOLD_HEIGHT` with a bottom mask fade and a "Show more" /
 * "Show less" toggle. Measures the unclamped inner content via `ResizeObserver` (and image load events) so markdown,
 * code blocks, tables, and late-loading images all refold accurately at any window width.
 */
export function BotMessageFold({ id, measureKey, expanded: controlled, onToggle, disabled = false, foot, children }: BotMessageFoldProps) {
  const [localExpanded, setLocalExpanded] = useState(false)
  const expanded = controlled ?? localExpanded
  const bodyRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const bodyId = useId()

  const foldable = useTallEnoughToFold(innerRef, measureKey, BOT_MESSAGE_FOLD_HEIGHT, BOT_MESSAGE_FOLD_THRESHOLD, disabled)
  const folded = foldable && !expanded

  const setExpanded = useCallback((next: boolean) => {
    if (onToggle) onToggle(id, next)
    else setLocalExpanded(next)
  }, [id, onToggle])

  const reveal = useCallback(() => setExpanded(true), [setExpanded])
  useRevealFoldOnFind(bodyRef, folded, reveal)

  const toggle = () => {
    const next = !expanded
    // In a bot chat its scroll controller keeps the reader's place as the message opens, and brings a message folded
    // from below back into view (useBotTranscriptScroll.ts).
    const target = bodyRef.current?.closest<HTMLElement>('article') ?? bodyRef.current
    const scroll = botTranscriptScroll(target?.closest('.chat-transcript'))
    if (scroll && target) {
      if (next) scroll.holdPlace()
      else scroll.foldAt(target)
    }
    setExpanded(next)
    if (next || scroll) return
    // Collapsing a long message after reading past its top brings the message back into view.
    requestAnimationFrame(() => {
      const target = bodyRef.current?.closest<HTMLElement>('article') ?? bodyRef.current
      const lane = target?.closest<HTMLElement>('.chat-transcript')
      if (!target || !lane) return
      const above = lane.getBoundingClientRect().top - target.getBoundingClientRect().top
      if (above > 0) lane.scrollTop -= above + COLLAPSE_LANDING_MARGIN
    })
  }

  const toggleButton = foldable && <button type="button" className="bot-message-fold-toggle" aria-expanded={expanded} aria-controls={bodyId} onClick={toggle}>
    <span>{expanded ? 'Show less' : 'Show more'}</span>
    <ChevronDown size={13} className="bot-message-fold-chevron" data-open={expanded || undefined} aria-hidden />
  </button>

  return <>
    <div ref={bodyRef} id={bodyId} className={folded ? 'bot-message-fold-body is-folded' : 'bot-message-fold-body'}>
      <div ref={innerRef} className="bot-message-fold-inner">{children}</div>
    </div>
    {toggleButton && foot ? <div className="bot-message-fold-foot">{toggleButton}{foot}</div> : <>{toggleButton}{foot}</>}
  </>
}
