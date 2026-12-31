// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppTooltip } from '../../src/renderer/components/AppTooltip'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let send: HTMLButtonElement
let titleBar: HTMLDivElement

beforeEach(() => {
  vi.useFakeTimers()
  host = document.createElement('div')
  send = document.createElement('button')
  send.title = 'Send'
  titleBar = document.createElement('div')
  document.body.append(host, send, titleBar)
  root = createRoot(host)
  act(() => root.render(createElement(AppTooltip)))
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
})

const fire = (target: EventTarget, type: string) => act(() => { target.dispatchEvent(new Event(type, { bubbles: true })) })
const move = (from: Element, to: Element, buttons = 0) => act(() => {
  from.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: to, buttons }))
  to.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: from, buttons }))
})
const wait = (ms = 500) => act(() => { vi.advanceTimersByTime(ms) })
const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent ?? null
const flushObserver = () => act(async () => { await Promise.resolve() })
const hoverSend = () => {
  fire(send, 'pointerover')
  act(() => { vi.advanceTimersByTime(400) })
}

describe('the app tooltip', () => {
  it('shows the title of the element under the pointer', () => {
    hoverSend()
    expect(tooltip()).toBe('Send')
    expect(send.hasAttribute('title')).toBe(false)
  })

  it('closes on a key press and stays closed when the button changes under it', async () => {
    hoverSend()
    fire(document, 'keydown')
    expect(tooltip()).toBeNull()
    // Send turns into Stop and back while the run starts and ends.
    send.title = 'Stop'
    await flushObserver()
    send.title = 'Send'
    await flushObserver()
    expect(tooltip()).toBeNull()
    // The title is put back once the pointer leaves.
    fire(send, 'pointerout')
    expect(send.getAttribute('title')).toBe('Send')
  })

  it('closes on a click', () => {
    hoverSend()
    fire(send, 'pointerdown')
    expect(tooltip()).toBeNull()
  })

  it('closes when the pointer reaches an element without a title', () => {
    hoverSend()
    fire(titleBar, 'pointerover')
    wait()
    expect(tooltip()).toBeNull()
    expect(send.getAttribute('title')).toBe('Send')
  })

  it.each([false, true])('stays open across the gap and on the tooltip (gap has a title: %s)', (titledGap) => {
    if (titledGap) titleBar.title = 'Nearby control'
    hoverSend()
    const bubble = document.querySelector('[role="tooltip"]')!

    move(send, titleBar)
    wait(250)
    expect(tooltip()).toBe('Send')
    move(titleBar, bubble)
    wait(5000)
    fire(bubble, 'pointerdown')
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true })) })
    fire(window, 'blur')
    expect(tooltip()).toBe('Send')

    move(bubble, titleBar)
    wait()
    expect(tooltip()).toBe(titledGap ? 'Nearby control' : null)
    expect(send.title).toBe('Send')
  })

  it('closes with Escape while the pointer is on the tooltip', () => {
    hoverSend()
    move(send, document.querySelector('[role="tooltip"]')!)
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(tooltip()).toBeNull()
  })

  it.each([false, true])('keeps the tooltip open during a drag outside (release inside: %s)', (releaseInside) => {
    hoverSend()
    const bubble = document.querySelector('[role="tooltip"]')!
    move(send, bubble)
    act(() => { bubble.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1 })) })
    move(bubble, titleBar, 1)
    wait()
    expect(tooltip()).toBe('Send')

    if (releaseInside) move(titleBar, bubble, 1)
    const releaseTarget = releaseInside ? bubble : titleBar
    act(() => { releaseTarget.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })) })
    wait()
    expect(tooltip()).toBe(releaseInside ? 'Send' : null)
  })

  it('closes when its element is removed', async () => {
    hoverSend()
    send.remove()
    await flushObserver()
    expect(tooltip()).toBeNull()
  })

  it('shows the title of a titled element inside another one, and the outer one again on the way back', () => {
    // A bot's sidebar row names the bot; the computer badge in it says where the bot lives.
    const row = document.createElement('button')
    row.title = 'Helper'
    const badge = document.createElement('span')
    badge.title = 'Lives on Office PC'
    const name = document.createElement('span')
    row.append(name, badge)
    document.body.append(row)
    fire(name, 'pointerover')
    wait()
    expect(tooltip()).toBe('Helper')
    move(name, badge)
    wait()
    expect(tooltip()).toBe('Lives on Office PC')
    // Neither title is left for the native bubble while the pointer is on the badge.
    expect(badge.hasAttribute('title')).toBe(false)
    expect(row.hasAttribute('title')).toBe(false)
    move(badge, name)
    wait()
    expect(badge.getAttribute('title')).toBe('Lives on Office PC')
    expect(tooltip()).toBe('Helper')
    move(name, titleBar)
    wait()
    expect(tooltip()).toBeNull()
    expect(row.getAttribute('title')).toBe('Helper')
  })

  it('shows to the keyboard what asks for it, also where that had to scroll to it', () => {
    // jsdom does not know who moved the focus.
    const matches = send.matches.bind(send)
    send.matches = (selector: string) => matches(selector.replace(':focus-visible', ':focus'))
    act(() => send.focus())
    expect(tooltip()).toBeNull()
    act(() => send.blur())
    send.dataset.tooltipOnFocus = ''
    act(() => send.focus())
    expect(tooltip()).toBe('Send')
    fire(window, 'scroll')
    expect(tooltip()).toBe('Send')
    act(() => send.blur())
    expect([tooltip(), send.title]).toEqual([null, 'Send'])
  })

  it('scrolls when it is long, and begins at its first line the next time', () => {
    hoverSend()
    const bubble = () => document.querySelector<HTMLElement>('[role="tooltip"]')!
    bubble().scrollTop = 40
    act(() => void bubble().dispatchEvent(new Event('scroll')))
    expect([tooltip(), bubble().scrollTop]).toEqual(['Send', 40])
    titleBar.title = 'Another'
    move(send, titleBar)
    wait()
    expect([tooltip(), bubble().scrollTop]).toEqual(['Another', 0])
  })

  it('follows a title that changes while it shows', async () => {
    hoverSend()
    send.title = 'Queue'
    await flushObserver()
    expect(tooltip()).toBe('Queue')
  })
})

describe('tooltips inside a small popover', () => {
  const rect = (left: number, top: number, width: number, height: number) => () =>
    ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

  it('opens beside the popover, lined up with the hovered row, never over it', () => {
    const popover = document.createElement('div')
    popover.dataset.tooltipPlacement = 'outside'
    popover.getBoundingClientRect = rect(400, 100, 300, 200)
    const row = document.createElement('li')
    row.title = 'To do: item one'
    row.getBoundingClientRect = rect(410, 160, 280, 20)
    popover.append(row)
    document.body.append(popover)
    const tipRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return this.getAttribute('role') === 'tooltip' ? rect(0, 0, 120, 24)() : tipRect.call(this)
    }
    try {
      fire(row, 'pointerover')
      wait(400)
      const tip = document.querySelector<HTMLElement>('[role="tooltip"]')!
      expect(tip.textContent).toBe('To do: item one')
      // Right of the popover's right edge (700) plus the gap, centred on the row (170).
      expect(tip.style.left).toBe('708px')
      expect(tip.style.top).toBe('158px')
    } finally {
      HTMLElement.prototype.getBoundingClientRect = tipRect
    }
  })
})
