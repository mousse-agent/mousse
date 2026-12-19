// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageToolbar } from '../../src/renderer/chat/components/agent-elements/message-list'
import { TurnActionsContext, type TurnActions } from '../../src/renderer/chat/components/agent-elements/turn-actions'
import { ReviewModelMenu, ReviewModelRowContent } from '../../src/renderer/components/ReviewModelMenu'
import { reviewableReplyOf } from '../../src/renderer/components/SelectionReplyButton'
import { collectReviewModels, type ReviewInstanceInput, type ReviewPick } from '../../src/renderer/lib/modelReviewTargets'

/**
 * Review with… where it opens (issue #3456): a finished reply's toolbar, text selected in a reply, and the model list
 * itself. Inputs that change the outcome:
 * - toolbar: hovered or not, the list open or closed
 * - selection: within one text part, across two parts of one reply, across two replies, in a turn still running
 * - list keys: typing through an input method, Left/Right with the caret mid-text or at its end, an empty search
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const INSTANCES: ReviewInstanceInput[] = [
  { instanceId: 'claude', driver: 'claude', label: 'Claude Code', status: 'ready', models: [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5' }] },
  { instanceId: 'antigravity', driver: 'antigravity', label: 'agy1', status: 'ready', models: [{ id: 'gemini-neon', label: 'Gemini Neon' }] },
  { instanceId: 'antigravity-2', driver: 'antigravity', label: 'agy2', status: 'ready', models: [{ id: 'gemini-neon', label: 'Gemini Neon' }] }
]
const MODELS = collectReviewModels({ instances: INSTANCES })

// The toolbar's list reads the person's providers; here it is a search box and a Close, portaled as the real one is.
vi.mock('../../src/renderer/components/ReviewModelMenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/components/ReviewModelMenu')>()
  const { createPortal } = await import('react-dom')
  const { createElement: h } = await import('react')
  return {
    ...actual,
    ReviewWithMenu: ({ onClose }: { onClose: () => void }) =>
      createPortal(h('div', { className: 'review-menu' }, h('input', { 'aria-label': 'Find a model or account' }), h('button', { type: 'button', onClick: onClose }, 'Close')), document.body)
  }
})

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const mount = (node: ReactNode) => act(() => root.render(node))

describe('the reply toolbar', () => {
  it('stays shown while Review with… is open, though the pointer has left and focus is in the list', () => {
    const actions = { reviewWith: vi.fn() } as unknown as TurnActions
    mount(createElement(TurnActionsContext.Provider, { value: actions },
      createElement(MessageToolbar, { heightClass: '', hoverClass: '', alignClass: '', isVisible: false, reviewTarget: { messageId: 'm1', text: 'reply' } })))
    const toolbar = host.querySelector<HTMLElement>('.chat-message-toolbar')!
    expect(toolbar.dataset.pinned).toBeUndefined()
    act(() => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Review with…')!.click())
    act(() => document.querySelector<HTMLInputElement>('.review-menu input')!.focus())
    expect(toolbar.dataset.pinned).toBe('true')
    expect(toolbar.className).toContain('opacity-100')
    act(() => [...document.querySelectorAll('.review-menu button')].find((button) => button.textContent === 'Close')!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(toolbar.dataset.pinned).toBeUndefined()
  })
})

describe('text selected in a reply', () => {
  function conversation(options: { live?: boolean } = {}) {
    host.innerHTML = `
      <div data-mousse="assistant-message" ${options.live ? 'data-live="true"' : ''}>
        <div data-message-id="m1"><p id="a">First part of the reply.</p></div>
        <div data-message-id="m1"><p id="b">Second part of the same reply.</p></div>
        <div data-message-id="m2"><p id="c">Another reply.</p></div>
      </div>`
    const text = (id: string) => host.querySelector(`#${id}`)!.firstChild!
    return (from: string, to: string) => reviewableReplyOf({ startContainer: text(from), endContainer: text(to) })
  }

  it('offers the reply when both ends are in it, across its text parts too', () => {
    const select = conversation()
    expect(select('a', 'a')).toBe('m1')
    expect(select('a', 'b')).toBe('m1')
  })

  it('offers nothing across two replies, or in a turn still running', () => {
    expect(conversation()('b', 'c')).toBeNull()
    expect(conversation({ live: true })('a', 'a')).toBeNull()
  })
})

describe('the model list', () => {
  function open() {
    const anchor = document.createElement('button')
    document.body.append(anchor)
    const picks: ReviewPick[] = []
    mount(createElement(ReviewModelMenu, { anchorRef: { current: anchor }, models: MODELS, onPick: (pick: ReviewPick) => picks.push(pick), onClose: () => {}, label: 'Review with' }))
    const input = document.querySelector<HTMLInputElement>('.review-menu input')!
    const type = (value: string, caret = value.length) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.setSelectionRange(caret, caret)
    })
    const press = (key: string, init: KeyboardEventInit & { keyCode?: number } = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      if (init.keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: init.keyCode })
      act(() => input.dispatchEvent(event))
      return event
    }
    const accountRows = () => document.querySelectorAll('.review-menu .review-account-row').length
    return { picks, type, press, accountRows }
  }

  it('leaves Enter to an input method while it composes', () => {
    const { picks, press } = open()
    press('Enter', { isComposing: true })
    press('Enter', { keyCode: 229 })
    expect(picks).toEqual([])
    press('Enter')
    expect(picks).toHaveLength(1)
  })

  it('Left and Right move the caret in typed text, and open accounts only where the caret cannot move', () => {
    const { type, press, accountRows } = open()
    type('neon', 2)
    expect(press('ArrowRight').defaultPrevented).toBe(false)
    expect(accountRows()).toBe(0)
    type('neon', 4)
    expect(press('ArrowRight').defaultPrevented).toBe(true)
    expect(accountRows()).toBe(2)
    type('neon', 2)
    expect(press('ArrowLeft').defaultPrevented).toBe(false)
    expect(accountRows()).toBe(2)
  })

  it('a model row with accounts holds no control inside its own button', () => {
    const neon = MODELS.find((model) => model.model === 'gemini-neon')!
    mount(createElement('button', { type: 'button' }, createElement(ReviewModelRowContent, { match: { model: neon }, onToggle: () => {} })))
    const row = host.querySelector('button')!
    expect(row.querySelector('[role="button"], button')).toBeNull()
    expect(row.querySelector('.review-menu-expand')).not.toBeNull()
  })
})

describe('the selected-text bar', () => {
  it('closes with Review with… when the list is closed again, though the list\'s search took the selection away', async () => {
    const { SelectionReplyButton, QUOTE_SOURCE_ATTRIBUTE } = await import('../../src/renderer/components/SelectionReplyButton')
    const { REVIEW_COMPOSER_ATTRIBUTE } = await import('../../src/renderer/lib/composerReview')
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const rect = { top: 10, bottom: 30, left: 10, right: 100, width: 90, height: 20, x: 10, y: 10, toJSON: () => ({}) } as DOMRect
    Range.prototype.getClientRects = function () { return [rect] as unknown as DOMRectList }
    Range.prototype.getBoundingClientRect = () => rect
    const page = document.createElement('div')
    page.innerHTML = `
      <div ${QUOTE_SOURCE_ATTRIBUTE}>
        <div data-mousse="assistant-message"><div data-message-id="m1"><p id="said">A finished reply.</p></div></div>
      </div>
      <textarea class="composer-input" ${REVIEW_COMPOSER_ATTRIBUTE}></textarea>`
    document.body.append(page)
    page.querySelector<HTMLElement>(`[${QUOTE_SOURCE_ATTRIBUTE}]`)!.getBoundingClientRect = () => ({ ...rect, top: 0, bottom: 500 })
    mount(createElement(SelectionReplyButton))
    act(() => {
      const range = document.createRange()
      range.selectNodeContents(page.querySelector('#said')!)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
    const reviewButton = () => [...document.querySelectorAll<HTMLButtonElement>('.selection-actions button')].find((button) => button.textContent?.includes('Review with'))
    expect(reviewButton()).toBeDefined()
    act(() => reviewButton()!.click())
    expect(document.querySelector('.review-menu')).not.toBeNull()
    act(() => window.getSelection()!.removeAllRanges())
    act(() => reviewButton()!.click())
    expect(document.querySelector('.review-menu')).toBeNull()
    expect(document.querySelector('.selection-actions')).toBeNull()
  })
})
