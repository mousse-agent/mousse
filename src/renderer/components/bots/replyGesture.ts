import type { MouseEvent } from 'react'

const MESSAGE = 'article.chat-participant-message'
/** What has a double-click of its own, or none: a bubble (its words are selected), buttons, links, fields, media and anything else that takes the focus. */
const NOT_HERE =
  '.bot-bubble, .bot-you-bubble, .an-md-code, a, button, input, textarea, select, summary, label, img, video, audio, canvas, iframe, [contenteditable="true"], [role="button"], [role="dialog"], [role="menu"], [role="slider"], [tabindex]:not([tabindex="-1"])'
/** The pointer went further than this between the press and the release: words are being selected. */
const DRAG_PX = 4

let press: { x: number; y: number } | undefined

/** The message a double-click is on, or the one beside it when it is in the empty space at the transcript's sides. */
function messageAt(transcript: HTMLElement, target: Element, y: number): Element | undefined {
  if (target !== transcript) return target.closest(MESSAGE) ?? undefined
  return [...transcript.querySelectorAll(MESSAGE)].find((row) => {
    const box = row.getBoundingClientRect()
    return y >= box.top && y <= box.bottom
  })
}

/** Whether the double-click selected the words it is on. Beside a line's end the browser selects that line's last word. */
function onSelectedWords({ clientX: x, clientY: y }: MouseEvent): boolean {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return false
  return [...selection.getRangeAt(0).getClientRects()].some((box) => x >= box.left - 2 && x <= box.right + 2 && y >= box.top - 2 && y <= box.bottom + 2)
}

/**
 * For a transcript (a bot chat, a Group): a double-click on the empty space beside a message replies to it, and one on
 * its words selects the word, as anywhere else. `reply` begins the reply to a message's row and says whether it can be
 * replied to. The word the browser selected from beside it is let go, or the bar for selected text would open as well.
 */
export const replyOnDoubleClick = (reply: (row: Element) => boolean) => ({
  onMouseDown(event: MouseEvent<HTMLElement>) {
    press = { x: event.clientX, y: event.clientY }
  },
  onDoubleClick(event: MouseEvent<HTMLElement>) {
    const transcript = event.currentTarget
    const target = event.target as Element
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_PX) return
    // A menu or dialog of a message is elsewhere in the page, though its events pass through here.
    if (!transcript.contains(target)) return
    const other = target.closest(NOT_HERE)
    // The message itself can be where the keyboard is.
    if (other && other !== transcript && !other.matches(MESSAGE) && transcript.contains(other)) return
    if (onSelectedWords(event)) return
    const row = messageAt(transcript, target, event.clientY)
    if (row && reply(row)) window.getSelection()?.removeAllRanges()
  }
})

/** In a Group: a row's own Reply button. */
export const replyOnRow = replyOnDoubleClick((row) => {
  const button = row.querySelector<HTMLButtonElement>('[data-reply-action]:not(:disabled)')
  button?.click()
  return Boolean(button)
})
