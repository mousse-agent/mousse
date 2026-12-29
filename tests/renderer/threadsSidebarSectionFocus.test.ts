// @vitest-environment jsdom
/**
 * The Threads list and its Working section share the sidebar's height (threadsSidebarSectionFocus.ts). At rest Working
 * is a peek of its heading and two rows, whatever the free space; it grows only while the pointer stays on its
 * threads or the keyboard is on one. Only a thread row counts, nothing switches in the band above the Working heading,
 * nor while a resize still slides or a button is held. The open thread never grows it: the peek scrolls to it instead.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HOVER_DWELL_MS, HOVER_MAX_MS, KEEP_OUT_PX, LIST_PEEK_PX, REST_SLIVER_PX, SETTLE_MS, useOpenRowInPeek, useSectionFocus, useWorkingRoom, workingRestHeight, type SidebarSection } from '../../src/renderer/components/threadsSidebarSectionFocus'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
let pointAt: Element | null = null

function Sidebar({ enabled = true, opened = null, held = false }: { enabled?: boolean; opened?: SidebarSection | null; held?: boolean }) {
  const aside = useRef<HTMLElement>(null)
  const focus = useSectionFocus(aside, enabled, opened, held)
  return createElement('div', null,
    createElement('aside', { ref: aside, 'data-section-focus': focus ?? undefined },
      createElement('div', { className: 'threads-sidebar-scroll' },
        createElement('div', { className: 'threads-sidebar-thread', 'data-thread-id': 'a', id: 'list-row' }, 'house stuff'),
        createElement('div', { id: 'list-gap' }, '')),
      createElement('section', { className: 'threads-sidebar-working' },
        createElement('div', { className: 'threads-sidebar-heading', id: 'heading' }, 'Working · 1'),
        createElement('div', { className: 'threads-sidebar-thread', 'data-thread-id': 'b', id: 'work-row' }, 'UI Thread'))),
    createElement('button', { id: 'outside' }, 'Send'))
}

const $ = (id: string) => host.querySelector<HTMLElement>(`#${id}`)!
const aside = () => host.querySelector('aside')!
const focus = () => aside().getAttribute('data-section-focus')
const pointer = (type: string, target: Element, y = 300) => act(() => {
  pointAt = target
  target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { clientX: 10, clientY: y }))
})
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
/** Focus as the keyboard does: the element matches :focus-visible. */
const keyboardFocus = (element: HTMLElement) => {
  element.tabIndex = 0
  const matches = element.matches.bind(element)
  element.matches = (selector: string) => selector === ':focus-visible' || matches(selector)
  act(() => element.focus())
}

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
  vi.restoreAllMocks()
})

function show(props: { enabled?: boolean; opened?: SidebarSection | null; held?: boolean } = {}) {
  act(() => root.render(createElement(Sidebar, props)))
  // The heading sits at 200–228px; rows are far from it unless a test moves the pointer there.
  $('heading').getBoundingClientRect = () => ({ top: 200, bottom: 228, left: 0, right: 300, width: 300, height: 28, x: 0, y: 200, toJSON: () => ({}) })
}

it('ignores empty space and the band above the Working heading, but not the first Working row under it', () => {
  show()
  pointer('pointermove', $('list-gap'))
  wait(HOVER_DWELL_MS + 10)
  expect(focus()).toBeNull()
  // A list row just above the heading, inside the band.
  pointer('pointermove', $('list-row'), 200 - KEEP_OUT_PX + 4)
  wait(HOVER_DWELL_MS + 10)
  expect(focus()).toBeNull()
  // The first Working row, just under the heading: the peek's first row must answer the pointer.
  pointer('pointermove', $('work-row'), 228 + 4)
  wait(HOVER_DWELL_MS + 10)
  expect(focus()).toBe('working')
})

it('grows while the pointer is still moving along the Working rows', () => {
  show()
  pointer('pointermove', $('work-row'))
  wait(HOVER_DWELL_MS - 20)
  expect(focus()).toBeNull()
  pointer('pointermove', $('work-row'), 320)
  wait(30)
  expect(focus()).toBe('working')
})

/** Moves down the Working row 10px every 10ms (1px/ms), as a pointer on its way elsewhere does. */
const travel = (ms: number) => {
  for (let at = 0; at < ms; at += 10) {
    pointer('pointermove', $('work-row'), 300 + at)
    wait(10)
  }
}

it('stays at rest for a pointer passing quickly over Working, and grows for one that stays on it', () => {
  show()
  travel(HOVER_DWELL_MS + 60)
  pointer('pointermove', $('list-gap'), 460)
  wait(HOVER_MAX_MS)
  expect(focus()).toBeNull()

  travel(HOVER_MAX_MS + 60)
  expect(focus()).toBe('working')
})

