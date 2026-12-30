import { motionOff, scaleMotionMs } from '../../lib/motion'
import { fitsInView } from '../../chat/components/agent-elements/find/reveal'
import { putOutQuoted } from '../../chat/components/agent-elements/quote-jump'
import { botTranscriptScroll, type BotTranscriptScrollHandle } from './useBotTranscriptScroll'

/**
 * Taking the reader to a message of a bot chat (a reply's quote, a pinned line): the transcript scrolls so the message
 * sits in the middle, then the message blinks twice, stays lit for about a second and fades while every other row of
 * the chat dims. A message more than two screens away is not scrolled to the whole way: the transcript jumps to a
 * screen short of it and scrolls the rest, so a long chat never races past hundreds of rows. Styles: styles/bots.css.
 * In a bot chat the scroll goes through its controller (useBotTranscriptScroll.ts) as a landing: nothing follows the
 * chat's end meanwhile, and the reader's own scroll stops it before the message lights.
 */

/** The class on the message shown. */
export const SHOWN_CLASS = 'is-shown'
/** The class on the transcript while a message is shown: it dims every other row. */
export const LOCATING_CLASS = 'is-locating'
/** How long the blink, the hold and the fade take at Normal speed. Matches `bot-message-shown` in bots.css. */
export const SHOWN_MS = 1900
/** How long the still highlight stays with motion off. */
export const SHOWN_STILL_MS = 1400
/** Farther than this many screens, a jump starts a screen short of the message instead of scrolling the whole way. */
export const HOP_SCREENS = 2
/** No scroll for this long ends the scroll (where `scrollend` is missing or never fires). */
const SCROLL_QUIET_MS = 120
/** The longest a scroll is waited for before the message lights anyway. */
const SCROLL_MAX_MS = 1200

/**
 * Where the transcript starts a jump from `top` to `target`: `null` to scroll the whole way (it is near), else a
 * screen short of the message on the side the reader comes from.
 */
export function hopStart(top: number, target: number, screen: number): number | null {
  if (screen <= 0 || Math.abs(target - top) <= screen * HOP_SCREENS) return null
  return target - Math.sign(target - top) * screen
}

/** The scroll position that centres `element` in `lane`; a message taller than the lane shows its top. */
function centredTop(lane: HTMLElement, element: HTMLElement | Range): number {
  const box = lane.getBoundingClientRect()
  const rect = element.getBoundingClientRect()
  const offset = rect.height > box.height ? rect.top - box.top - 16 : rect.top + rect.height / 2 - (box.top + box.height / 2)
  const max = Math.max(0, lane.scrollHeight - lane.clientHeight)
  return Math.min(max, Math.max(0, lane.scrollTop + offset))
}

/** Resolves once `lane` stops scrolling: its `scrollend`, a quiet spell, or the longest wait. */
function scrollSettled(lane: HTMLElement): Promise<void> {
  return new Promise((resolve) => {
    let quiet = 0
    const done = () => {
      window.clearTimeout(quiet)
      window.clearTimeout(cap)
      lane.removeEventListener('scroll', moved)
      lane.removeEventListener('scrollend', done)
      resolve()
    }
    const moved = () => {
      window.clearTimeout(quiet)
      quiet = window.setTimeout(done, SCROLL_QUIET_MS)
    }
    const cap = window.setTimeout(done, SCROLL_MAX_MS)
    lane.addEventListener('scroll', moved)
    lane.addEventListener('scrollend', done)
    moved()
  })
}

const nextFrame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()) })

/** The jump in progress per transcript: a newer one takes over, so an older one never lights its message late. */
const jumps = new WeakMap<HTMLElement, number>()
/** The message lit per transcript, and the timer that puts it out. */
const lit = new WeakMap<HTMLElement, { element: HTMLElement; timer: number }>()
/** The jump whose smooth scroll is still running, per transcript. */
const scrolling = new WeakMap<HTMLElement, number>()
let jumpCount = 0

