import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, MessageSquare, Reply, Stop, VolumeHigh } from '../lib/icons'
import { COMPOSER_QUOTE_EVENT, type ComposerQuoteDetail } from '../lib/composerQuotes'
import { COMPOSER_REVIEW_EVENT, REVIEW_COMPOSER_ATTRIBUTE, type ComposerReviewDetail } from '../lib/composerReview'
import { ReviewWithMenu } from './ReviewModelMenu'
import { useReadAloudStore } from '../readAloud/readAloudStore'

/** Marks a conversation whose selected text can be replied to from its composer. */
export const QUOTE_SOURCE_ATTRIBUTE = 'data-quote-source'
/** On a conversation that is a bot's chat: that bot's id, whose row in Chats shows a reading of its selected text. */
export const SPEECH_BOT_ATTRIBUTE = 'data-speech-bot'

interface Spot {
  /** Where the selection ends: the bar starts here, moved left as far as its width needs to stay in the window. */
  anchor: number
  top: number
  text: string
  /** The conversation's composer, for Reply; null where there is none (Read aloud only). */
  target: HTMLTextAreaElement | null
  /** The bot whose chat the text is in (`ReadAloudOptions.botId`); null in a thread. */
  botId: string | null
  /**
   * The finished reply the text is in, when its composer takes direct reviews (issue #3456): Review with… reviews the
   * text with the conversation up to that reply.
   */
  reviewMessageId: string | null
}

const GAP = 6
const BAR_HEIGHT = 30
const EDGE = 8
const BAR_CLASS = 'selection-actions'

/** The read-aloud key of a selected text: the same text keeps its key, so the bar shows Stop while it plays. */
export function selectionSpeechKey(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
  return `selection-${(hash >>> 0).toString(36)}-${text.length}`
}

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement
}

/** The shown composer nearest to `source`: the one of the same conversation. */
function composerFor(source: Element): HTMLTextAreaElement | null {
  for (let node: Element | null = source.parentElement; node; node = node.parentElement) {
    const found = [...node.querySelectorAll<HTMLTextAreaElement>('textarea.composer-input')].find((input) => !input.disabled && !input.closest('[inert]'))
    if (found) return found
  }
  return null
}

/**
 * The finished reply a selection lies in, for Review with…: both ends in text of the same assistant message (it may
 * span several of its text parts), in a turn that no longer runs. Null otherwise.
 */
export function reviewableReplyOf(range: Pick<Range, 'startContainer' | 'endContainer'>): string | null {
  const replyOf = (node: Node) => elementOf(node)?.closest('[data-mousse="assistant-message"] [data-message-id]')
  const start = replyOf(range.startContainer)
  const end = replyOf(range.endContainer)
  const id = start?.getAttribute('data-message-id')
  if (!start || !end || !id || id !== end.getAttribute('data-message-id')) return null
  return start.closest('[data-mousse="assistant-message"]')?.hasAttribute('data-live') ? null : id
}

function readSpot(): Spot | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const text = selection.toString().trim()
  if (!text) return null
  const range = selection.getRangeAt(0)
  const source = elementOf(range.startContainer)?.closest(`[${QUOTE_SOURCE_ATTRIBUTE}]`)
  if (!source || source !== elementOf(range.endContainer)?.closest(`[${QUOTE_SOURCE_ATTRIBUTE}]`)) return null
  if (elementOf(range.commonAncestorContainer)?.closest('textarea, input, [contenteditable="true"]')) return null
  if (source.closest('[inert]')) return null
  const target = composerFor(source)
  const reviewMessageId = target?.hasAttribute(REVIEW_COMPOSER_ATTRIBUTE) ? reviewableReplyOf(range) : null
  const rects = range.getClientRects()
  const end = rects[rects.length - 1] ?? range.getBoundingClientRect()
  // A selection scrolled out of its conversation offers nothing.
  const view = source.getBoundingClientRect()
  if (end.bottom < view.top || end.top > view.bottom) return null
  const below = end.bottom + GAP + BAR_HEIGHT <= Math.min(view.bottom, window.innerHeight)
  return {
    anchor: end.right - EDGE,
    top: below ? end.bottom + GAP : Math.max(EDGE, end.top - GAP - BAR_HEIGHT),
    text,
    target,
    botId: source.getAttribute(SPEECH_BOT_ATTRIBUTE),
    reviewMessageId
  }
}

/**
 * The bar beside text selected in a conversation: Read aloud, and Reply where the conversation has a composer (#364).
 * Reply puts the text in that composer as a Reply pill, at the caret; the agent gets it in double quotes, alone in its
 * paragraph. Read aloud keeps the selection, so the bar stays and shows Stop while it plays; clicking away closes the
 * bar and the reading goes on; Stop beside the thread in the sidebar (beside the bot, in Chats) ends it.
 */
