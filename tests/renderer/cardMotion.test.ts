// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { followCards } from '../../src/renderer/components/netEngine/page/cardMotion'
import { setAnimationSpeed } from '../../src/renderer/lib/motion'

/** Where an element is laid out; jsdom has no layout, nor `animate`. */
const place = (el: HTMLElement, box: { top?: number; left?: number; width?: number; height?: number }) => {
  for (const [name, value] of [['offsetTop', box.top], ['offsetLeft', box.left], ['offsetWidth', box.width], ['offsetHeight', box.height]] as const) {
    if (value !== undefined) Object.defineProperty(el, name, { configurable: true, value })
  }
  el.toggleAttribute('data-moved')
}

let page: HTMLElement
let stop: () => void
let ran: { on: Element; from: Keyframe; to: Keyframe; ms: number; cancel: ReturnType<typeof vi.fn>; progress: number | null }[]
const get = (selector: string) => page.querySelector<HTMLElement>(selector)!
/** What started moving since the last look. */
const moves = async () => {
  await Promise.resolve()
  return ran.splice(0)
}

beforeEach(() => {
  ran = []
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  HTMLElement.prototype.animate = function (this: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    const run = { on: this, from: frames[0]!, to: frames[1]!, ms: Number(timing.duration), cancel: vi.fn(), progress: 0 as number | null }
    ran.push(run)
    return { cancel: run.cancel, effect: { getComputedTiming: () => ({ progress: run.progress }) } } as unknown as Animation
  } as never
  document.body.innerHTML = `<div class="dp">
    <div class="dp-duo"><section data-card="there"><i class="dp-surface"></i><div class="dp-clip"></div></section><div class="dp-mid"></div></div>
    <div class="after"></div>
  </div>`
  page = document.querySelector<HTMLElement>('.dp')!
  place(get('[data-card]'), { top: 0, left: 400, width: 248, height: 150 })
  place(get('.dp-mid'), { top: 50, left: 248, width: 152, height: 50 })
  place(get('.dp-duo'), { height: 150 })
  stop = followCards(page)
})
afterEach(() => {
  stop()
  setAnimationSpeed('normal')
  vi.unstubAllGlobals()
  delete (HTMLElement.prototype as { animate?: unknown }).animate
})

/** The computer's card becomes a phone: narrower and taller, at the same right edge. */
const becomePhone = () => {
  place(get('[data-card]'), { left: 520, width: 128, height: 270 })
  place(get('.dp-mid'), { top: 110, width: 272 })
  place(get('.dp-duo'), { height: 300 })
}

describe('cards that change shape on the Devices page', () => {
  it('goes from the old shape to the new, with its contents cut to it and everything on one clock', async () => {
    becomePhone()
    const now = await moves()
    expect(now.map((run) => run.on)).toEqual([get('.dp-surface'), get('.dp-clip'), get('.dp-mid'), get('.after')])
    expect(now[0]).toMatchObject({ from: { inset: '0px 0px 120px -120px' }, to: { inset: '0px' } })
    expect(now[1]!.from.clipPath).toContain('inset(0px 0px 120px -120px')
    // What is between the cards keeps to their middle, and what is under them to their lower edge.
    expect(now[2]!.from).toEqual({ translate: '0 -60px' })
    expect(now[3]!.from).toEqual({ translate: '0 -150px' })
    expect(new Set(now.map((run) => run.ms))).toEqual(new Set([200]))
  })

  it('goes on from where a card is seen when it changes again on its way', async () => {
    becomePhone()
    const first = await moves()
    for (const run of first) run.progress = 0.5
    place(get('[data-card]'), { left: 400, width: 248, height: 150 })
    const back = await moves()
    expect(first[0]!.cancel).toHaveBeenCalled()
    // Half way it was 210 tall and began at 460.
    expect(back.find((run) => run.on === get('.dp-surface'))!.from).toEqual({ inset: '0px 0px -60px 60px' })
  })

  it('moves nothing for a change of words, a new part, or with motion off', async () => {
    get('.dp-clip').textContent = 'Connected'
    page.append(document.createElement('p'))
    expect(await moves()).toEqual([])
    setAnimationSpeed('off')
    becomePhone()
    expect(await moves()).toEqual([])
  })
})