/** Puts out the message lit in `lane`, and the dimming with it. */
function putOut(lane: HTMLElement): void {
  const current = lit.get(lane)
  if (!current) return
  window.clearTimeout(current.timer)
  current.element.classList.remove(SHOWN_CLASS)
  lane.classList.remove(LOCATING_CLASS)
  lit.delete(lane)
}

/** Lights `element` and dims the rest of `lane`; lighting it again restarts the blink. */
function light(lane: HTMLElement, element: HTMLElement): void {
  putOut(lane)
  putOutQuoted()
  // Restarts the animation when the same message is shown twice in a row.
  void element.offsetWidth
  element.classList.add(SHOWN_CLASS)
  lane.classList.add(LOCATING_CLASS)
  const timer = window.setTimeout(() => putOut(lane), motionOff() ? SHOWN_STILL_MS : scaleMotionMs(SHOWN_MS))
  lit.set(lane, { element, timer })
}

/** Scrolls `lane` to `top`: through its bot chat's controller when it has one. */
function scrollLane(lane: HTMLElement, scroll: BotTranscriptScrollHandle | undefined, top: number, behavior: 'instant' | 'smooth'): void {
  if (scroll) scroll.scrollTo(top, behavior)
  else if (behavior === 'smooth' || typeof lane.scrollTo === 'function') lane.scrollTo({ top, behavior })
  else lane.scrollTop = top
}

/** Words in a message to land on instead of the message: where they are now, and what lights them. */
export interface JumpWords {
  span(): Range | null
  light(): void
}

/**
 * Takes the reader to `element` of the transcript `lane`, or to `words` in it (words in view already stay where they
 * are), and lights it once the scroll has stopped. A newer jump, `isCurrent` turning false (a newer landing elsewhere in
 * the chat, or the chat left), or the reader's own scroll stops it before it lights.
 */
export async function jumpToMessage(lane: HTMLElement, element: HTMLElement, isCurrent: () => boolean = () => true, words?: JumpWords): Promise<void> {
  const jump = ++jumpCount
  jumps.set(lane, jump)
  const scroll = botTranscriptScroll(lane)
  const landing = scroll?.beginLanding()
  const stale = () => jumps.get(lane) !== jump || !isCurrent() || (landing ? !landing.isCurrent() : false)
  const place = () => {
    const span = words?.span()
    return span && fitsInView(span, lane) ? lane.scrollTop : centredTop(lane, span ?? element)
  }
  try {
    let target = place()
    if (Math.abs(target - lane.scrollTop) >= 1) {
      if (motionOff() || typeof lane.scrollTo !== 'function') {
        scrollLane(lane, scroll, target, 'instant')
      } else {
        const start = hopStart(lane.scrollTop, target, lane.clientHeight)
        if (start !== null) {
          scrollLane(lane, scroll, start, 'instant')
          await nextFrame()
          if (stale() || !element.isConnected) return
          // Rows drawn or measured after the hop can move the message.
          target = place()
        }
        const settled = scrollSettled(lane)
        scrolling.set(lane, jump)
        scrollLane(lane, scroll, target, 'smooth')
        await settled
        if (scrolling.get(lane) === jump) scrolling.delete(lane)
      }
    } else if (scrolling.has(lane)) {
      // Already in place while an older jump still scrolls: stop that scroll, which would carry this message away.
      // Chromium can still move the transcript a frame after the first stop, so it is held again on the next frame.
      scrolling.delete(lane)
      const here = lane.scrollTop
      scrollLane(lane, scroll, here, 'instant')
      await nextFrame()
      if (stale()) return
      scrollLane(lane, scroll, here, 'instant')
    }
    if (stale() || !element.isConnected) return
    if (!words) return light(lane, element)
    putOut(lane)
    words.light()
  } finally {
    landing?.end()
  }
}
