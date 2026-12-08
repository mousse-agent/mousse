// @vitest-environment jsdom
/**
 * Taking the reader to a message of a bot chat (botMessageJump.ts): a far message is reached by a hop to a screen short
 * of it and a smooth scroll for the rest; the message lights only once the scroll stops, the rest of the chat dims
 * meanwhile, a newer jump takes over from an older one, and the light goes out on its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hopStart, jumpToMessage, LOCATING_CLASS, SHOWN_CLASS, SHOWN_MS } from '../../src/renderer/components/bots/botMessageJump'

describe('hopStart', () => {
  // Rows: [from, to, screen, where the jump starts (null: it scrolls the whole way)].
  const rows: Array<[string, number, number, number, number | null]> = [
    ['a message on screen', 1000, 1200, 500, null],
    ['two screens up exactly', 1000, 0, 500, null],
    ['far above: a screen below it', 30_000, 2_000, 500, 2_500],
    ['far below: a screen above it', 2_000, 30_000, 500, 29_500],
    ['a lane with no height', 30_000, 2_000, 0, null]
  ]
  it.each(rows)('%s', (_name, from, to, screen, start) => {
    expect(hopStart(from, to, screen)).toBe(start)
  })
})

/** A 500px transcript of 60,000px scrolled to `top`, and its rows; `scrollTo` records where it was asked to go. */
function lane(top: number) {
  const element = document.createElement('div')
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: 500 })
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 60_000 })
  element.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500, left: 0, right: 400, width: 400, x: 0, y: 0, toJSON: () => ({}) })
  element.scrollTop = top
  const smooth: number[] = []
  const instant: number[] = []
  element.scrollTo = ((options: ScrollToOptions) => { (options.behavior === 'smooth' ? smooth : instant).push(options.top!) }) as typeof element.scrollTo
  /** A row at `at` px from the transcript's top, 40px tall. */
  const row = (at: number) => {
    const child = document.createElement('article')
    child.getBoundingClientRect = () => {
      const y = at - element.scrollTop
      return { top: y, bottom: y + 40, height: 40, left: 0, right: 400, width: 400, x: 0, y, toJSON: () => ({}) }
    }
    element.append(child)
    return child
  }
  document.body.append(element)
  /** The smooth scroll ends at its target. */
  const arrive = () => {
    element.scrollTop = smooth.at(-1)!
    element.dispatchEvent(new Event('scrollend'))
  }
  return { element, smooth, instant, row, arrive }
}

const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.textContent = ''
})

describe('jumpToMessage', () => {
  it('hops to a screen short of a far message, scrolls the rest, and lights it only once the scroll stops', async () => {
    const chat = lane(30_000)
    const target = chat.row(2_000)
    const other = chat.row(29_000)
    const jump = jumpToMessage(chat.element, target)
    await flush()
    // Centred: 2,000 + 20 - 250. The hop leaves it a screen above the view, then the smooth scroll brings it in.
    expect(chat.smooth).toEqual([1_770])
    expect(chat.element.scrollTop).toBe(2_270)
    expect(target.classList.contains(SHOWN_CLASS)).toBe(false)
    chat.arrive()
    await jump
    expect(target.classList.contains(SHOWN_CLASS)).toBe(true)
    expect(other.classList.contains(SHOWN_CLASS)).toBe(false)
    expect(chat.element.classList.contains(LOCATING_CLASS)).toBe(true)
  })

  it('scrolls a near message the whole way, without a hop', async () => {
    const chat = lane(1_000)
    const target = chat.row(1_400)
    const jump = jumpToMessage(chat.element, target)
    await flush()
    expect(chat.element.scrollTop).toBe(1_000)
    expect(chat.smooth).toEqual([1_170])
    chat.arrive()
    await jump
    expect(target.classList.contains(SHOWN_CLASS)).toBe(true)
  })

  it('a newer jump takes over: only its message lights', async () => {
    const chat = lane(30_000)
    const first = chat.row(2_000)
    const second = chat.row(29_400)
    const older = jumpToMessage(chat.element, first)
    await flush()
    const newer = jumpToMessage(chat.element, second)
    await flush()
    chat.arrive()
    await Promise.all([older, newer])
    expect(first.classList.contains(SHOWN_CLASS)).toBe(false)
    expect(second.classList.contains(SHOWN_CLASS)).toBe(true)
  })

  it('a newer jump to a message already in place stops the older smooth scroll, so it stays in view', async () => {
    const chat = lane(30_000)
    const far = chat.row(2_000)
    const older = jumpToMessage(chat.element, far)
    await flush()
    // The older jump hopped to 2,270 and is scrolling on; a row centred there needs no scroll of its own.
    const here = chat.row(2_500)
    await jumpToMessage(chat.element, here)
    // Stopped, then held again a frame later (Chromium can move it once more after the first stop).
    expect(chat.instant).toEqual([2_270, 2_270])
    expect(here.classList.contains(SHOWN_CLASS)).toBe(true)
    chat.element.dispatchEvent(new Event('scrollend'))
    await older
    expect(far.classList.contains(SHOWN_CLASS)).toBe(false)
  })

  it('the light and the dimming go out on their own', async () => {
    const chat = lane(1_000)
    const target = chat.row(1_230)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // Already centred: nothing to scroll, so it lights at once.
    await jumpToMessage(chat.element, target)
    expect(target.classList.contains(SHOWN_CLASS)).toBe(true)
    expect(chat.instant).toEqual([])
    vi.advanceTimersByTime(SHOWN_MS)
    expect(target.classList.contains(SHOWN_CLASS)).toBe(false)
    expect(chat.element.classList.contains(LOCATING_CLASS)).toBe(false)
  })
})
