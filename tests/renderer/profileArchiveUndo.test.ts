// @vitest-environment jsdom
/**
 * Archive in a profile's row menu acts in one click and offers Undo, which restores the profile on the revision the
 * archive left it at.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const toasts: Array<{ message?: string; action?: { label: string; run: () => void } }> = []
vi.mock('../../src/renderer/components/ui/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: (input: (typeof toasts)[number]) => { toasts.push(input); return toasts.length }
}))
vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { ProfileSwitcher } = await import('../../src/renderer/components/profiles/ProfileSwitcher')

const work = { id: 'prf_alpha', displayName: 'Work', status: 'active', isDefault: true, revision: 1 }
const studio = { id: 'prf_beta', displayName: 'Studio', status: 'active', isDefault: false, revision: 4 }
let host: HTMLDivElement
let root: Root
let archive: ReturnType<typeof vi.fn>
let restore: ReturnType<typeof vi.fn>

beforeEach(() => {
  toasts.length = 0
  archive = vi.fn(async () => ({ profile: { ...studio, status: 'archived', revision: 5 } }))
  restore = vi.fn(async () => ({ profile: { ...studio, revision: 6 } }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    profiles: {
      list: async () => ({ profiles: [work, studio], defaultProfileId: work.id }),
      status: async () => ({ binding: { profileId: work.id, epoch: 1 } }),
      bind: vi.fn(),
      archive,
      restore
    }
  }
  useAppStore.getState().activateProfile(work.id)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete (window as unknown as { mousse?: unknown }).mousse
})

it('archives a profile from its row menu at once, and Undo restores it', async () => {
  await act(async () => root.render(createElement(ProfileSwitcher)))
  await act(async () => host.querySelector<HTMLButtonElement>('.profile-sidebar-trigger')!.click())
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Studio profile actions"]')!.click())
  const item = [...document.querySelectorAll<HTMLButtonElement>('.profile-row-menu button')].find((button) => button.textContent?.includes('Archive'))!
  await act(async () => item.click())
  expect(archive).toHaveBeenCalledWith(studio.id, studio.revision)
  expect(toasts.at(-1)).toMatchObject({ message: 'Archived Studio', action: { label: 'Undo' } })

  await act(async () => toasts.at(-1)!.action!.run())
  expect(restore).toHaveBeenCalledWith(studio.id, 5)
})
