// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WhatsNewModal } from '../../src/renderer/components/changelog/WhatsNewModal'
import { takeChangelogOpenRequest } from '../../src/renderer/lib/changelog'
import { takePendingSettingsAnchor, takePendingSettingsSection } from '../../src/renderer/lib/settingsNavigation'
import { useAppStore } from '../../src/renderer/stores/appStore'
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

  it('shows the first 8 lines of a long version, and See all changes opens the full list in Settings', async () => {
    const long = [{ version: '0.2.1', items: Array.from({ length: 20 }, (_, i) => `Change ${i + 1}.`) }]
    await mount({ since: '0.2.0', current: '0.2.1' }, long)
    expect([...dialog()!.querySelectorAll('li')].map((li) => li.textContent)).toEqual(long[0]!.items.slice(0, 8))
    expect(dialog()!.textContent).toContain('12 more changes')
    const all = [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'See all changes')!
    await act(async () => all.click())
    expect(dialog()).toBeNull()
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().settingsOpen).toBe(true)
    expect(takePendingSettingsSection()).toBe('general')
    expect(takePendingSettingsAnchor()).toBe('general-changelog')
    expect(takeChangelogOpenRequest()).toBe(true)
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