it('with the pointer away, keeps the list forward for an open thread in it, and Working at rest for one in Working', () => {
  show({ opened: 'list' })
  expect(focus()).toBe('list')
  pointer('pointermove', $('work-row'))
  wait(HOVER_DWELL_MS + 10)
  expect(focus()).toBe('working')
  pointer('pointerleave', aside())
  expect(focus()).toBe('list')

  show({ opened: 'working' })
  expect(focus()).toBeNull()
  wait(SETTLE_MS)
  pointer('pointermove', $('work-row'))
  wait(HOVER_DWELL_MS + 10)
  expect(focus()).toBe('working')
  pointer('pointerleave', aside())
  expect(focus()).toBeNull()
})

it('forgets the pointer’s choice while disabled, so enabled again it starts from rest', () => {
  show({ opened: 'list' })
  pointer('pointermove', $('work-row'))
  wait(HOVER_DWELL_MS + 10)
  expect(focus()).toBe('working')
  show({ enabled: false, opened: 'list' })
  expect(focus()).toBeNull()
  show({ enabled: true, opened: 'list' })
  expect(focus()).toBe('list')
})

it('grows Working while the keyboard is on one of its threads, over a hover still waiting, and rests once it leaves', () => {
  show()
  pointer('pointermove', $('list-row'))
  keyboardFocus($('work-row'))
  expect(focus()).toBe('working')
  wait(HOVER_DWELL_MS + SETTLE_MS + 100)
  expect(focus()).toBe('working')
  pointer('pointerleave', aside())
  // The pointer left, the keyboard did not: it stays grown.
  expect(focus()).toBe('working')
  act(() => $('outside').focus())
  expect(focus()).toBeNull()
})

it.each([
  { closedOver: 'work-row', then: 'working' },
  { closedOver: 'outside', then: null }
])('keeps Working grown while a row’s menu is open, then goes by the pointer: over $closedOver', ({ closedOver, then }) => {
  show()
  pointer('pointermove', $('work-row'))
  wait(HOVER_DWELL_MS + SETTLE_MS)
  expect(focus()).toBe('working')
  show({ held: true })
  // Onto the menu, which is outside the sidebar.
  pointer('pointerleave', aside())
  pointer('pointermove', $('outside'))
  wait(HOVER_MAX_MS + SETTLE_MS)
  expect(focus()).toBe('working')
  pointer('pointermove', $(closedOver))
  show({ held: false })
  wait(HOVER_MAX_MS + SETTLE_MS)
  expect(focus()).toBe(then)
})

it('keeps Working grown when the menu takes the keyboard from its row, and opens nothing under an open menu', () => {
  show()
  keyboardFocus($('work-row'))
  show({ held: true })
  act(() => $('outside').focus())
  expect(focus()).toBe('working')
  show({ held: false })
  wait(10)
  expect(focus()).toBeNull()
  wait(SETTLE_MS)
  // Right-clicked before the hover grew it: the rows do not move under the menu.
  pointer('pointermove', $('work-row'))
  show({ held: true })
  wait(HOVER_MAX_MS + SETTLE_MS)
  expect(focus()).toBeNull()
})

it('chooses nothing without a crowded Working section beside the list', () => {
  show({ enabled: false, opened: 'working' })
  pointer('pointermove', $('work-row'))
  wait(HOVER_DWELL_MS + SETTLE_MS)
  expect(focus()).toBeNull()
})

// The resting height, from the rows: a 40px heading over rows 60px tall with 2px between them, so row n ends at
// 62n - 2, and the section ends 4px under its last row. The list and Working share 600px unless a row says otherwise.
const bottoms = (rows: number) => Array.from({ length: rows }, (_, index) => 62 * (index + 1) - 2)
const fullOf = (rows: number) => 40 + (rows ? 62 * rows - 2 : 0) + 4
const TWO_ROWS = 40 + 122 + REST_SLIVER_PX
const ONE_ROW = 40 + 60 + REST_SLIVER_PX

it.each([
  { rows: 0, listNeed: 100, shared: 600, rest: fullOf(0), why: 'no rows yet: nothing to cut' },
  { rows: 1, listNeed: 100, shared: 600, rest: fullOf(1), why: 'one row shows whole' },
  { rows: 2, listNeed: 100, shared: 600, rest: fullOf(2), why: 'two rows show whole' },
  { rows: 3, listNeed: 100, shared: 600, rest: TWO_ROWS, why: 'two rows and the top of the third' },
  { rows: 6, listNeed: 100, shared: 600, rest: TWO_ROWS, why: 'a short list leaves room, and Working still keeps to two rows' },
  { rows: 6, listNeed: 100, shared: 2000, rest: TWO_ROWS, why: 'a tall window does not make it take the free space' },
  { rows: 6, listNeed: 500, shared: 600, rest: ONE_ROW, why: 'a list that needs the room keeps it: one row' },
  { rows: 2, listNeed: 500, shared: 600, rest: ONE_ROW, why: 'even two threads drop to one row then' },
  { rows: 1, listNeed: 2000, shared: 600, rest: fullOf(1), why: 'never fewer than one row' }
])('rests at $rest px with $rows rows ($why)', ({ rows, listNeed, shared, rest }) => {
  expect(workingRestHeight({ chrome: 40, rowBottoms: bottoms(rows), full: fullOf(rows), shared, listNeed })).toBe(rest)
})

