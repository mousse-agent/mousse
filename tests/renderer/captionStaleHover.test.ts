// @vitest-environment jsdom
/**
 * Minimize takes the window away from under the pointer, so Chromium never sees the pointer leave the button and
 * draws it hovered when the window comes back. The caption buttons drop their hover look from the moment the window
 * is hidden until the pointer really moves or presses; a move of the same pointer to the old spot is Chromium's
 * replay, not the person. Losing focus alone (focus moving into a webview) keeps a real hover.
 *
 * jsdom has no :hover, so these tests check when the buttons are marked; the PR shows the look in the real window.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WindowCaptionButtons } from '../../src/renderer/components/WindowCaptionButtons'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let visibility: DocumentVisibilityState = 'visible'

beforeEach(() => {
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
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

const buttons = () => [...host.querySelectorAll('button')]
const staleCount = () => buttons().filter((button) => button.classList.contains('titlebar-caption-stale')).length
const move = (x: number, y: number, pointerType = 'mouse') =>
  act(() => { window.dispatchEvent(Object.assign(new MouseEvent('pointermove', { clientX: x, clientY: y }), { pointerType })) })
const setVisibility = (next: DocumentVisibilityState) => act(() => {
  visibility = next
  document.dispatchEvent(new Event('visibilitychange'))
})
const minimizeAndRestore = () => {
  setVisibility('hidden')
  setVisibility('visible')
}

it('drops the hover look of every caption button after the window is minimized under the pointer', () => {
  move(1300, 12)
  expect(buttons().length).toBeGreaterThan(0)
  expect(staleCount()).toBe(0)
  minimizeAndRestore()
  expect(staleCount()).toBe(buttons().length)
})

it('keeps it off for the same pointer at the old spot, and gives it back on a real move', () => {
  move(1300, 12)
  minimizeAndRestore()
  move(1300, 12)
  expect(staleCount()).toBe(buttons().length)
  move(1301, 12)
  expect(staleCount()).toBe(0)
})

it('gives it back for another pointer at the old spot, a press, or when no move was seen before', () => {
  move(1300, 12)
  minimizeAndRestore()
  move(1300, 12, 'pen')
  expect(staleCount()).toBe(0)

  minimizeAndRestore()
  act(() => { window.dispatchEvent(new MouseEvent('pointerdown', { clientX: 1300, clientY: 12 })) })
  expect(staleCount()).toBe(0)

  act(() => root.unmount())
  root = createRoot(host)
  act(() => root.render(createElement(WindowCaptionButtons)))
  minimizeAndRestore()
  expect(staleCount()).toBe(buttons().length)
  move(1300, 12)
  expect(staleCount()).toBe(0)
})

it('keeps a real hover when only focus leaves the page, as when a webview takes focus', () => {
  move(1300, 12)
  act(() => { window.dispatchEvent(new Event('blur')) })
  expect(staleCount()).toBe(0)
})
