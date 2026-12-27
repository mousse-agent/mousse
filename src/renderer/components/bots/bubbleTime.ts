import { useLayoutEffect, type RefObject } from 'react'

/**
 * A bubble's time sits on its last line, at the lower right, as in a messaging app. The last block of words gets an
 * unseen space at its end as wide as the time (`data-time-room`, drawn in bots.css): where that line has room, the time
 * sits beside the words; where it is full, the space wraps to a line of its own and the time sits there. The bubble is
 * marked `data-time-inline`, and its time then sits in its corner over that space.
 *
 * Only a bubble whose words end it: one that ends with cards, rows, files, a question, a quote, a code block or a table
 * keeps its time on a line of its own, under them (those fill their line), and so does a reply whose Steps share the
 * time's line. Words drawn as several parts (quotes between them) take the space in their last part.
 * A folded message's "Show more" line has room for it. A Group message's words are plain text in one block, which takes the
 * space itself; words written right to left end at the lower left, so their time keeps a line of its own.
 *
 * Where a reply's tools must sit inside its corner (`clampBotTools`: no room beside the bubble), the space is as wide as
 * they are, so they never cover its words.
 */

/** Between the words and the time. */
const GAP = 6
/** Blocks that hold their words on lines of their own, where the space can go at the end. */
const LINES = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'])
/** Blocks whose last child holds the last line. */
const HOLDERS = new Set(['UL', 'OL', 'BLOCKQUOTE', 'DIV', 'SECTION'])
const BLOCKS = new Set([...LINES, ...HOLDERS, 'LI', 'PRE', 'TABLE', 'HR', 'FIGURE', 'DETAILS', 'DL'])

/** The block whose last line ends the words, or null when they end in something that fills its line. */
export function lastLineBlock(root: Element | null): Element | null {
  let node = root?.lastElementChild ?? null
  while (node) {
    const tag = node.tagName
    if (LINES.has(tag)) return node
    if (tag === 'LI') {
      const last = node.lastElementChild
      if (!last || !BLOCKS.has(last.tagName)) return node
      node = last
      continue
    }
    if (HOLDERS.has(tag)) {
      node = node.lastElementChild
      continue
    }
    return null
  }
  return null
}

/**
 * The last thing a message's words draw: a message with quotes in it (`WithSentQuotes`) draws its words as several
 * Markdown roots with quote pills between them, in a wrapper that takes no part in the layout (`.bot-find-text`).
 */
function lastDrawn(root: Element | null): Element | null {
  let node = root?.lastElementChild ?? null
  while (node?.matches('.bot-find-text')) node = node.lastElementChild
  return node
}

const rooms = new WeakMap<HTMLElement, Element>()

/** Where the time goes, worked out again from the bubble as drawn. `tools`: a reply's tools beside it, if any. */
export function placeBubbleTime(bubble: HTMLElement, tools?: HTMLElement | null): void {
  const foot = bubble.querySelector<HTMLElement>(':scope > .bot-bubble-foot, :scope > .bot-bubble-time')
  const time = foot?.matches('.bot-bubble-time') ? foot : foot?.querySelector<HTMLElement>(':scope > .bot-bubble-time') ?? null
  const before = foot?.previousElementSibling
  let target: Element | null = null
  let inline = false
  // The foot holds the time alone (no Steps beside it).
  if (foot && time && (foot === time || foot.children.length === 1)) {
    if (before?.matches('.bot-message-fold-toggle')) inline = true
    else if (before?.matches('.group-message-text')) {
      target = getComputedStyle(before).direction === 'rtl' ? null : before
      inline = target !== null
    }
    else if (before?.matches('.bot-message-fold-body:not(.is-folded)')) {
      // The words' last Markdown root; words that end with a quote (or anything else) keep the time on a line of its own.
      const last = lastDrawn(before.querySelector('.bot-message-fold-inner'))
      target = last?.matches('.bot-markdown') ? lastLineBlock(last) : null
      inline = target !== null
    }
  }
  const was = rooms.get(bubble)
  if (was && was !== target) was.removeAttribute('data-time-room')
  if (!inline || !time) {
    rooms.delete(bubble)
    bubble.removeAttribute('data-time-inline')
    bubble.style.removeProperty('--bot-time-room')
    return
  }
  let room = Math.ceil(time.getBoundingClientRect().width) + GAP
  const inside = toolsInside(bubble, tools)
  if (inside) room = Math.max(room, inside + 4)
  if (target) {
    rooms.set(bubble, target)
    if (!target.hasAttribute('data-time-room')) target.setAttribute('data-time-room', '')
  } else rooms.delete(bubble)
  if (bubble.style.getPropertyValue('--bot-time-room') !== `${room}px`) bubble.style.setProperty('--bot-time-room', `${room}px`)
  if (!bubble.hasAttribute('data-time-inline')) bubble.setAttribute('data-time-inline', '')
}

/** The tools' width when they must sit inside the bubble's corner (no room for them beside it, `clampBotTools`), else 0. */
function toolsInside(bubble: HTMLElement, tools?: HTMLElement | null): number {
  const lane = bubble.closest('.chat-transcript')
  if (!tools || !lane || !lane.clientWidth) return 0
  const boxes = Array.from(tools.children, (child) => child.getBoundingClientRect()).filter((box) => box.width > 0)
  if (!boxes.length) return 0
  const width = Math.max(...boxes.map((box) => box.right)) - Math.min(...boxes.map((box) => box.left))
  const edge = lane.getBoundingClientRect().left + lane.clientWidth - 8
  return bubble.getBoundingClientRect().right + 6 + width > edge ? Math.ceil(width) : 0
}

/**
 * Keeps a bubble's time in place as it is drawn and as it or the chat changes size (a fold, a picture loading, a
 * narrower window). Placed in the next frame after a resize: placing it inside the observer's callback changes the
 * layout the observer reports.
 */
export function useBubbleTime(bubble: RefObject<HTMLElement | null>, tools?: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const element = bubble.current
    if (element) placeBubbleTime(element, tools?.current)
  })
  useLayoutEffect(() => {
    const element = bubble.current
    if (!element || typeof ResizeObserver === 'undefined') return
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => placeBubbleTime(element, tools?.current))
    })
    observer.observe(element)
    const article = element.closest('article')
    if (article) observer.observe(article)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [bubble, tools])
}
