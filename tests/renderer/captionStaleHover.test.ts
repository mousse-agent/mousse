// @vitest-environment jsdom
/**
 * Minimize takes the window away from under the pointer, so Chromium never sees the pointer leave the button and
 * draws it hovered when the window comes back. The caption buttons drop their hover look from the moment the window
 * loses focus until the pointer really moves or presses; a move to the old spot is Chromium's replay, not the person.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WindowCaptionButtons } from '../../src/renderer/components/WindowCaptionButtons'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = {
    platform: 'win32',
    window: {
      isMaximized: () => Promise.resolve(false),
      onMaximizedChange: () => () => {},
      minimize: () => Promise.resolve(),
      maximize: () => Promise.resolve(),
      close: () => Promise.resolve()
    }
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(WindowCaptionButtons)))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const staleButtons = () => [...host.querySelectorAll('button')].filter((button) => button.classList.contains('titlebar-caption-stale')).map((button) => button.getAttribute('aria-label'))
const move = (x: number, y: number) => act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y })) })

it('drops the hover look of every caption button when the window loses focus under the pointer', () => {
  move(1300, 12)
  expect(staleButtons()).toEqual([])
  act(() => { window.dispatchEvent(new Event('blur')) })
  expect(staleButtons()).toEqual(['Minimize', 'Maximize', 'Close'])
})

it('keeps it off for a move to the old spot, and gives it back on a real move', () => {
  move(1300, 12)
  act(() => { window.dispatchEvent(new Event('blur')) })
  move(1300, 12)
  expect(staleButtons()).toHaveLength(3)
  move(1301, 12)
  expect(staleButtons()).toEqual([])
})

it('gives it back on a press, and when no move was seen before the window lost focus', () => {
  act(() => { window.dispatchEvent(new Event('blur')) })
  expect(staleButtons()).toHaveLength(3)
  move(1300, 12)
  expect(staleButtons()).toEqual([])
  act(() => { window.dispatchEvent(new Event('blur')) })
  act(() => { window.dispatchEvent(new MouseEvent('pointerdown', { clientX: 1300, clientY: 12 })) })
  expect(staleButtons()).toEqual([])
})
