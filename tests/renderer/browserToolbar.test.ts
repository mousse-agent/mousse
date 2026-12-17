// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { Pause, Play } from '../../src/renderer/lib/icons'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BrowserActivityIndicator,
  BrowserDeviceToolbar,
  BrowserNotice,
  BrowserStartPage,
  ClearCookiesDialog,
  browserTabActivity,
  deviceWidthLabel
} from '../../src/renderer/components/browser/BrowserToolbarParts'
import { surfaceTabItems } from '../../src/renderer/lib/surfaces'
import type { BrowserTabState } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function render(element: ReactElement) {
  act(() => root.render(element))
}

function click(element: Element | null | undefined) {
  if (!element) throw new Error('element missing')
  act(() => (element as HTMLElement).click())
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((button) => button.textContent === text)
}

describe('who has the tab, in the browser toolbar', () => {
  const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-label="Take over"]')
  const drawn = (icon: typeof Play) => {
    const element = document.createElement('div')
    element.innerHTML = renderToStaticMarkup(createElement(icon, { size: 16 }))
    return element.querySelector('svg')?.innerHTML
  }

  it('reads the tab\'s activity: a disconnected tab is idle', () => {
    expect(browserTabActivity(undefined)).toBe('idle')
    expect(browserTabActivity({ owner: 'agent' })).toBe('idle')
    expect(browserTabActivity({ owner: 'agent', activity: 'agent-busy' })).toBe('agent-busy')
    expect(browserTabActivity({ owner: 'disconnected', activity: 'agent-busy' })).toBe('idle')
  })

  // Rows: the tab's activity, what screen readers hear of it, and whether the person has it (the toggle pressed).
  it.each([
    ['idle', '', false],
    ['agent-busy', 'Agent is acting in this tab', false],
    ['agent-waiting', 'Agent waiting to use this tab', true],
    ['user-active', 'You’re using this tab', true],
    ['waiting-human', 'The agent handed this tab to you', true]
  ] as const)('%s: one Take over toggle, Pause while the agent has the tab and Play while the person does; a press takes it over or hands it back', (activity, text, held) => {
    const onTakeOver = vi.fn()
    const onHandBack = vi.fn()
    render(createElement(BrowserActivityIndicator, { activity, busy: false, onTakeOver, onHandBack }))
    expect(host.querySelectorAll('button')).toHaveLength(1)
    expect(toggle()!.getAttribute('aria-pressed')).toBe(String(held))
    expect(toggle()!.querySelector('svg')?.innerHTML).toBe(drawn(held ? Play : Pause))
    expect(toggle()!.title).toContain(held ? 'Hand back to the agent' : 'Take over from the agent')
    expect(host.querySelector('[role="status"]')?.textContent).toBe(text)
    // No switch, and no question to answer.
    expect(host.querySelector('[role="switch"]')).toBeNull()
    expect(host.querySelector('[data-mousse-decision]')).toBeNull()
    click(toggle())
    expect((held ? onHandBack : onTakeOver)).toHaveBeenCalledOnce()
    expect((held ? onTakeOver : onHandBack)).not.toHaveBeenCalled()
  })

  it('cannot be pressed while a take over or hand back is on its way', () => {
    const onTakeOver = vi.fn()
    render(createElement(BrowserActivityIndicator, { activity: 'idle', busy: true, onTakeOver, onHandBack: vi.fn() }))
    expect(toggle()!.disabled).toBe(true)
    click(toggle())
    expect(onTakeOver).not.toHaveBeenCalled()
  })
})

describe('browser action results', () => {
  it('announces a result and an error, and dismisses', () => {
    const onDismiss = vi.fn()
    render(createElement(BrowserNotice, { notice: { kind: 'done', text: 'Cookies cleared' }, onDismiss }))
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Cookies cleared')

    render(createElement(BrowserNotice, { notice: { kind: 'error', text: 'Couldn’t clear cache', detail: 'disk full' }, onDismiss }))
    const alert = host.querySelector('[role="alert"]')!
    expect(alert.textContent).toContain('Couldn’t clear cache')
    expect(alert.querySelector('.browser-notice-text')?.getAttribute('title')).toBe('disk full')
    click(host.querySelector('button[aria-label="Dismiss"]'))
    expect(onDismiss).toHaveBeenCalledOnce()
  })

  it('confirms clearing cookies in a themed dialog', () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(createElement(ClearCookiesDialog, { open: true, onCancel, onConfirm }))
    expect(document.querySelector('.modal-overlay[role="dialog"]')?.textContent).toContain('Clear browser cookies?')
    click(buttonByText('Cancel'))
    expect(onCancel).toHaveBeenCalledOnce()
    click(buttonByText('Clear cookies'))
    expect(onConfirm).toHaveBeenCalledOnce()
  })
})

describe('device toolbar', () => {
  it('shows Auto for Responsive and a width in px otherwise', () => {
    expect(deviceWidthLabel('responsive')).toBe('Auto')
    expect(deviceWidthLabel('iphone-14')).toBe('390 px')
    expect(deviceWidthLabel('unknown')).toBe('Auto')
  })

  it('uses the shared select, not a native one', () => {
    render(createElement(BrowserDeviceToolbar, { presetId: 'responsive', onChange: vi.fn() }))
    expect(host.querySelector('select')).toBeNull()
    expect(host.querySelector('.ui-select[aria-label="Device"]')?.textContent).toContain('Responsive')
    expect(host.textContent).not.toContain('px')
  })
})

describe('browser start page', () => {
  it('shows one short address instruction', () => {
    render(createElement(BrowserStartPage))
    const page = host.querySelector('.browser-blank')!
    expect(page.querySelectorAll('p')).toHaveLength(1)
    expect(page.querySelector('p')?.textContent).toBe('Enter an address above')
  })
})

describe('browser tabs kept in every thread', () => {
  const tab = (id: string, ownerThreadId: string | null): BrowserTabState => ({
    id, ownerThreadId, url: 'about:blank', title: 'New tab', zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive'
  })

  it('marks only tabs with no owning thread', () => {
    const items = surfaceTabItems({ opened: ['browser'], terminals: [], browsers: [tab('a', 'thread-1'), tab('b', null)], documents: [] })
    expect(items.map((item) => [item.resourceId, item.everyThread ?? false])).toEqual([['a', false], ['b', true]])
  })

  it('names a tab by its page title, else its host, else its position', () => {
    const page = (id: string, url: string, title: string): BrowserTabState => ({ ...tab(id, null), url, title })
    const items = surfaceTabItems({ opened: ['browser'], terminals: [], documents: [], browsers: [
      page('a', 'https://example.test/docs', 'Docs home'),
      page('b', 'https://www.example.test/plain.txt', 'https://www.example.test/plain.txt'),
      page('c', 'about:blank', 'New tab')
    ] })
    expect(items.map((item) => item.label)).toEqual(['Docs home', 'example.test', 'Browser 3'])
  })
})
