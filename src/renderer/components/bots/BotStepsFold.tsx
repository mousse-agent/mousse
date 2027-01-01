import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { motionOff, scaleMotionMs } from '../../lib/motion'
import { botTranscriptScroll } from './useBotTranscriptScroll'

/** How long the steps take to open and to close, and a step to fade in, before the speed scale. */
const OPEN_MS = 260
const CLOSE_MS = 180
const STEP_MS = 180
/** Each step starts this long after the one above it; the last of many no later than `STEPS_MS` after the first. */
const STEP_GAP_MS = 38
const STEPS_MS = 300
const EASE = 'cubic-bezier(.5, 1, .89, 1)'

/**
 * Where a reply's steps or reminders open, under its time (or a reminder's words, under its name): the box grows down from there while its rows build one by one, and the
 * bubble widens along with it when they are wider than its words. A click on the way turns it round from where it is;
 * with motion off it is there, or gone, at once. While the steps fit in view under the time, the time stays where it was
 * clicked; else the chat's end brings them into view (`foldMoves`).
 *
 * `onMove`: true as it starts to move, laid out at its full size; false once it rests.
 */
export function BotStepsFold({ open, bubble, onMove, children }: { open: boolean; bubble: RefObject<HTMLElement | null>; onMove(moving: boolean): void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const moves = useRef<Animation[]>([])
  const was = useRef(open)
  const told = useRef(onMove)
  told.current = onMove
  // Closing, the steps are drawn until the box has shut.
  const [drawn, setDrawn] = useState(open)
  if (open && !drawn) setDrawn(true)

  useLayoutEffect(() => {
    const fold = box.current
    const rows = inner.current
    const around = bubble.current
    if (was.current === open) return
    was.current = open
    if (!fold || !rows || !around) return
    const turned = moves.current.length > 0
    const from = { height: open && !turned ? 0 : fold.getBoundingClientRect().height, width: around.getBoundingClientRect().width, opacity: Number(getComputedStyle(rows).opacity) }
    const rest = () => {
      for (const move of moves.current) move.cancel()
      moves.current = []
      fold.classList.remove('is-moving')
      rows.style.width = ''
    }
    rest()
    told.current(true)
    const full = { height: fold.getBoundingClientRect().height, width: around.getBoundingClientRect().width }
    const lane = fold.closest('.chat-transcript')
    const line = fold.previousElementSibling as HTMLElement
    const fits = open && !!lane && fold.getBoundingClientRect().bottom <= lane.getBoundingClientRect().bottom
    // Shut, it keeps its last frame until it is gone (below), or it would show once more in full.
    const over = () => {
      if (!open) return setDrawn(false)
      rest()
      told.current(false)
    }
    if (motionOff() || typeof fold.animate !== 'function') {
      botTranscriptScroll(lane)?.foldMoves(line, fits, Promise.resolve())
      over()
      return
    }
    // Laid out once, at its full width: no row wraps anew while the bubble widens.
    rows.style.width = `${rows.getBoundingClientRect().width}px`
    // How wide the bubble is without the steps. Not measured by hiding them: a shorter chat scrolls back at once.
    fold.style.contain = 'inline-size'
    const bare = around.getBoundingClientRect().width
    fold.style.contain = ''
    if (open && !turned) from.width = bare
    const to = open ? full : { height: 0, width: bare }
    fold.classList.add('is-moving')
    const timing = { duration: scaleMotionMs(open ? OPEN_MS : CLOSE_MS), easing: EASE, fill: 'both' } as const
    const started = [fold.animate([{ height: `${from.height}px` }, { height: `${to.height}px` }], timing)]
    if (Math.abs(from.width - to.width) > 0.5) started.push(around.animate([{ width: `${from.width}px` }, { width: `${to.width}px` }], timing))
    if (!open || turned) started.push(rows.animate([{ opacity: from.opacity }, { opacity: open ? 1 : 0 }], timing))
    else {
      const steps = Array.from(rows.querySelectorAll('.bot-rail > li, .bot-step-commands, .bot-reminder-row, .bot-reminders-worked'))
      const gap = Math.min(STEP_GAP_MS, STEPS_MS / steps.length)
      steps.forEach((step, index) => started.push(step.animate([{ opacity: 0, transform: 'translateY(-5px)' }, { opacity: 1, transform: 'none' }], { ...timing, duration: scaleMotionMs(STEP_MS), delay: scaleMotionMs(index * gap) })))
    }
    moves.current = started
    // One that is turned round, or whose message goes, never gets there.
    const rested = new Promise<void>((done) => { void Promise.all(started.map((move) => move.finished)).then(() => { over(); done() }, () => undefined) })
    botTranscriptScroll(lane)?.foldMoves(line, fits, rested)
  }, [open, bubble])

  const shown = useRef(drawn)
  useLayoutEffect(() => {
    if (shown.current && !drawn) {
      for (const move of moves.current) move.cancel()
      moves.current = []
      told.current(false)
    }
    shown.current = drawn
  }, [drawn])
  useLayoutEffect(() => () => { for (const move of moves.current) move.cancel() }, [])

  return drawn && <div ref={box} className="bot-steps-fold" inert={!open}><div ref={inner}>{children}</div></div>
}
