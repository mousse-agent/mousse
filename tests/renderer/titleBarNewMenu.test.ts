// @vitest-environment jsdom
/**
 * The title bar's one New button, the pencil: a click starts a thread at once. Resting the pointer on it, keyboard
 * focus or a long press shows Thread, Quick chat and New project…, the same on every sidebar tab. There is no separate
 * Add project button, and the pencil no longer offers an agent DM or a Group (the Chats tab keeps its own ways to those).
 * New project… opening its dialog is in newProjectDialog.test.ts; what Quick chat makes is in threadSetup.test.ts.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '../../src/shared/types'

const actions = vi.hoisted(() => ({
  createAndSelectThread: vi.fn(async () => undefined),
  createAndSelectQuickChat: vi.fn(async () => undefined),
  createAndSelectProjectThread: vi.fn(async () => undefined),
  createAndSelectNoProjectThread: vi.fn(async () => undefined)
}))
vi.mock('../../src/renderer/lib/threadActions', () => actions)
vi.mock('../../src/renderer/components/WindowCaptionButtons', () => ({ WindowCaptionButtons: () => null }))
vi.mock('../../src/renderer/components/TitleBarNav', () => ({ TitleBarNav: () => null }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { TitleBar } = await import('../../src/renderer/components/TitleBar')
const { LONG_PRESS_MS, MENU_CLOSE_DELAY_MS, MENU_OPEN_DELAY_MS } = await import('../../src/renderer/components/TitleBarNewMenu')
const { OPENING_CLICKS_MS } = await import('../../src/renderer/components/NewThreadPicker')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')

const project: Project = { id: 'p1', name: 'acme-web', path: '/work/acme-web', createdAt: '2026-12-01T00:00:00.000Z', order: 0 }

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(window, { mousse: { app: { setAttentionCount: vi.fn(async () => undefined) } } })
  useAppStore.setState({ projects: [], threads: [], threadsSidebarView: 'projects', sidebarMode: 'projects', newProjectOpen: false, lastNewThreadProjectId: null })
  useChatsStore.setState({ newChatOpen: false })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement(TitleBar)))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

const pencil = () => host.querySelector<HTMLButtonElement>('button[aria-label="New thread"]')!
const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="New"]')
const rows = () => [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
const labels = () => rows().map((item) => item.querySelector('span')?.textContent)
const row = (label: string) => rows().find((item) => item.querySelector('span')?.textContent === label)!
// React reads pointer enter and leave from pointerover and pointerout.
const pointer = (target: Element, type: string, init: PointerEventInit = {}) =>
  act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0, ...init })) })
const key = (target: Element, name: string) =>
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
/** A press and click on the picker's backdrop, `after` ms from now. */
const clickBackdrop = (backdrop: Element, after: number, detail = 1) => act(() => {
  const press = new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0 })
  Object.defineProperty(press, 'timeStamp', { value: performance.now() + after })
  backdrop.dispatchEvent(press)
  backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
})
// jsdom has no AnimationEvent, so React listens there for the prefixed name.
const animationEnd = (target: Element, animationName: string) =>
  act(() => { target.dispatchEvent(Object.assign(new Event('webkitAnimationEnd', { bubbles: true }), { animationName })) })
/** Keyboard focus, as Tab from the sidebar toggle gives it: focus a click gives does not open the menu. */
const tabTo = (target: HTMLElement) => act(() => {
  const from = host.querySelector<HTMLButtonElement>('.titlebar-sidebar-toggle')!
  from.focus()
  from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
  target.focus()
})

describe('the header', () => {
  it.each(['projects', 'threads', 'chats'] as const)('has one New button on the %s tab, and its menu is Thread, Quick chat, New project…', (tab) => {
    act(() => useAppStore.setState({ threadsSidebarView: tab }))
    expect(host.querySelector('button[aria-label="Add project"]')).toBeNull()
    expect(host.querySelector('button[aria-label="New chat"]')).toBeNull()
    tabTo(pencil())
    expect(labels()).toEqual(['Thread', 'Quick chat', 'New project…'])
    expect(menu()!.textContent).not.toMatch(/Agent DM|Group/)
  })
})

