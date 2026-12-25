// @vitest-environment jsdom
/**
 * The profile footer as the Mousse ID account control: the email the helper says this computer is linked to, the
 * plan, Manage in dashboard and Sign out, or Sign in with Mousse ID. The helper is stubbed at `platformRequest` (`netEngine.status`).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetEnginePlus } from '../../src/shared/netEngine/local'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { ProfileSwitcher } = await import('../../src/renderer/components/profiles/ProfileSwitcher')

const profiles = [{ id: 'prf_alpha', displayName: 'Work', status: 'active', isDefault: true, revision: 1 }]
const LINKED: NetEnginePlus = { configured: true, state: 'connected', plan: 'active', planId: 'plus', linkedAccount: 'ada@example.com' }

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
const render = async (variant?: 'rail') => {
  await act(async () => root.render(createElement(ProfileSwitcher, { onSwitched: () => undefined, variant })))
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

describe('the profile footer with Mousse ID', () => {
  it('never shows the linked email in the clear: scrambled until clicked, beside the plan, Manage in dashboard and Sign out', async () => {
    await render()
    expect(trigger().getAttribute('aria-label')).toBe('Mousse ID, Mousse profile: Work')
    expect(trigger().getAttribute('title')).toBe('Mousse ID')
    expect(trigger().querySelector('strong')?.textContent).toBe('Mousse ID')
    expect(trigger().textContent).not.toContain('ada@example.com')
    await openMenu()
    const identity = document.querySelector('.profile-account-identity')!
    expect(identity.textContent).toContain('Mousse ID')
    expect(identity.textContent).toContain('Plus')
    expect(identity.textContent).not.toContain('ada@example.com')
    const email = identity.querySelector<HTMLButtonElement>('.hidden-email')!
    expect(email.getAttribute('aria-label')).toBe('Show email')
    await act(async () => email.click())
    expect(email.getAttribute('aria-label')).toBe('ada@example.com. Hide email')
    expect(document.querySelector('.profile-account-hint')).toBeNull()
    expect(row('Sign out')!.hasAttribute('aria-describedby')).toBe(false)
    expect(accountRows()).toEqual(['Manage in dashboard', 'Account settings', 'Sign out'])
  })

  it('opens the dashboard, and signs out through the helper', async () => {
    await render()
    await openMenu()
    await act(async () => row('Manage in dashboard')!.click())
    expect(openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work/')
    await openMenu()
    await act(async () => row('Sign out')!.click())
    await flush()
    expect(request.mock.calls.filter(([method]) => method === 'netEngine.plus.signOut')).toHaveLength(1)
  })

  it('offers Sign in with Mousse ID when signed out, which opens the Plus page and Devices', async () => {
    plus = { configured: true, state: 'unlinked' }
    await render()
    expect(trigger().querySelector('strong')?.textContent).toBe('Sign in')
    await openMenu()
    expect(accountRows()).toEqual(['Sign in with Mousse ID', 'Account settings'])
    expect(document.querySelector('.profile-account-hint')).toBeNull()
    await act(async () => row('Sign in with Mousse ID')!.click())
    await flush()
    expect(openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work/link/r/h#v=x')
  })

  it('says Signing in… while a sign-in waits, and Mousse ID with a sign in again hint when Plus named no email', async () => {
    plus = { configured: true, state: 'linking', link: { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: 'https://dash.mousse.work/link/r/h' } }
    await render()
    expect(trigger().querySelector('strong')?.textContent).toBe('Signing in…')
    await openMenu()
    expect(document.querySelector('.profile-account-hint')).toBeNull()
    await act(async () => trigger().click())
    plus = { configured: true, state: 'connected' }
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    expect(trigger().querySelector('strong')?.textContent).toBe('Mousse ID')
    await openMenu()
    expect(document.querySelector('.profile-account-hint')?.textContent).toBe('Sign out and sign in again to show your email.')
    expect(row('Sign out')!.getAttribute('aria-describedby')).toBe('profile-account-hint')
  })

  it('offers Sign in with Mousse ID again once the pending link expires, and a click starts a new sign-in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const expiresAt = Math.floor(Date.now() / 1000) + 60
      plus = { configured: true, state: 'linking', link: { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt, browserUrl: 'https://dash.mousse.work/link/r/h' } }
      await act(async () => root.render(createElement(ProfileSwitcher, { onSwitched: () => undefined })))
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(trigger().querySelector('strong')?.textContent).toBe('Signing in…')
      await act(async () => vi.advanceTimersByTime(61_000))
      expect(trigger().querySelector('strong')?.textContent).toBe('Sign in')
      await act(async () => trigger().click())
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(accountRows()[0]).toBe('Sign in with Mousse ID')
      await act(async () => row('Sign in with Mousse ID')!.click())
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(request.mock.calls.filter(([method]) => method === 'netEngine.plus.signIn')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the profile footer with networking off (release E2E, first run)', () => {
  it('still offers Sign in with Mousse ID, which turns networking on first, then signs in', async () => {
    let on = false
    request.mockImplementation(async (method: string) => {
      if (method === 'netEngine.enable') {
        on = true
        return {}
      }
      if (method === 'netEngine.status')
        return on
          ? { enabled: true, on: true, helper: { state: 'running' }, devices: [], approvals: [], plus: { configured: true, state: 'unlinked' } }
          : { enabled: false, on: false, helper: { state: 'off' }, devices: [], approvals: [] }
      if (method === 'netEngine.plus.signIn') return { browserUrl: 'https://dash.mousse.work/link/r/h#v=x' }
      return {}
    })
    await render()
    expect(trigger().querySelector('strong')?.textContent).toBe('Sign in')
    await openMenu()
    await act(async () => row('Sign in with Mousse ID')!.click())
    await flush()
    const methods = request.mock.calls.map(([method]) => method)
    expect(methods.indexOf('netEngine.enable')).toBeLessThan(methods.indexOf('netEngine.plus.signIn'))
    expect(openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work/link/r/h#v=x')
  })
})

describe('the profile footer with a Mousse ID profile (username and picture)', () => {
  const PICTURE = 'https://plus.test/v1/avatars/7f3a.webp'
  const shown = (scope: ParentNode) => scope.querySelector<HTMLElement>('.plus-avatar[data-plus-avatar]')

  it('shows the username and the picture, and still never the email', async () => {
    plus = { ...LINKED, profile: { username: 'ada.l', avatarUrl: PICTURE, revision: 7 } }
    await render()
    expect(trigger().getAttribute('aria-label')).toBe('ada.l, Mousse profile: Work')
    expect(trigger().querySelector('strong')?.textContent).toBe('ada.l')
    expect(shown(trigger())?.dataset.plusAvatar).toBe('picture')
    expect(shown(trigger())?.querySelector('img')?.getAttribute('src')).toBe(PICTURE)
    await openMenu()
    const identity = document.querySelector('.profile-account-identity')!
    expect(identity.querySelector('strong')?.textContent).toBe('ada.l')
    expect(shown(identity)?.querySelector('img')?.getAttribute('src')).toBe(PICTURE)
    expect(document.body.innerHTML).not.toContain('ada@example.com')
  })

  it('shows the same picture on the rail, while the sidebar is closed', async () => {
    plus = { ...LINKED, profile: { username: 'ada.l', avatarUrl: PICTURE, revision: 7 } }
    await render('rail')
    expect(host.querySelector('.profile-rail-trigger img')?.getAttribute('src')).toBe(PICTURE)
  })

  it('shows the default swirl when the picture fails to load, or with no profile', async () => {
    plus = { ...LINKED, profile: { username: 'ada.l', avatarUrl: PICTURE, revision: 7 } }
    await render()
    await act(async () => shown(trigger())!.querySelector('img')!.dispatchEvent(new Event('error')))
    expect(shown(trigger())?.dataset.plusAvatar).toBe('default')
    expect(shown(trigger())?.querySelector('img')?.getAttribute('src')).not.toBe(PICTURE)
    plus = LINKED
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    expect(shown(trigger())?.dataset.plusAvatar).toBe('default')
    expect(trigger().querySelector('strong')?.textContent).toBe('Mousse ID')
  })
})

describe('the profile button while the service does not say who is signed in', () => {
  const account = { configured: true, state: 'connected' as const, profile: { username: 'ada.l', revision: 7 } }
  const status = (extra: object) => ({ enabled: true, on: true, helper: { state: 'running' }, devices: [], approvals: [], ...extra })
  let changed: (change: { profileId?: string }) => void

  beforeEach(() => {
    ;(window as unknown as { mousse: { netEngine: unknown } }).mousse.netEngine = { onChanged: (listener: typeof changed) => { changed = listener; return () => undefined } }
  })
  const say = async (value: object | undefined) => {
    request.mockImplementation(async (method: string) => {
      if (method === 'netEngine.status' && !value) return new Promise(() => undefined)
      return method === 'netEngine.status' ? value : {}
    })
  }
  const shows = () => trigger().querySelector('strong')?.textContent

  it('keeps the account the last start showed until the service says, then shows what it says', async () => {
    useAppStore.setState({ knownAccount: { profileId: 'prf_alpha', account } })
    await say(undefined)
    await render()
    expect(shows()).toBe('ada.l')
    expect(trigger().querySelector('.plus-avatar')).not.toBeNull()
    // The service answers before its networking has started, then before its helper named the account.
    for (const starting of [status({ on: false, helper: { state: 'off' } }), status({ helper: { state: 'starting' } }), status({})]) {
      await say(starting)
      await act(async () => changed({}))
      await flush()
      expect(shows()).toBe('ada.l')
    }
    await say(status({ plus: { configured: true, state: 'unlinked' } }))
    await act(async () => changed({}))
    await flush()
    expect(shows()).toBe('Sign in')
    // The helper restarts: the account signed out of does not come back.
    await say(status({ helper: { state: 'restarting' } }))
    await act(async () => changed({}))
    await flush()
    expect(host.textContent).not.toContain('ada.l')
  })

  it('shows the profile alone, never Sign in, when no account is known', async () => {
    useAppStore.setState({ knownAccount: null })
    await say(status({ on: false, helper: { state: 'off' } }))
    await render()
    expect(shows()).toBe('Work')
    expect(host.textContent).not.toContain('Sign in')
  })

  it("never shows another profile's account", async () => {
    useAppStore.setState({ knownAccount: { profileId: 'prf_beta', account } })
    await say(undefined)
    await render()
    expect(shows()).toBe('Work')
  })
})