// The hook measures the open Working section: its heading and padding (section height less what its scroller shows),
// each row's bottom, and the list beside it.
function Room({ open = true }: { open?: boolean }) {
  const ref = useRef<HTMLElement>(null)
  const room = useWorkingRoom(ref, open)
  return createElement('aside', { ref, 'data-room': JSON.stringify(room) },
    createElement('div', { className: 'threads-sidebar-scroll', id: 'room-list' }),
    createElement('section', { className: 'threads-sidebar-working', id: 'room-section' },
      createElement('div', { className: 'threads-sidebar-heading' }, 'Working'),
      createElement('div', { className: 'threads-sidebar-working-scroll', id: 'room-scroll' },
        ...Array.from({ length: 6 }, (_, index) => createElement('div', { className: 'threads-sidebar-thread-container', key: index, 'data-index': index })))))
}

const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top, toJSON: () => ({}) })

function measureRoom(listNeed: number, open = true) {
  // Six rows under a 40px heading; the list starts at 100px and Working ends at 700px.
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.id === 'room-scroll' ? 6 * 62 + 2 : this.id === 'room-list' ? listNeed : 0
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.id === 'room-list') return rect(100, 300)
    if (this.id === 'room-section') return rect(500, 700)
    if (this.id === 'room-scroll') return rect(540, 640)
    const index = Number(this.dataset.index)
    return Number.isNaN(index) ? rect(0, 0) : rect(540 + 62 * index, 540 + 62 * index + 60)
  })
  act(() => root.render(createElement(Room, { open })))
  act(() => { window.dispatchEvent(new Event('resize')) })
  return JSON.parse(aside().getAttribute('data-room')!) as { crowded: boolean; rest: number | null; full: number | null; reach: number | null }
}

it('measures the rest from the rows, the whole height, and how far it may grow beside the list', () => {
  expect(measureRoom(200)).toEqual({ crowded: true, rest: TWO_ROWS, full: 40 + 6 * 62 + 2, reach: 600 - LIST_PEEK_PX })
  expect(measureRoom(560).rest).toBe(ONE_ROW)
  expect(measureRoom(200, false)).toEqual({ crowded: false, rest: null, full: null, reach: null })
})

// The open thread in a resting peek scrolls into view above the faded foot instead of growing the section.
function Peek({ openId }: { openId: string | null }) {
  const ref = useRef<HTMLElement>(null)
  useOpenRowInPeek(ref, openId, 182)
  return createElement('aside', { ref },
    createElement('section', { className: 'threads-sidebar-working', id: 'peek-section' },
      createElement('div', { className: 'threads-sidebar-working-scroll', id: 'peek-scroll' },
        ...Array.from({ length: 6 }, (_, index) => createElement('div', { className: 'threads-sidebar-thread-container', key: index },
          createElement('button', { className: 'threads-sidebar-thread', 'data-thread-id': `t${index}`, 'data-index': index }))))))
}

it('scrolls the open thread into the resting peek, and again once the section has slid to its rest', () => {
  let scrollTop = 0
  let visible = 122 + REST_SLIVER_PX // two rows and the sliver
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.id === 'peek-scroll' ? visible : 0 })
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (this: HTMLElement) { return this.id === 'peek-scroll' ? scrollTop : 0 })
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) { if (this.id === 'peek-scroll') scrollTop = value })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.id === 'peek-scroll') return rect(0, visible)
    const button = this.querySelector<HTMLElement>('[data-index]')
    const index = Number(button?.dataset.index)
    return Number.isNaN(index) ? rect(0, 0) : rect(62 * index - scrollTop, 62 * index + 60 - scrollTop)
  })
  // The fourth row ends at 246px: it is brought up to end where the whole rows end.
  act(() => root.render(createElement(Peek, { openId: 't3' })))
  expect(scrollTop).toBe(246 - 122)
  // An open row above the view is brought down to its top.
  act(() => root.render(createElement(Peek, { openId: 't0' })))
  expect(scrollTop).toBe(0)
  // The section was still sliding down to its rest, taller than it will be: placed again when it lands.
  visible = 400
  act(() => root.render(createElement(Peek, { openId: 't5' })))
  expect(scrollTop).toBe(0)
  visible = 122 + REST_SLIVER_PX
  act(() => { $('peek-section').dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'max-height' })) })
  expect(scrollTop).toBe(62 * 5 + 60 - 122)
  // Nothing to keep in view: the scroll is left alone.
  act(() => root.render(createElement(Peek, { openId: null })))
  expect(scrollTop).toBe(62 * 5 + 60 - 122)
})
