import type { MouseEvent } from 'react'

/** A message's own Reply button (`ReplyButton`). A double-click presses it, so both reply in the same cases. */
const REPLY = '[data-reply-action]'
const MESSAGE = 'article.chat-participant-message'
/** What has a double-click of its own, or none: inline code (`selectSnippet`), buttons, links, fields, media and anything else that takes the focus. */
const CONTROLS =
  '.an-md-code, a, button, input, textarea, select, summary, label, img, video, audio, canvas, iframe, [contenteditable="true"], [role="button"], [role="dialog"], [role="menu"], [role="slider"], [tabindex]:not([tabindex="-1"])'
/** The pointer went further than this between the press and the release: words are being selected. */
const DRAG_PX = 4

/** A third click within this time selects the paragraph, as anywhere else, and begins no reply. */
export const REPLY_AFTER_MS = 300

let press: { x: number; y: number } | undefined
let pending: ReturnType<typeof setTimeout> | undefined

/** The message a double-click is on, or the one beside it when it is in the empty space at the transcript's sides. */
function messageAt(transcript: HTMLElement, target: Element, y: number): Element | undefined {
  if (target !== transcript) return target.closest(MESSAGE) ?? undefined
  return [...transcript.querySelectorAll(MESSAGE)].find((row) => {
    const box = row.getBoundingClientRect()
    return y >= box.top && y <= box.bottom
  })
}

/**
 * For a transcript of bubbles (a bot chat, a Group): a double-click on a message, or on the empty space beside it,
 * replies to it. Where the message can't be replied to nothing happens, and the word stays selected as usual. When it
 * replies, the word that the double-click selected is let go, so the bar for selected text does not open as well.
 */
export const replyOnDoubleClick = {
  onMouseDown(event: MouseEvent<HTMLElement>) {
    press = { x: event.clientX, y: event.clientY }
    if (event.detail > 2) clearTimeout(pending)
  },
  onDoubleClick(event: MouseEvent<HTMLElement>) {
    const transcript = event.currentTarget
    const target = event.target as Element
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > DRAG_PX) return
    // A menu or dialog of a message is elsewhere in the page, though its events pass through here.
    if (!transcript.contains(target)) return
    const control = target.closest(CONTROLS)
    if (control && control !== transcript && transcript.contains(control)) return
    const reply = messageAt(transcript, target, event.clientY)?.querySelector<HTMLButtonElement>(REPLY)
    if (!reply || reply.disabled) return
    window.getSelection()?.removeAllRanges()
    clearTimeout(pending)
    pending = setTimeout(() => {
      // The message went, or can't be replied to any more, while a third click was waited for.
      if (reply.isConnected && !reply.disabled) reply.click()
    }, REPLY_AFTER_MS)
  }
}