export function SelectionReplyButton() {
  const [spot, setSpot] = useState<Spot | null>(null)
  // While Review with…'s model list is open the bar stays where it was: picking a row moves the selection.
  const [reviewing, setReviewing] = useState(false)
  const reviewingRef = useRef(false)
  reviewingRef.current = reviewing
  const reviewButton = useRef<HTMLButtonElement>(null)
  const dragging = useRef(false)
  const bar = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const speechKey = spot ? selectionSpeechKey(spot.text) : undefined
  const status = useReadAloudStore((state) => (speechKey !== undefined && state.activeKey === speechKey ? state.status : 'idle'))
  const error = useReadAloudStore((state) => (speechKey !== undefined && state.error?.key === speechKey ? state.error.message : null))

  useEffect(() => {
    let frame = 0
    // Whether text was selected when last read. Reading the selection lays the page out, so a scroll or
    // a window resize reads it only while something is selected (every change of selection reads it).
    let selected = false
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (reviewingRef.current) return
        const selection = window.getSelection()
        selected = !!selection && !selection.isCollapsed
        setSpot(dragging.current || !selected ? null : readSpot())
      })
    }
    const follow = () => {
      if (selected) update()
    }
    // The button waits until the mouse lets go, so it never jumps about while the selection is being made.
    const down = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest?.(`.${BAR_CLASS}, .review-menu`)) return
      if (reviewingRef.current) setReviewing(false)
      dragging.current = true
      setSpot(null)
    }
    const up = () => {
      dragging.current = false
      update()
    }
    document.addEventListener('selectionchange', update)
    // Focus moving to a page that covers the conversation (which turns it inert) changes no selection: read it again.
    document.addEventListener('focusin', follow)
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('pointerup', up, true)
    window.addEventListener('scroll', follow, true)
    window.addEventListener('resize', follow)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('focusin', follow)
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('pointerup', up, true)
      window.removeEventListener('scroll', follow, true)
      window.removeEventListener('resize', follow)
    }
  }, [])

  // Its width decides how far left it must sit to stay inside the window; it changes with Reply and Stop.
  useLayoutEffect(() => {
    if (bar.current) setWidth(bar.current.offsetWidth)
  }, [spot?.target, spot?.reviewMessageId, status])

  if (!spot) return null
  const target = spot.target
  const reply = target
    ? () => {
        const detail: ComposerQuoteDetail = { target, text: spot.text }
        window.dispatchEvent(new CustomEvent(COMPOSER_QUOTE_EVENT, { detail }))
        window.getSelection()?.removeAllRanges()
        setSpot(null)
      }
    : undefined
  const reviewMessageId = spot.reviewMessageId
  const closeReview = () => {
    setReviewing(false)
    setSpot(null)
  }
  const reading = status !== 'idle'
  const readLabel = reading ? 'Stop reading' : 'Read aloud'
  const left = Math.max(EDGE, Math.min(spot.anchor, window.innerWidth - width - EDGE))
  return createPortal(
    <div
      ref={bar}
      className={BAR_CLASS}
      role="toolbar"
      aria-label="Selected text actions"
      style={{ left, top: spot.top }}
      // Pressing a button must not clear the selection it acts on.
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="selection-action"
        onClick={() => useReadAloudStore.getState().toggle(speechKey!, spot.text, spot.botId ? { botId: spot.botId } : undefined)}
        aria-label={readLabel}
        aria-busy={status === 'loading' || undefined}
        title={error ?? (status === 'loading' ? 'Preparing audio, click to stop' : undefined)}
        data-read-aloud={status}
      >
        {status === 'loading' ? (
          <Loader2 size={13} strokeWidth={2} className="animate-spin" aria-hidden />
        ) : reading ? (
          <Stop size={13} strokeWidth={2} aria-hidden />
        ) : (
          <VolumeHigh size={13} strokeWidth={2} aria-hidden />
        )}
        <span>{status === 'playing' || status === 'paused' ? 'Stop' : 'Read aloud'}</span>
      </button>
      {reply && (
        <>
          <span className="selection-actions-divider" aria-hidden />
          <button type="button" className="selection-action" onClick={reply} aria-label="Reply to the selected text">
            <Reply size={13} strokeWidth={2} aria-hidden />
            <span>Reply</span>
          </button>
        </>
      )}
      {target && reviewMessageId && (
        <>
          <span className="selection-actions-divider" aria-hidden />
          <button
            ref={reviewButton}
            type="button"
            className="selection-action"
            aria-haspopup="dialog"
            aria-expanded={reviewing}
            aria-label="Review the selected text with another model"
            onClick={() => {
              // Its search box takes the selection away, so closing the list again closes the bar with it.
              if (reviewing) closeReview()
              else setReviewing(true)
            }}
          >
            <MessageSquare size={13} strokeWidth={2} aria-hidden />
            <span>Review with…</span>
          </button>
          {reviewing && (
            <ReviewWithMenu
              anchorRef={reviewButton}
              onClose={closeReview}
              onPick={(pick) => {
                const detail: ComposerReviewDetail = { target, pick, excerpt: { text: spot.text, messageId: reviewMessageId } }
                window.dispatchEvent(new CustomEvent(COMPOSER_REVIEW_EVENT, { detail }))
                window.getSelection()?.removeAllRanges()
                closeReview()
              }}
            />
          )}
        </>
      )}
    </div>,
    document.body
  )
}
