import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { motionOff } from '../../lib/motion'
import { watchReading } from '../../lib/transcriptSelection'
import { APPLET_OPENS_EVENT } from '../applets/appletHeights'
import { cancelBotNavigation } from './botMessageNavigation'
import { type Spring, stepSpring } from './spring'

/**
 * The one place a bot chat's transcript is scrolled from. Everything that moves it (new messages and the live reply,
 * the springs that grow a bubble, folds, pictures that load, the reader's own sends, Go to latest, a quote's or a find
 * match's landing) goes through this controller, which is always in one of three modes:
 * - `follow`: the end stays in view. A new message, or the composer growing a line, glides it there (`glide`) from what
 *   the reader sees (`hold`) instead of jumping. A new reply taller than the view stops with its first line near the top (`followTo`)
 *   and the chat is then anchored there; the live bubble keeps its element as it becomes the posted reply, so it holds.
 * - `anchored`: a row the reader is looking at (or, inside a row taller than the view, the first direct child of it that
 *   shows) keeps its distance from the transcript's top through every change above or below it.
 * - `held`: `follow`, while the reader takes words from the chat (`watchReading`): anchored until they are done.
 * A landing (`beginLanding`) holds the chat anchored while it draws and scrolls to a message, and nothing follows the end
 * until it is over; a landing that leaves the chat at its end (or fails there) lets it follow the end again. Any scroll
 * input of the reader's (wheel, touch, the scrollbar, the keyboard) ends a programmatic scroll on its way (Go to
 * latest, a landing) at once: the landing is cancelled and the chat goes where they take it. The browser's own scroll
 * anchoring is off for the transcript (bots.css), so it never moves the chat a second time.
 */

/** Space kept above a message the chat lands on or stops at. */
export const LANDING_MARGIN = 16
/** Within this of its end, the transcript counts as at its end. */
const END_SLACK = 40
/** How fast the chat glides to its end (`stepSpring`): it starts softly, and is nearly there after five times this, in ms. */
const GLIDE_TAU_MS = 50
/** A growing bubble moves the end by less than this, in px, each frame. */
const GLIDE_FROM = 12
/** Keys that scroll the transcript when it, or something in it that is not a field, has the focus. */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

/** One landing on a message: over once `end` is called, a newer one starts, or the reader scrolls. */
export interface BotScrollLanding {
  isCurrent(): boolean
  end(): void
}

/** What scrolls a bot chat's transcript from outside the view (landings and folds), found by `botTranscriptScroll`. */
export interface BotTranscriptScrollHandle {
  /** Holds the chat for a landing: no following the end until it ends; the reader's scroll stops it. */
  beginLanding(): BotScrollLanding
  /** Scrolls to `top`, at once or smoothly (a landing's scroll). */
  scrollTo(top: number, behavior: 'instant' | 'smooth'): void
  /** Scrolls `element` to `margin` below the transcript's top and anchors the chat on it. */
  place(element: HTMLElement, margin: number): void
  /** The reader opens something (in an applet too): the chat holds what it shows now instead of following the end. */
  holdPlace(): void
  /** The reader opens or folds something at `element`: it stays where it is, or comes back into view when above it. */
  foldAt(element: HTMLElement): void
  /**
   * What the reader opened or closed under `line` moves until `rested`. The chat holds what it shows when all of it
   * `fits` in view, or they had scrolled up; else its end follows, which brings into view what opens there, as far as
   * `line` stays in view too.
   */
  foldMoves(line: HTMLElement, fits: boolean, rested: Promise<void>): void
}

const byLane = new WeakMap<Element, BotTranscriptScrollHandle>()
const byBot = new Map<string, BotTranscriptScrollHandle>()

/** The controller of the bot chat transcript `lane` (a `.chat-transcript`), if it is one. */
export function botTranscriptScroll(lane: Element | null | undefined): BotTranscriptScrollHandle | undefined {
  return lane ? byLane.get(lane) : undefined
}

/** The controller of `botId`'s open chat, if it is shown. */
export function botTranscriptScrollOf(botId: string): BotTranscriptScrollHandle | undefined {
  return byBot.get(botId)
}