describe('a plain click', () => {
  it('starts a thread at once with no projects, and shows no menu', () => {
    act(() => pencil().click())
    expect(actions.createAndSelectThread).toHaveBeenCalledOnce()
    expect(menu()).toBeNull()
  })

  it('asks which project with projects, on the Chats tab too, and never opens an agent chat', () => {
    act(() => useAppStore.setState({ projects: [project], threadsSidebarView: 'chats' }))
    act(() => pencil().click())
    expect(document.querySelector('[role="dialog"][aria-label="New thread"]')).not.toBeNull()
    expect(useChatsStore.getState().newChatOpen).toBe(false)
  })

  it('keeps the project picker open for a double-click or a drag out of the dialog, and closes on a standalone backdrop click', () => {
    act(() => useAppStore.setState({ projects: [project] }))
    act(() => pencil().click())
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="New thread"]')
    const backdrop = dialog()!.parentElement!
    const input = dialog()!.querySelector<HTMLInputElement>('[role="combobox"]')!

    // Second click of a double-click on the pencil lands on the newly mounted backdrop with detail 2.
    clickBackdrop(backdrop, 0, 2)
    expect(dialog()).not.toBeNull()
    // With the pointer moving, Chromium counts that second click as a first one.
    clickBackdrop(backdrop, OPENING_CLICKS_MS - 100)
    expect(backdrop.classList.contains('is-closing')).toBe(false)
    // A slow run of clicks goes on past that time, still counted.
    clickBackdrop(backdrop, OPENING_CLICKS_MS, 3)
    expect(backdrop.classList.contains('is-closing')).toBe(false)

    // Dragging from the search input to the backdrop dispatches a backdrop click with detail 1.
    pointer(input, 'pointerdown')
    act(() => { backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
    expect(dialog()).not.toBeNull()

    // A deliberate standalone backdrop click still closes it: it fades out, taking no input, then goes.
    clickBackdrop(backdrop, OPENING_CLICKS_MS)
    expect(backdrop.isConnected).toBe(true)
    expect(backdrop.classList.contains('is-closing')).toBe(true)
    expect(backdrop.hasAttribute('inert')).toBe(true)
    // The fade in, ending late, is not the fade out.
    animationEnd(backdrop, 'ui-modal-dim-in')
    expect(dialog()).not.toBeNull()
    animationEnd(backdrop, 'ui-modal-dim-out')
    expect(dialog()).toBeNull()
  })

  it('opens a fresh project picker when clicked again while the last one fades out', () => {
    act(() => useAppStore.setState({ projects: [project] }))
    act(() => pencil().click())
    const overlays = () => [...document.querySelectorAll<HTMLElement>('.new-thread-picker-overlay')]
    const first = overlays()[0]!
    key(first.querySelector('[role="combobox"]')!, 'Escape')
    expect(first.classList.contains('is-closing')).toBe(true)
    act(() => pencil().click())
    expect(overlays()).toHaveLength(1)
    expect(overlays()[0]).not.toBe(first)
    expect(overlays()[0]!.classList.contains('is-closing')).toBe(false)
  })

  it('still starts a thread while the menu is open, and closes it', () => {
    tabTo(pencil())
    expect(menu()).not.toBeNull()
    act(() => pencil().click())
    expect(actions.createAndSelectThread).toHaveBeenCalledOnce()
    expect(menu()).toBeNull()
  })
})

describe('hover', () => {
  it('opens after the pointer rests, not as it passes, and stays open on the way into the menu', () => {
    vi.useFakeTimers()
    pointer(pencil(), 'pointerover')
    advance(MENU_OPEN_DELAY_MS - 1)
    pointer(pencil(), 'pointerout', { relatedTarget: document.body })
    advance(MENU_OPEN_DELAY_MS)
    expect(menu()).toBeNull()

    pointer(pencil(), 'pointerover')
    advance(MENU_OPEN_DELAY_MS)
    expect(menu()).not.toBeNull()
    // Off the pencil and onto the menu within the grace: still open.
    pointer(pencil(), 'pointerout', { relatedTarget: document.body })
    advance(MENU_CLOSE_DELAY_MS - 1)
    pointer(menu()!, 'pointerover', { relatedTarget: document.body })
    advance(MENU_CLOSE_DELAY_MS)
    expect(menu()).not.toBeNull()
    // Off the menu: it closes after the grace.
    pointer(menu()!, 'pointerout', { relatedTarget: document.body })
    advance(MENU_CLOSE_DELAY_MS)
    expect(menu()).toBeNull()
    expect(actions.createAndSelectThread).not.toHaveBeenCalled()
  })

  it('does not flash the menu when its delay ends while the button is held down for a click', () => {
    vi.useFakeTimers()
    pointer(pencil(), 'pointerover')
    advance(MENU_OPEN_DELAY_MS - 10)
    pointer(pencil(), 'pointerdown')
    advance(90)
    expect(menu()).toBeNull()
    pointer(pencil(), 'pointerup')
    act(() => pencil().click())
    expect(actions.createAndSelectThread).toHaveBeenCalledOnce()
  })

  it('never opens for a fast click', () => {
    vi.useFakeTimers()
    pointer(pencil(), 'pointerover')
    pointer(pencil(), 'pointerdown')
    pointer(pencil(), 'pointerup')
    act(() => pencil().click())
    advance(MENU_OPEN_DELAY_MS * 2)
    expect(menu()).toBeNull()
    expect(actions.createAndSelectThread).toHaveBeenCalledOnce()
  })
})

describe('the keyboard', () => {
  it('opens on focus; arrows move through the rows and Escape closes it, leaving focus on the pencil', () => {
    tabTo(pencil())
    expect(pencil().getAttribute('aria-expanded')).toBe('true')
    key(pencil(), 'ArrowDown')
    expect(document.activeElement).toBe(row('Thread'))
    key(document.activeElement!, 'ArrowDown')
    expect(document.activeElement).toBe(row('Quick chat'))
    key(document.activeElement!, 'ArrowUp')
    key(document.activeElement!, 'ArrowUp')
    expect(document.activeElement).toBe(row('New project…'))
    key(document.activeElement!, 'Escape')
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(pencil())
  })
})

describe('a long press', () => {
  it('opens the menu, and the click its release makes starts nothing', () => {
    vi.useFakeTimers()
    pointer(pencil(), 'pointerdown', { pointerType: 'touch' })
    advance(LONG_PRESS_MS)
    expect(menu()).not.toBeNull()
    pointer(pencil(), 'pointerup', { pointerType: 'touch' })
    act(() => pencil().click())
    expect(menu()).not.toBeNull()
    expect(actions.createAndSelectThread).not.toHaveBeenCalled()
  })
})

describe('the rows', () => {
  it('Thread does what a click does, Quick chat starts one, and each closes the menu', async () => {
    tabTo(pencil())
    act(() => row('Thread').click())
    expect(actions.createAndSelectThread).toHaveBeenCalledOnce()
    expect(menu()).toBeNull()

    // Focus stayed on the pencil: the down arrow opens the menu again.
    key(pencil(), 'ArrowDown')
    await act(async () => row('Quick chat').click())
    expect(actions.createAndSelectQuickChat).toHaveBeenCalledOnce()
    expect(actions.createAndSelectThread).toHaveBeenCalledOnce()
    expect(useAppStore.getState().newProjectOpen).toBe(false)
    expect(menu()).toBeNull()
  })
})
