// @vitest-environment jsdom
/**
 * The profile footer as the Mousse Plus account control: the email the helper says this computer is linked to, the
 * plan, Manage in dashboard and Sign out, or Sign in with Mousse Plus. Mousse ID is not shown while Plus is there,
 * even in a build that still has it. The helper is stubbed at `platformRequest` (`netEngine.status`).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetEnginePlus } from '../../src/shared/netEngine/local'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
// A build that still has Mousse ID: Plus must take its place.
vi.mock('../../src/renderer/stores/mousseIdStore', async (original) => ({
  ...(await original<typeof import('../../src/renderer/stores/mousseIdStore')>()),
  useMousseIdAvailable: () => true
}))

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { ProfileSwitcher } = await import('../../src/renderer/components/profiles/ProfileSwitcher')

const profiles = [{ id: 'prf_alpha', displayName: 'Work', status: 'active', isDefault: true, revision: 1 }]
const LINKED: NetEnginePlus = { configured: true, linked: true, plan: 'active', linkedAccount: 'ada@example.com' }

let host: HTMLDivElement
let root: Root
let plus: NetEnginePlus | undefined
let request: ReturnType<typeof vi.fn>
let openLoginUrl: ReturnType<typeof vi.fn>

beforeEach(() => {
  plus = LINKED
  request = vi.fn(async (method: string) => {
    if (method === 'netEngine.status') return { enabled: true, on: true, helper: { state: 'running' }, devices: [], approvals: [], ...(plus ? { plus } : {}) }
    if (method === 'netEngine.plus.signIn') return { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: 'https://dash.mousse.work/link/r/h#v=x' }
    return {}
  })
  openLoginUrl = vi.fn(async () => ({ ok: true }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    profiles: {
      list: async () => ({ profiles, defaultProfileId: 'prf_alpha' }),
      status: async () => ({ binding: { profileId: 'prf_alpha', epoch: 1 } }),
      bind: vi.fn()
    },
    platformRequest: { request },
    providers: { openLoginUrl },
    netEngine: { onChanged: () => () => undefined }
  }
  useAppStore.getState().activateProfile('prf_alpha')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  delete (window as unknown as { mousse?: unknown }).mousse
})

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
}
const render = async () => {
  await act(async () => root.render(createElement(ProfileSwitcher, { onSwitched: () => undefined })))
  await flush()
}
const trigger = () => host.querySelector<HTMLButtonElement>('.profile-sidebar-trigger')!
const openMenu = async () => {
  await act(async () => trigger().click())
  await flush()
}
const accountRows = () =>
  [...document.querySelectorAll('[aria-label="Account"] [role=menuitem]')].map((row) => row.textContent?.trim())
const row = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')].find((item) => item.textContent?.trim() === label)

describe('the profile footer with Mousse Plus', () => {
  it('shows the linked email, the plan, Manage in dashboard and Sign out, and no Mousse ID', async () => {
    await render()
    expect(trigger().getAttribute('aria-label')).toBe('Mousse Plus: ada@example.com, Mousse profile: Work')
    expect(trigger().querySelector('strong')?.textContent).toBe('ada@example.com')
    await openMenu()
    const identity = document.querySelector('.profile-account-identity')?.textContent
    expect(identity).toContain('ada@example.com')
    expect(identity).toContain('Mousse Plus · Plus')
    expect(accountRows()).toEqual(['Manage in dashboard', 'Account settings', 'Sign out'])
    expect(document.body.textContent).not.toContain('Mousse ID')
  })

  it('opens the dashboard, and signs out through the helper', async () => {
    await render()
    await openMenu()
    await act(async () => row('Manage in dashboard')!.click())
    expect(openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work')
    await openMenu()
    await act(async () => row('Sign out')!.click())
    await flush()
    expect(request.mock.calls.filter(([method]) => method === 'netEngine.plus.signOut')).toHaveLength(1)
  })

  it('offers Sign in with Mousse Plus when signed out, which opens the Plus page and Devices', async () => {
    plus = { configured: true, linked: false }
    await render()
    expect(trigger().querySelector('strong')?.textContent).toBe('Sign in')
    await openMenu()
    expect(accountRows()).toEqual(['Sign in with Mousse Plus', 'Account settings'])
    await act(async () => row('Sign in with Mousse Plus')!.click())
    await flush()
    expect(openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work/link/r/h#v=x')
  })

  it('says Signing in… while a sign-in waits, and Mousse Plus when Plus named no email', async () => {
    plus = { configured: true, linked: false, link: { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: 'https://dash.mousse.work/link/r/h' } }
    await render()
    expect(trigger().querySelector('strong')?.textContent).toBe('Signing in…')
    plus = { configured: true, linked: true }
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    expect(trigger().querySelector('strong')?.textContent).toBe('Mousse Plus')
  })

  it('offers Sign in with Mousse Plus again once the pending link expires, and a click starts a new sign-in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const expiresAt = Math.floor(Date.now() / 1000) + 60
      plus = { configured: true, linked: false, link: { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt, browserUrl: 'https://dash.mousse.work/link/r/h' } }
      await act(async () => root.render(createElement(ProfileSwitcher, { onSwitched: () => undefined })))
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(trigger().querySelector('strong')?.textContent).toBe('Signing in…')
      await act(async () => vi.advanceTimersByTime(61_000))
      expect(trigger().querySelector('strong')?.textContent).toBe('Sign in')
      await act(async () => trigger().click())
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(accountRows()[0]).toBe('Sign in with Mousse Plus')
      await act(async () => row('Sign in with Mousse Plus')!.click())
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(request.mock.calls.filter(([method]) => method === 'netEngine.plus.signIn')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
