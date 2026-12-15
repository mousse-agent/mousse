// @vitest-environment jsdom
/**
 * The Threads list and its Working section share the sidebar's height (threadsSidebarSectionFocus.ts): the section of
 * the thread the pointer rests on takes most of it, and with the pointer away the open thread's section does. Only a
 * thread row counts, nothing switches near the Working heading, nor while a resize still slides or a button is held.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HOVER_REST_MS, KEEP_OUT_PX, SETTLE_MS, sectionAt, useSectionFocus, useWorkingCrowded, useWorkingPeek, LIST_PEEK_PX, WORKING_PEEK_PX, type SidebarSection } from '../../src/renderer/components/threadsSidebarSectionFocus'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
let pointAt: Element | null = null

function Sidebar({ enabled = true, opened = null }: { enabled?: boolean; opened?: SidebarSection | null }) {
  const aside = useRef<HTMLElement>(null)
  const focus = useSectionFocus(aside, enabled, opened)
  return createElement('aside', { ref: aside, 'data-section-focus': focus ?? undefined },
    createElement('div', { className: 'threads-sidebar-scroll' },
      createElement('div', { className: 'threads-sidebar-thread', 'data-thread-id': 'a', id: 'list-row' }, 'house stuff'),
      createElement('div', { id: 'list-gap' }, '')),
    createElement('section', { className: 'threads-sidebar-working' },
      createElement('div', { className: 'threads-sidebar-heading', id: 'heading' }, 'Working · 1'),
      createElement('div', { className: 'threads-sidebar-thread', 'data-thread-id': 'b', id: 'work-row' }, 'UI Thread')))
}

const $ = (id: string) => host.querySelector<HTMLElement>(`#${id}`)!
const aside = () => host.querySelector('aside')!
const focus = () => aside().getAttribute('data-section-focus')
const pointer = (type: string, target: Element, y = 300) => act(() => {
  pointAt = target
  target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { clientX: 10, clientY: y }))
})
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  pointAt = null
  document.elementFromPoint = () => pointAt
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

function show(props: { enabled?: boolean; opened?: SidebarSection | null } = {}) {
  act(() => root.render(createElement(Sidebar, props)))
  // The heading sits at 200–228px; rows are far from it unless a test moves the pointer there.
  $('heading').getBoundingClientRect = () => ({ top: 200, bottom: 228, left: 0, right: 300, width: 300, height: 28, x: 0, y: 200, toJSON: () => ({}) })
}

it('grows the section of the thread the pointer rests on, after a short rest', () => {
  show()
  expect(focus()).toBeNull()
  pointer('pointermove', $('work-row'))
  wait(HOVER_REST_MS - 10)
  expect(focus()).toBeNull()
  wait(20)
  expect(focus()).toBe('working')
})

it('ignores empty space and the band around the Working heading', () => {
  show()
  pointer('pointermove', $('list-gap'))
  wait(HOVER_REST_MS + 10)
  expect(focus()).toBeNull()
  // A row just under the heading, inside the keep-out band.
  pointer('pointermove', $('work-row'), 228 + KEEP_OUT_PX - 4)
  wait(HOVER_REST_MS + 10)
  expect(focus()).toBeNull()
})

it('does not switch again while the last resize still slides, then follows the pointer', () => {
  show()
  pointer('pointermove', $('work-row'))
  wait(HOVER_REST_MS + 10)
  expect(focus()).toBe('working')
  pointer('pointermove', $('list-row'))
  wait(HOVER_REST_MS + 10)
  expect(focus()).toBe('working')
  wait(SETTLE_MS)
  expect(focus()).toBe('list')
})

it('does not switch while a button is held, so a press never lands on a row that moved', () => {
  show()
  pointer('pointerdown', $('work-row'))
  pointer('pointermove', $('work-row'))
  wait(HOVER_REST_MS + SETTLE_MS)
  expect(focus()).toBeNull()
  act(() => { window.dispatchEvent(new Event('pointerup')) })
  wait(HOVER_REST_MS + 10)
  expect(focus()).toBe('working')
})

it('settles on the open thread’s section once the pointer leaves', () => {
  show({ opened: 'list' })
  expect(focus()).toBe('list')
  pointer('pointermove', $('work-row'))
  wait(HOVER_REST_MS + 10)
  expect(focus()).toBe('working')
  pointer('pointerleave', aside())
  expect(focus()).toBe('list')
})

it('forgets the pointer’s choice while disabled, so enabled again it follows the open thread', () => {
  show({ opened: 'list' })
  pointer('pointermove', $('work-row'))
  wait(HOVER_REST_MS + 10)
  expect(focus()).toBe('working')
  show({ enabled: false, opened: 'list' })
  expect(focus()).toBeNull()
  show({ enabled: true, opened: 'list' })
  expect(focus()).toBe('list')
})

it('does not choose from its last place inside after a press released outside', () => {
  show({ opened: 'list' })
  pointer('pointerdown', $('work-row'))
  pointer('pointermove', $('work-row'))
  // It leaves; the last place inside still lies over a Working row.
  act(() => { aside().dispatchEvent(new Event('pointerleave')) })
  act(() => { window.dispatchEvent(new Event('pointerup')) })
  wait(HOVER_REST_MS + SETTLE_MS)
  expect(focus()).toBe('list')
})

it('keeps the section a keyboard focus chose, over a hover still waiting', () => {
  show()
  pointer('pointermove', $('list-row'))
  const row = $('work-row')
  row.tabIndex = 0
  const matches = row.matches.bind(row)
  row.matches = (selector: string) => selector === ':focus-visible' || matches(selector)
  act(() => row.focus())
  expect(focus()).toBe('working')
  wait(HOVER_REST_MS + SETTLE_MS + 100)
  expect(focus()).toBe('working')
})

it('chooses nothing without an open Working section beside the list', () => {
  show({ enabled: false, opened: 'working' })
  pointer('pointermove', $('work-row'))
  wait(HOVER_REST_MS + SETTLE_MS)
  expect(focus()).toBeNull()
})

it('reads a row’s section only on a thread row', () => {
  show()
  expect(sectionAt($('list-row'), 500, null)).toBe('list')
  expect(sectionAt($('work-row'), 500, null)).toBe('working')
  expect(sectionAt($('list-gap'), 500, null)).toBeNull()
})

// The Working section takes part only when it holds more threads than it shows at rest (35% of the window): with every
// thread already shown there is nothing to grow for, and shrinking it would only cut a row in half.
function Crowded({ open = true }: { open?: boolean }) {
  const aside = useRef<HTMLElement>(null)
  const { crowded, full } = useWorkingCrowded(aside, open)
  return createElement('aside', { ref: aside, 'data-crowded': String(crowded), 'data-full': String(full) },
    createElement('section', { className: 'threads-sidebar-working', id: 'crowd-section' },
      createElement('div', { className: 'threads-sidebar-heading' }, 'Working · 2'),
      createElement('div', { className: 'threads-sidebar-working-scroll', id: 'crowd-scroll' })))
}

function measureCrowded(rowsHeight: number, open = true) {
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.id === 'crowd-scroll' ? rowsHeight : 0 })
  // The section shows a 32px heading and padding over 100px of its rows.
  const offsetHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.id === 'crowd-section' ? 132 : 0 })
  const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.id === 'crowd-scroll' ? 100 : 0 })
  act(() => root.render(createElement(Crowded, { open })))
  act(() => { window.dispatchEvent(new Event('resize')) })
  return { crowded: () => aside().getAttribute('data-crowded'), restore: () => { scrollHeight.mockRestore(); offsetHeight.mockRestore(); clientHeight.mockRestore() } }
}

it('leaves a Working section that shows all its threads alone, and resizes one that hides some', () => {
  window.innerHeight = 800 // a resting Working section shows 280px
  const two = measureCrowded(2 * 52)
  expect(two.crowded()).toBe('false')
  two.restore()
  // Its heading and padding count: rows that fit 280px alone, but not beside them, hide a row.
  const nearly = measureCrowded(270)
  expect(nearly.crowded()).toBe('true')
  nearly.restore()
  const many = measureCrowded(8 * 52)
  expect(many.crowded()).toBe('true')
  // Grown, it slides to exactly its rows' end: heading and padding plus every row.
  expect(aside().getAttribute('data-full')).toBe(String(32 + 8 * 52))
  many.restore()
})

it('measures again when the window changes height, and not while Working is closed', () => {
  window.innerHeight = 800
  const rows = measureCrowded(4 * 52)
  expect(rows.crowded()).toBe('false')
  act(() => { window.innerHeight = 500; window.dispatchEvent(new Event('resize')) })
  expect(rows.crowded()).toBe('true')
  rows.restore()
  const closed = measureCrowded(8 * 52, false)
  expect(closed.crowded()).toBe('false')
  closed.restore()
})

// While the list is in use, a crowded Working section shrinks only as far as the list needs: a short list beside it
// would otherwise leave an empty gap between its last thread and Working.
function Peek() {
  const aside = useRef<HTMLElement>(null)
  const { peek, reach } = useWorkingPeek(aside, true)
  return createElement('aside', { ref: aside, 'data-peek': String(peek), 'data-reach': String(reach) },
    createElement('div', { className: 'threads-sidebar-scroll', id: 'peek-list' }),
    createElement('section', { className: 'threads-sidebar-working', id: 'peek-section' }))
}

function measurePeek(listRowsHeight: number) {
  // The list starts at 100px and Working ends at 800px: 700px for the two to share.
  const box = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) })
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.id === 'peek-list' ? box(100, 400) : this.id === 'peek-section' ? box(500, 800) : box(0, 0)
  })
  const rows = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.id === 'peek-list' ? listRowsHeight : 0 })
  act(() => root.render(createElement(Peek)))
  act(() => { window.dispatchEvent(new Event('resize')) })
  return { peek: () => aside().getAttribute('data-peek'), restore: () => { rect.mockRestore(); rows.mockRestore() } }
}

it('shrinks a crowded Working section only as far as the list needs, between a one-row peek and its resting height', () => {
  window.innerHeight = 1000 // Working rests at 350px
  const long = measurePeek(2000)
  expect(long.peek()).toBe(String(WORKING_PEEK_PX))
  // Grown, Working aims at the span less the list's one-row peek, where it will really stop.
  expect(aside().getAttribute('data-reach')).toBe(String(700 - LIST_PEEK_PX))
  long.restore()
  const short = measurePeek(150) // three rows: 550px spare, more than Working shows at rest
  expect(short.peek()).toBe('350')
  short.restore()
  const middle = measurePeek(450) // 250px left beside the list's rows
  expect(middle.peek()).toBe('250')
  middle.restore()
})
