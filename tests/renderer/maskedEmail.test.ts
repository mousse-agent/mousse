// @vitest-environment jsdom
/**
 * The Mousse ID email (ui/MaskedEmail): masked and blurred by default, with the real address nowhere in the page
 * (text, title or label); the eye shows it, and it masks again when the window loses focus or is hidden, and on
 * unmount.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MaskedEmail } from '../../src/renderer/components/ui/MaskedEmail'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const EMAIL = 'alice@gmail.com'
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(MaskedEmail, { email: EMAIL })))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const eye = () => host.querySelector<HTMLButtonElement>('.masked-email-eye')!
const shown = () => host.innerHTML.includes(EMAIL)
const setVisibility = (state: 'hidden' | 'visible') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
}

describe('MaskedEmail', () => {
  it('is masked and blurred by default, with the real address nowhere in the page', () => {
    expect(host.textContent).toBe('al•••@g•••.com')
    expect(host.querySelector('.masked-email')?.classList.contains('is-revealed')).toBe(false)
    expect(shown()).toBe(false)
    expect(eye().getAttribute('aria-label')).toBe('Show email')
    expect(eye().getAttribute('aria-pressed')).toBe('false')
  })

  it('shows the email from the eye, and hides it again from the eye', () => {
    act(() => eye().click())
    expect(host.textContent).toBe(EMAIL)
    expect(host.querySelector('.masked-email')?.classList.contains('is-revealed')).toBe(true)
    expect(eye().getAttribute('aria-label')).toBe('Hide email')
    act(() => eye().click())
    expect(shown()).toBe(false)
  })

  it('masks again when the window loses focus', () => {
    act(() => eye().click())
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(shown()).toBe(false)
    expect(host.textContent).toBe('al•••@g•••.com')
  })

  it('masks again when the window is hidden, not when it comes back', () => {
    act(() => eye().click())
    setVisibility('visible')
    expect(shown()).toBe(true)
    setVisibility('hidden')
    expect(shown()).toBe(false)
    setVisibility('visible')
  })

  it('starts masked again after an unmount (leaving the view)', () => {
    act(() => eye().click())
    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(createElement(MaskedEmail, { email: EMAIL })))
    expect(shown()).toBe(false)
  })

  it('masks a new address', () => {
    act(() => eye().click())
    act(() => root.render(createElement(MaskedEmail, { email: 'bob.b@example.org' })))
    expect(host.textContent).toBe('bo•••@e•••.org')
  })
})
