// @vitest-environment jsdom
/**
 * The arrows of a row of pictures (PictureCarousel.tsx) always move it. The last pictures never reach the row's start, so
 * "Previous" at the end has to skip the ones that would leave the row where it is. The real component over a laid-out row.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PictureCarousel } from '../../src/renderer/components/ui/PictureCarousel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const COUNT = 6
const STEP = 100
const SHOWN = 260
let root: Root
let host: HTMLElement
let track: HTMLElement

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  const row = (count: number) => root.render(createElement(PictureCarousel, { count, label: 'Pictures', children: Array.from({ length: count }, (_, i) => createElement('i', { key: i })) }))
  await act(async () => row(COUNT - 1))
  // jsdom lays nothing out: the row is given its sizes, and measures them when a picture is added.
  track = host.querySelector('.picture-carousel-track')!
  let left = 0
  Object.defineProperties(track, {
    clientWidth: { value: SHOWN },
    scrollWidth: { value: COUNT * STEP },
    scrollLeft: { get: () => left, set: (to: number) => { left = Math.max(0, Math.min(COUNT * STEP - SHOWN, to)); track.dispatchEvent(new Event('scroll')) } }
  })
  track.scrollTo = ((to: ScrollToOptions) => { track.scrollLeft = to.left ?? 0 }) as typeof track.scrollTo
  await act(async () => row(COUNT))
  ;[...track.children].forEach((slide, i) => Object.defineProperty(slide, 'offsetLeft', { value: i * STEP }))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const arrow = (name: 'Next' | 'Previous') => host.querySelector<HTMLButtonElement>(`[aria-label="${name} picture"]`)
const press = (name: 'Next' | 'Previous') => act(async () => arrow(name)!.click())

it('goes a picture on with each press, and offers no way on at the end', async () => {
  expect(arrow('Previous')).toBeNull()
  await press('Next')
  expect(track.scrollLeft).toBe(100)
  while (arrow('Next')) await press('Next')
  expect(track.scrollLeft).toBe(COUNT * STEP - SHOWN)
})

it('moves back from the end with the first press', async () => {
  await act(async () => { track.scrollLeft = COUNT * STEP })
  expect(track.scrollLeft).toBe(340)
  await press('Previous')
  expect(track.scrollLeft).toBe(300)
  await press('Previous')
  expect(track.scrollLeft).toBe(200)
})
