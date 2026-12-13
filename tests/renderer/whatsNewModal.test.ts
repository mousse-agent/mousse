// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WhatsNewModal } from '../../src/renderer/components/changelog/WhatsNewModal'
import type { ChangelogRelease, WhatsNewState } from '../../src/shared/changelog'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const CHANGELOG: ChangelogRelease[] = [
  { version: '0.2.2', date: '2026-12-20', items: ['Not out yet here.'] },
  { version: '0.2.1', date: '2026-12-13', items: ['Settings lists every version.'] },
  { version: '0.2.0', date: '2026-12-04', items: ['Bots can browse the web.'] },
  { version: '0.1.5', date: '2026-12-02', items: ['Already seen.'] }
]

let host: HTMLDivElement
let root: Root
let dismiss: ReturnType<typeof vi.fn>

async function mount(state: WhatsNewState | null, changelog = CHANGELOG) {
  dismiss = vi.fn(async () => undefined)
  ;(window as unknown as { mousse: unknown }).mousse = { whatsNew: { get: vi.fn(async () => state), dismiss } }
  await act(async () => {
    root.render(createElement(WhatsNewModal, { changelog }))
  })
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe("What's new", () => {
  it('lists every version since the one last seen, up to the running one, and nothing older or newer', async () => {
    await mount({ since: '0.1.5', current: '0.2.1' })
    const text = dialog()?.textContent ?? ''
    expect(dialog()?.getAttribute('aria-labelledby')).toBeTruthy()
    expect(text).toContain('Settings lists every version.')
    expect(text).toContain('Bots can browse the web.')
    expect(text).not.toContain('Already seen.')
    expect(text).not.toContain('Not out yet here.')
    expect([...dialog()!.querySelectorAll('h4')].map((h) => h.textContent)).toEqual(['0.2.113 Dec 2026', '0.2.04 Dec 2026'])
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('does not show when there is nothing new (fresh install, same version, downgrade)', async () => {
    await mount(null)
    expect(dialog()).toBeNull()
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('with no listed change since then, remembers the version without showing', async () => {
    await mount({ since: '0.2.1', current: '0.2.1' })
    expect(dialog()).toBeNull()
    expect(dismiss).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Escape', () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))],
    ['the close button', () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()],
    ['a click outside', () => {
      const overlay = dialog()!
      overlay.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }]
  ])('closes with %s and remembers it was seen', async (_how, close) => {
    await mount({ since: '0.2.0', current: '0.2.1' })
    expect(dialog()).not.toBeNull()
    await act(async () => close())
    expect(dialog()).toBeNull()
    expect(dismiss).toHaveBeenCalledTimes(1)
  })
})