interface Anchor {
  element: HTMLElement
  /** Its row's key, to find it again when the row was drawn anew; none for a block inside a row. */
  key: string | null
  /** Its top below the transcript's top, in px; negative when it starts above. */
  offset: number
  /** The rows after it that showed, with theirs: the first still drawn stands in when it goes (a passing line). */
  next?: Array<{ element: HTMLElement; offset: number }>
}

interface State {
  mode: 'follow' | 'held' | 'anchored'
  anchor?: Anchor
  /** A programmatic scroll on its way: Go to latest's smooth scroll to the end, or a landing. */
  moving?: 'end' | 'landing'
  /** The current landing's number; a newer one, or the reader's scroll, moves it on. */
  landing: number
  /** A smooth scroll of ours is running (one the reader's own scroll stops). */
  smooth: boolean
  /** The reply (or the line steps opened under) the end follows, and stops at when it is taller than the view. */
  followed: HTMLElement | null
  /** Where our last write left the transcript: the scroll event it causes is ours, not the reader's. */
  expected?: number
  lastTop: number
  unseen: boolean
  /** The frames a fold the reader toggled takes to settle. */
  folding: number
  /** How tall the chat was when a fold left it near its end: following waits there until it, or the room for it, changes. */
  rested?: number
  seen: { botId?: string; lastSeq?: number; sent: number }
}

const fromEnd = (lane: HTMLElement) => lane.scrollHeight - lane.scrollTop - lane.clientHeight
const keyOf = (element: HTMLElement) => element.dataset.turnKey ?? element.dataset.messageId ?? null

/**
 * The row the reader is looking at: the first child of the transcript that shows below its top. When that row starts
 * above the top (a long reply read part way), its first direct child that shows instead, so a change higher up in the
 * same row is made up for too.
 */
function capture(lane: HTMLElement): Anchor | undefined {
  const top = lane.getBoundingClientRect().top
  const rows = Array.from(lane.children)
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!(row instanceof HTMLElement)) continue
    const box = row.getBoundingClientRect()
    if (box.height <= 0 || box.bottom <= top + 0.5) continue
    const next: NonNullable<Anchor['next']> = []
    for (const after of rows.slice(index + 1)) {
      if (next.length >= 3) break
      if (after instanceof HTMLElement && after.getBoundingClientRect().height > 0) next.push({ element: after, offset: after.getBoundingClientRect().top - top })
    }
    if (box.top < top) {
      for (const child of Array.from(row.children)) {
        if (!(child instanceof HTMLElement)) continue
        const inner = child.getBoundingClientRect()
        if (inner.height > 0 && inner.bottom > top + 0.5) return { element: child, key: null, offset: inner.top - top, next: [{ element: row, offset: box.top - top }, ...next] }
      }
    }
    return { element: row, key: keyOf(row), offset: box.top - top, next }
  }
  return undefined
}

interface Options {
  botId: string
  /** The newest message's seq. */
  lastSeq: number | undefined
  /** The newest message's id while the bot wrote it (a reply), else undefined. */
  newestReply: string | undefined
  /** How many of the owner's messages are on their way: one more is a send from here. */
  sent: number
}

export interface BotTranscriptScroll {
  /** Scrolled away from the end: Go to latest shows. */
  away: boolean
  /** A reply came while away: Go to latest says New message. */
  unseen: boolean
  /** On its way to a message: nothing is drawn above the rows until it is over, which would carry the message away. */
  landing: boolean
  /** The transcript's `onScroll`: whether the chat follows its end now, and whether the scroll went down. */
  onScroll(): { following: boolean; down: boolean }
  /** A bubble grew (a spring's frame): the end follows it while the chat follows, never past its start. */
  followEnd(article: HTMLElement | null): void
  /** Go to latest: smoothly to the end (at once with motion off), and follows it from there. */
  toEnd(): void
  /** Find's landing on a match (`onNavigate`); `endLanding` once it is over (`onLanded`). */
  beginLanding(): void
  endLanding(): void
}

/** The transcript's scroll controller (see the top of this file). Every scroll of `transcript` goes through it. */
export function useBotTranscriptScroll(transcript: RefObject<HTMLDivElement | null>, options: Options): BotTranscriptScroll {
  const [away, setAway] = useState(false)
  const [unseen, setUnseen] = useState(false)
  const [landing, setLanding] = useState(false)
  const botRef = useRef(options.botId)
  botRef.current = options.botId
  const state = useRef<State>({ mode: 'follow', landing: 0, smooth: false, followed: null, lastTop: 0, unseen: false, folding: 0, seen: { sent: 0 } })

  const controller = useMemo(() => {
    const s = state.current
    const lane = () => transcript.current
    const sync = () => {
      const element = lane()
      const left = s.mode === 'anchored' && s.moving !== 'end'
      // Near its end the chat does not begin to say so: a fold that moves there only holds it for a moment.
      const far = !element || fromEnd(element) >= END_SLACK
      setAway((was) => left && (was || far))
      setUnseen(s.unseen)
      setLanding(s.moving === 'landing')
    }
    const write = (element: HTMLElement, top: number) => {
      if (Math.abs(top - element.scrollTop) < 0.5) return
      element.scrollTop = top
      s.expected = element.scrollTop
      s.lastTop = s.expected
    }
    const anchorOn = (element: HTMLElement, offset: number) => {
      s.mode = 'anchored'
      s.anchor = { element, key: keyOf(element), offset }
    }
    /**
     * The end follows, but never past the start of the reply it follows: a reply taller than the transcript stops with
     * its first line near the top, as a messenger does, and the chat is anchored there. Never moves up to that start:
     * a reader who scrolled past it on their own keeps the end. `ease`: how much of what is left to go stays so on this
     * frame (`glide`); 0 once it is there.
     */
    const followTo = (element: HTMLElement, ease?: (left: number) => number): void => {
      const article = s.followed?.isConnected ? s.followed : null
      const end = element.scrollHeight - element.clientHeight
      const start = article ? element.scrollTop + article.getBoundingClientRect().top - element.getBoundingClientRect().top - LANDING_MARGIN : Infinity
      const to = Math.max(0, article && start < end - 0.5 && start >= element.scrollTop - 1 ? start : end)
      const left = ease?.(to - element.scrollTop)
      if (left) return write(element, to - left)
      if (article && to === Math.max(0, start) && start < end - 0.5) {
        write(element, to)
        anchorOn(article, LANDING_MARGIN)
      } else if (end - element.scrollTop >= 0.5) write(element, element.scrollHeight)
    }
    /** On its way to the end; everything else that follows the end waits for it. */
    let gliding = 0
    /** The first row that shows, and its top below the transcript's, as the chat was last left. */
    let first: { row: Element; top: number } | undefined
    /** How tall the chat showed then. */
    let tall = 0
    /** Whether it was at its end then, also when the room for it grew there around a reader who had scrolled up a little. */
    let near = true
    const topOf = (element: HTMLElement, row: Element) => row.getBoundingClientRect().top - element.getBoundingClientRect().top
    const mark = (element: HTMLElement) => {
      let row = element.lastElementChild
      while (row?.previousElementSibling && topOf(element, row) > 0) row = row.previousElementSibling
      first = row ? { row, top: topOf(element, row) } : undefined
      tall = element.clientHeight
      near = fromEnd(element) < END_SLACK
    }
    /**
     * A glide starts, and goes on, from what the reader sees: the oldest row leaves as a new one comes (`botChatWindow`),
     * and a bubble is shorter for the moment it is measured, which has the browser scroll the chat back.
     */
    const hold = (element: HTMLElement) => {
      if (first?.row.isConnected) write(element, element.scrollTop + topOf(element, first.row) - first.top)
    }
    const glide = () => {
      if (gliding || motionOff()) return
      const way: Spring = { x: 0, v: 0, last: performance.now() }
      // The browser scrolls by whole pixels: what it left out of the last frame's.
      let rest = 0
      const step = (now: number) => {
        gliding = 0
        const element = lane()
        if (!element || s.mode !== 'follow' || s.moving) return
        if (motionOff()) {
          followTo(element)
          sync()
          return
        }
        hold(element)
        let to = 0
        let going = false
        followTo(element, (left) => {
          to = element.scrollTop + left
          way.x = left - rest
          going = !stepSpring(way, 0, now, GLIDE_TAU_MS) && Math.abs(way.x) >= 0.5
          return going ? way.x : 0
        })
        rest = to - way.x - element.scrollTop
        if (going) gliding = requestAnimationFrame(step)
        else sync()
        mark(element)
      }
      gliding = requestAnimationFrame(step)
    }
    const glideOff = () => {
      cancelAnimationFrame(gliding)
      gliding = 0
    }
    /** Another chat is drawn in this one's place: it is at its end at once. */
    const reopen = () => {
      glideOff()
      tall = 0
    }
    const restore = (element: HTMLElement) => {
      let anchor = s.anchor
      if (anchor && !anchor.element.isConnected && anchor.key) {
        const again = element.querySelector<HTMLElement>(`:scope > [data-turn-key="${CSS.escape(anchor.key)}"]`)
        if (again) anchor = s.anchor = { ...anchor, element: again }
      }
      if (anchor && !anchor.element.isConnected) {
        // It went (the loading line above the rows): the next row that showed with it holds the place instead.
        const stand = anchor.next?.find((row) => row.element.isConnected)
        if (stand) anchor = s.anchor = { element: stand.element, key: keyOf(stand.element), offset: stand.offset, next: anchor.next!.filter((row) => row !== stand) }
      }
      if (!anchor || !anchor.element.isConnected) {
        s.anchor = capture(element)
        return
      }
      const offset = anchor.element.getBoundingClientRect().top - element.getBoundingClientRect().top
      if (Math.abs(offset - anchor.offset) >= 0.5) write(element, element.scrollTop + offset - anchor.offset)
    }
    /**
     * Puts the chat back as its mode says, after anything changed size or was drawn. From a ResizeObserver
     * (`later`) its state is drawn on the next frame: drawn at once, Go to latest would resize the chat inside the
     * observer's own delivery.
     */
    let syncing = 0
    const settle = (later = false) => {
      const element = lane()
      if (!element || s.moving === 'end') return
      // The composer below grew or gave back a line, seen here first when the chat is drawn before its size is told.
      if (tall && element.clientHeight !== tall) {
        s.rested = undefined
        glide()
      }
      if (s.mode === 'follow' && !s.moving) {
        if (gliding) hold(element)
        else if (element.scrollHeight !== s.rested) {
          s.rested = undefined
          followTo(element)
        }
      }
      // A landing's smooth scroll is left to run: its own scroll events move the anchor with it.
      else if (s.mode !== 'follow' && !(s.moving === 'landing' && s.smooth)) restore(element)
      mark(element)
      if (!later) sync()
      else if (!syncing) syncing = requestAnimationFrame(() => { syncing = 0; sync() })
    }
    /** Where the reader left the chat: at its end it follows (or is held there), else it is anchored where it shows. */
    const readPlace = (element: HTMLElement) => {
      const atEnd = fromEnd(element) < END_SLACK
      if (!atEnd) s.mode = 'anchored'
      else {
        s.unseen = false
        if (s.mode !== 'held') s.mode = 'follow'
      }
      if (s.mode !== 'follow') s.anchor = capture(element)
    }
    const endLandingNow = (cancel: boolean) => {
      if (s.moving !== 'landing') return
      s.landing += 1
      s.moving = undefined
      if (cancel) cancelBotNavigation(botRef.current)
    }
    /**
     * While a smooth scroll of ours runs, the reader's wheel stops it and turns the chat itself (`smoothWheel`): the
     * browser carries such a scroll on through a wheel, and stopping it in a passive listener eats that turn. The
     * listener is not passive, so it is only there for as long as the smooth scroll runs.
     */
    let wheelOn: HTMLElement | null = null
    const smoothWheel = (event: WheelEvent) => {
      const element = lane()
      if (!element || !s.smooth) return
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1
      const top = element.scrollTop + event.deltaY * unit
      interrupt(false)
      element.scrollTo({ top, behavior: 'instant' })
    }
    const smoothOn = (element: HTMLElement) => {
      s.smooth = true
      if (wheelOn === element) return
      wheelOn?.removeEventListener('wheel', smoothWheel)
      wheelOn = element
      element.addEventListener('wheel', smoothWheel, { passive: false })
    }
    const smoothOff = () => {
      s.smooth = false
      wheelOn?.removeEventListener('wheel', smoothWheel)
      wheelOn = null
    }
    /**
     * The reader took over: a landing is over and nothing of ours moves the chat any more. A smooth scroll of ours
     * stops where it is (`stop`), before their own scroll (a key, touch, the scrollbar) starts.
     */
    const interrupt = (stop = true) => {
      const element = lane()
      if (!element) return
      const glided = gliding !== 0
      glideOff()
      if (!s.moving) {
        if (!glided) return
        readPlace(element)
        sync()
        return
      }
      endLandingNow(true)
      s.moving = undefined
      if (stop && s.smooth && typeof element.scrollTo === 'function') {
        element.scrollTo({ top: element.scrollTop, behavior: 'instant' })
        s.expected = element.scrollTop
      }
      smoothOff()
      readPlace(element)
      sync()
    }
    /** A fold the reader toggled has drawn: one that left them at the end follows it again, from the next change on. */
    const foldSettles = () => {
      cancelAnimationFrame(s.folding)
      s.folding = requestAnimationFrame(() => {
        s.folding = requestAnimationFrame(() => {
          s.folding = 0
          const element = lane()
          if (!element || s.moving || s.mode !== 'anchored' || fromEnd(element) >= END_SLACK) return
          s.mode = 'follow'
          s.rested = element.scrollHeight
          s.unseen = false
          sync()
        })
      })
    }
    const beginLanding = (): BotScrollLanding => {
      const element = lane()
      s.landing += 1
      const own = s.landing
      s.moving = 'landing'
      s.mode = 'anchored'
      if (element) s.anchor = capture(element) ?? s.anchor
      sync()
      const isCurrent = () => s.landing === own && s.moving === 'landing'
      return {
        isCurrent,
        end: () => {
          if (!isCurrent()) return
          endLandingNow(false)
          // Where it left the chat counts as the reader's place: at the end (a message already in view there, or a
          // landing that failed) the chat follows the end again; higher up it holds what shows.
          const now = lane()
          if (now) readPlace(now)
          sync()
        }
      }
    }
    const handle: BotTranscriptScrollHandle = {
      beginLanding,
      scrollTo(top, behavior) {
        const element = lane()
        if (!element) return
        if (behavior === 'smooth' && typeof element.scrollTo === 'function') {
          smoothOn(element)
          element.scrollTo({ top, behavior: 'smooth' })
          return
        }
        if (typeof element.scrollTo === 'function' && s.smooth) {
          // Stops a smooth scroll of ours still on its way, which setting the position alone may not.
          element.scrollTo({ top, behavior: 'instant' })
          smoothOff()
          s.expected = s.lastTop = element.scrollTop
        } else write(element, top)
        // The chat now holds where this put it, before anything is drawn or measured again.
        if (s.mode === 'anchored') s.anchor = capture(element) ?? s.anchor
      },
      place(element, margin) {
        const transcriptElement = lane()
        if (!transcriptElement) return
        const top = () => element.getBoundingClientRect().top - transcriptElement.getBoundingClientRect().top
        write(transcriptElement, transcriptElement.scrollTop + top() - margin)
        anchorOn(element, top())
        sync()
      },
      holdPlace() {
        const element = lane()
        if (!element) return
        interrupt()
        s.mode = 'anchored'
        s.anchor = capture(element) ?? s.anchor
        foldSettles()
        sync()
      },
      foldAt(element) {
        const transcriptElement = lane()
        if (!transcriptElement) return
        interrupt()
        const offset = element.getBoundingClientRect().top - transcriptElement.getBoundingClientRect().top
        anchorOn(element, offset < 0 ? LANDING_MARGIN : offset)
        foldSettles()
        sync()
      },
      foldMoves(line, fits, rested) {
        const element = lane()
        if (!element) return
        if (!fits && s.mode === 'follow') {
          s.followed = line
          return
        }
        interrupt()
        s.mode = 'anchored'
        s.anchor = capture(element) ?? s.anchor
        void rested.then(foldSettles)
        sync()
      }
    }
    const reading = (on: boolean) => {
      const element = lane()
      if (!element || s.moving || s.mode !== (on ? 'follow' : 'held')) return
      if (on) {
        glideOff()
        s.anchor = capture(element)
        s.mode = 'held'
      } else {
        s.mode = 'follow'
        glide()
        settle()
      }
    }
    let findLanding: BotScrollLanding | undefined
    return {
      s, wasNear: () => near, lane, sync, settle, write, readPlace, interrupt, handle, foldSettles, endLandingNow, smoothOff, glide, glideOff, reopen, reading,
      onScroll(): { following: boolean; down: boolean } {
        const element = lane()
        if (!element) return { following: s.mode === 'follow' && !s.moving, down: true }
        const top = element.scrollTop
        const down = top >= s.lastTop
        const ours = s.expected !== undefined && Math.abs(top - s.expected) < 1
        s.expected = undefined
        if (ours && s.moving === 'landing') s.anchor = capture(element) ?? s.anchor
        if (!ours) {
          if (s.moving === 'end') {
            // Reaching the end finishes the way there; a scroll back up is the reader taking over.
            if (fromEnd(element) < 1) {
              s.moving = undefined
              smoothOff()
            } else if (top < s.lastTop - 1) interrupt()
          } else if (s.moving === 'landing') {
            // The landing's own scroll: the chat holds wherever it takes the reader.
            s.anchor = capture(element) ?? s.anchor
          } else readPlace(element)
        }
        s.lastTop = top
        mark(element)
        sync()
        return { following: s.mode === 'follow' && !s.moving, down }
      },
      followEnd(article: HTMLElement | null) {
        const element = lane()
        if (!element || s.mode !== 'follow' || s.moving) return
        if (article) s.followed = article
        if (gliding) return
        // Farther than a bubble grows in a frame: more was drawn with it (a message sent, a line of the composer gone).
        if (fromEnd(element) > GLIDE_FROM) glide()
        if (!gliding) followTo(element)
        mark(element)
        sync()
      },
      toEnd() {
        const element = lane()
        glideOff()
        endLandingNow(true)
        s.moving = undefined
        s.mode = 'follow'
        s.unseen = false
        s.followed = null
        s.rested = undefined
        if (element && fromEnd(element) >= 1) {
          if (!motionOff() && typeof element.scrollTo === 'function') {
            s.moving = 'end'
            smoothOn(element)
            element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
          } else write(element, element.scrollHeight)
        }
        sync()
      },
      beginLanding() { findLanding = beginLanding() },
      endLanding() {
        findLanding?.end()
        findLanding = undefined
      }
    }
  }, [transcript])

  // After every draw of the chat: a send from here goes to the end when the chat was there, and leaves a reader who had
  // scrolled up where they are; a reply is followed at the end and counted as unseen away from it; then the chat is put
  // back as its mode says.
  const { botId, lastSeq, newestReply, sent } = options
  useLayoutEffect(() => {
    const element = transcript.current
    if (!element) return
    const s = controller.s
    if (s.seen.botId !== botId) {
      // Another bot's chat in the same view: it opens at its end.
      controller.endLandingNow(false)
      controller.smoothOff()
      controller.reopen()
      Object.assign(s, { mode: 'follow', anchor: undefined, moving: undefined, followed: null, rested: undefined, unseen: false })
      s.seen = { botId, lastSeq: undefined, sent }
    } else if (sent > s.seen.sent && (s.mode !== 'anchored' || (!s.moving && controller.wasNear()))) {
      controller.smoothOff()
      // The chat glides to what they sent; with Go to latest still far from the end on its way, it is there at once.
      if (element.scrollHeight - element.scrollTop - element.clientHeight < element.clientHeight) controller.glide()
      Object.assign(s, { mode: 'follow', moving: undefined, followed: null, unseen: false })
    } else if (s.seen.lastSeq !== undefined && lastSeq !== undefined && lastSeq > s.seen.lastSeq) {
      const row = newestReply && element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(newestReply)}"]`)
      const article = row ? row.closest<HTMLElement>('article') ?? row : null
      if (s.mode !== 'anchored') {
        s.followed = article ?? s.followed
        if (s.mode === 'follow') controller.glide()
      }
      // A reply the chat stopped at as it streamed, posted now, is the one the reader is looking at: not unseen.
      else if (newestReply && (!article || s.anchor?.element !== article)) s.unseen = true
    }
    s.seen = { botId, lastSeq, sent }
    controller.settle()
  })

  // Anything that changes size after it is drawn (approval cards below the chat narrowing it, a picture or applet
  // loading, a bubble growing) is put back as the mode says. A `details` fold the reader opens (expired action reviews)
  // stays where they opened it. The reader's own scroll input stops a smooth scroll of ours.
  useLayoutEffect(() => {
    const element = transcript.current
    if (!element) return
    byLane.set(element, controller.handle)
    const s = controller.s
    const summary = (event: Event) => {
      const target = event.target instanceof Element ? event.target.closest('summary') : null
      if (target instanceof HTMLElement && element.contains(target)) controller.handle.foldAt(target)
    }
    // A wheel while a smooth scroll of ours runs is `smoothWheel`'s; any other ends what moves the chat.
    const wheel = () => { if (!s.smooth) controller.interrupt() }
    const input = () => controller.interrupt()
    const pointer = (event: PointerEvent) => { if (event.target === element) controller.interrupt() }
    const key = (event: KeyboardEvent) => {
      const target = event.target
      if (!SCROLL_KEYS.has(event.key) || (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)))) return
      controller.interrupt()
    }
    const ended = () => {
      controller.smoothOff()
      if (s.moving !== 'end') return
      // A smooth scroll to the end that stopped short of it (the chat grew on the way) finishes at once.
      s.moving = undefined
      controller.settle()
    }
    element.addEventListener('click', summary, true)
    element.addEventListener('wheel', wheel, { passive: true })
    element.addEventListener('touchstart', input, { passive: true })
    element.addEventListener('pointerdown', pointer)
    element.addEventListener('keydown', key)
    element.addEventListener('scrollend', ended)
    element.addEventListener(APPLET_OPENS_EVENT, controller.handle.holdPlace)
    const stopWatching = watchReading(element, controller.reading)
    const sizes = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => controller.settle(true))
    let rows: MutationObserver | undefined
    if (sizes) {
      sizes.observe(element)
      for (const child of Array.from(element.children)) sizes.observe(child)
      rows = new MutationObserver((changes) => {
        for (const change of changes) {
          change.addedNodes.forEach((node) => { if (node instanceof Element) sizes.observe(node) })
          change.removedNodes.forEach((node) => { if (node instanceof Element) sizes.unobserve(node) })
        }
      })
      rows.observe(element, { childList: true })
    }
    return () => {
      byLane.delete(element)
      element.removeEventListener('click', summary, true)
      element.removeEventListener('wheel', wheel)
      element.removeEventListener('touchstart', input)
      element.removeEventListener('pointerdown', pointer)
      element.removeEventListener('keydown', key)
      element.removeEventListener('scrollend', ended)
      element.removeEventListener(APPLET_OPENS_EVENT, controller.handle.holdPlace)
      stopWatching()
      cancelAnimationFrame(s.folding)
      controller.smoothOff()
      controller.glideOff()
      rows?.disconnect()
      sizes?.disconnect()
    }
  }, [controller, transcript])

  useLayoutEffect(() => {
    byBot.set(botId, controller.handle)
    return () => { if (byBot.get(botId) === controller.handle) byBot.delete(botId) }
  }, [botId, controller])

  return { away, unseen, landing, onScroll: controller.onScroll, followEnd: controller.followEnd, toEnd: controller.toEnd, beginLanding: controller.beginLanding, endLanding: controller.endLanding }
}
