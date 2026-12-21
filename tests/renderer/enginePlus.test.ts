// @vitest-environment jsdom
/**
 * Settings → Devices with Mousse ID (Phase 4, M16 and M17): sign-in with email or Google on the Plus website,
 * the plan and what is used, the Plus relay per class with copies paused by a line and never a prompt, the
 * used-up and outage lines, and "Remove on all my hosts" with each host's state (design D.1, D.3). The daemon is
 * stubbed at `platformRequest`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  NetEngineDevice,
  NetEnginePlus,
  NetEngineRemoval,
  NetEngineStatus
} from '../../src/shared/netEngine/local'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { EngineDevicesSection } = await import(
  '../../src/renderer/components/netEngine/EngineDevicesSection'
)
const { forgetPlusSignIn } = await import('../../src/renderer/components/netEngine/EnginePlusGroup')
const { removalText } = await import('../../src/renderer/components/netEngine/plusRows')

const PICTURES = ['lilac', 'sorbet', 'lagoon', 'pistachio'].map((id) => ({ id, url: `https://plus.test/v1/avatars/${id}.webp` }))
const phone: NetEngineDevice = { node: 'n1', name: 'Phone', shortId: 'a1b2c3d4', state: 'connected', online: true, direction: 'in' }
const LINKED: NetEnginePlus = {
  configured: true,
  state: 'connected',
  plan: 'active',
  planId: 'plus',
  bulk: { allowance: 50 * 1024 ** 3, available: 20 * 1024 ** 3 },
  interactive: { allowance: 1024 ** 3, available: 512 * 1024 ** 2 }
}

function daemon(
  initial: Partial<NetEngineStatus> = {},
  /**
   * What `netEngine.plus.signIn` answers, and methods that fail with an error (its message is what shows). For the
   * picture picker: `setFailsOnce` fails the first `netEngine.plus.setPicture`, `setWaits` holds each one until it
   * settles, and `offered` is what `netEngine.plus.pictures` answers after its first read.
   */
  options: {
    signIn?: Record<string, unknown>
    fails?: Record<string, Error>
    setFailsOnce?: Error
    setWaits?: Promise<unknown>
    offered?: typeof PICTURES
  } = {}
) {
  const state: { status: NetEngineStatus } = {
    status: {
      enabled: true,
      on: true,
      helper: { state: 'running' },
      identity: 'me',
      devices: [phone],
      approvals: [],
      ...initial
    }
  }
  const calls: Array<[string, any]> = []
  const changed = new Set<(change: { profileId?: string }) => void>()
  const request = vi.fn(async (method: string, params: any) => {
    calls.push([method, params])
    const fail = options.fails?.[method]
    if (fail) throw fail
    switch (method) {
      // Turning networking on brings Mousse ID up, signed out (a fresh install).
      case 'netEngine.enable':
        state.status = { ...state.status, on: true, helper: { state: 'running' }, plus: { configured: true, state: 'unlinked' } }
        return state.status
      case 'netEngine.plus.signIn':
        return options.signIn ?? { userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0 }
      case 'netEngine.plus.pictures':
        return { pictures: calls.filter(([name]) => name === method).length > 1 ? (options.offered ?? PICTURES) : PICTURES }
      // The daemon saves the picture and answers the status with the new profile.
      case 'netEngine.plus.setPicture': {
        const failOnce = options.setFailsOnce
        options.setFailsOnce = undefined
        if (failOnce) throw failOnce
        await options.setWaits
        const plus = state.status.plus!
        const url = PICTURES.find((picture) => picture.id === params.id)!.url
        state.status = { ...state.status, plus: { ...plus, profile: { ...plus.profile!, avatarUrl: url, revision: plus.profile!.revision + 1 } } }
        return state.status
      }
      case 'netEngine.removeEverywhere.plan':
        return {
          hosts: [
            { host: 'h1', name: 'Studio', grant: 4 },
            { host: 'h2', name: 'Office', grant: 7 },
            { host: 'h3', name: 'Laptop', grant: null }
          ]
        }
      case 'bridge.nodes':
        return { nodes: [] }
      case 'net.status':
        return { enabled: false }
      default:
        return state.status
    }
  })
  const openLoginUrl = vi.fn(async () => ({ ok: true }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    providers: { openLoginUrl },
    netEngine: {
      onChanged: (cb: (change: { profileId?: string }) => void) => {
        changed.add(cb)
        return () => changed.delete(cb)
      }
    }
  }
  return {
    openLoginUrl,
    called: (method: string) => calls.filter(([name]) => name === method).map(([, params]) => params),
    change: async (next: Partial<NetEngineStatus>) => {
      state.status = { ...state.status, ...next }
      await act(async () => {
        for (const cb of changed) cb({})
      })
      await flush()
    }
  }
}

let root: Root
let host: HTMLElement
beforeEach(() => {
  forgetPlusSignIn()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
})

const flush = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}
const mount = async () => {
  await act(async () => root.render(createElement(EngineDevicesSection)))
  await flush()
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name || item.getAttribute('aria-label') === name
  )
const click = async (target: HTMLElement | null | undefined) => {
  expect(target).toBeTruthy()
  await act(async () => target!.click())
  await flush()
}
/** The chosen device's menu, where Remove on all my hosts sits. */
const canUseActions = (name: string) => document.querySelector<HTMLButtonElement>(`[aria-label="Actions for ${name}"]`)
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === label)
const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ')
/** The removed device's row title, and whether it reads as a warning. */
const removalTitle = () => {
  const title = host.querySelector('[data-removal="x1"] .settings-item-title')
  const span = title?.querySelector('span') ?? title
  return { line: span?.textContent?.trim(), warn: !!span?.classList.contains('settings-status-warn') }
}
const statusLines = () => [...document.querySelectorAll('[role="status"]')].map((item) => item.textContent?.trim())

/** The email field and its form on the sign-in card. */
const emailField = () => document.querySelector<HTMLInputElement>('input[aria-label="Email"]')
const typeEmail = async (value: string) => {
  const input = emailField()!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
/** The page the browser was sent to, last. */
const opened = (d: ReturnType<typeof daemon>) => new URL(String(d.openLoginUrl.mock.calls.at(-1)?.[0 as never]))
const PENDING = { configured: true, state: 'linking', link: { userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0 } }

describe('Mousse ID in Settings → Devices', () => {
  it('shows nothing for Plus in a build without a Plus address', async () => {
    daemon({ plus: { configured: false, state: 'unlinked' } })
    await mount()
    expect(button('Continue with email')).toBeUndefined()
    expect(text()).not.toContain('Mousse ID')
  })

  it('on an older Plus, leads with Continue with email and Continue with Google, and keeps a self-hosted relay a quiet link', async () => {
    forgetPlusSignIn(true)
    daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    const card = host.querySelector('[data-settings-anchor="account-mousse-plus"]')!
    // Plus is the first thing on the page, above the devices.
    expect(host.querySelector('[data-settings-anchor]')).toBe(card)
    const controls = [...card.querySelectorAll('input, button')].map(
      (item) => item.getAttribute('aria-label') ?? item.textContent?.trim()
    )
    expect(controls).toEqual(['Email', 'Continue with email', 'Continue with Google', 'Use a self-hosted relay'])
    expect(button('Continue with email')!.classList.contains('primary')).toBe(true)
    const relay = button('Use a self-hosted relay')!
    expect(relay.className).toBe('plus-signin-alt')
    expect(relay.classList.contains('settings-btn')).toBe(false)
    expect(text()).not.toMatch(/top up|paid/i)
  })

  it('signs in with email: the browser opens the Plus website with the code and email in the fragment, never the query', async () => {
    forgetPlusSignIn(true)
    const d = daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    await typeEmail(' ada@example.com ')
    await click(button('Continue with email'))
    expect(d.called('netEngine.plus.signIn')).toHaveLength(1)
    const page = opened(d)
    expect(page.origin + page.pathname).toBe('https://plus.test/link')
    expect(page.search).toBe('')
    expect(new URLSearchParams(page.hash.slice(1))).toEqual(new URLSearchParams({ code: 'WXYZ-1234', email: 'ada@example.com' }))
  })

  it('asks for an email address before starting, and starts nothing for a bad one', async () => {
    forgetPlusSignIn(true)
    const d = daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    await typeEmail('ada')
    await click(button('Continue with email'))
    expect(d.called('netEngine.plus.signIn')).toHaveLength(0)
    expect(d.openLoginUrl).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Enter your email address.')
  })

  it('signs in with Google: the fragment names the provider', async () => {
    forgetPlusSignIn(true)
    const d = daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    await click(button('Continue with Google'))
    const page = opened(d)
    expect(page.search).toBe('')
    expect(Object.fromEntries(new URLSearchParams(page.hash.slice(1)))).toEqual({ code: 'WXYZ-1234', provider: 'google' })
  })

  it('shows Finish in your browser with the code while the helper waits, opens the same page again, and can cancel', async () => {
    forgetPlusSignIn(true)
    const d = daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    await click(button('Continue with Google'))
    await d.change({ plus: PENDING })
    expect(text()).toContain('Finish in your browser')
    expect(host.querySelector('.engine-plus-code')?.textContent).toBe('WXYZ-1234')
    expect(button('Continue with email')).toBeUndefined()
    await click(button('Open the page again'))
    expect(d.openLoginUrl).toHaveBeenCalledTimes(2)
    expect(opened(d).hash).toBe('#code=WXYZ-1234&provider=google')
    await click(button('Cancel sign-in'))
    expect(d.called('netEngine.plus.cancel')).toHaveLength(1)
  })

  it('opens the same page again after Settings switched sections and back', async () => {
    forgetPlusSignIn(true)
    const d = daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    await typeEmail('ada@example.com')
    await click(button('Continue with email'))
    await d.change({ plus: PENDING })
    // The card is rendered afresh, as after leaving Devices and coming back.
    act(() => root.unmount())
    root = createRoot(host)
    await mount()
    await click(button('Open the page again'))
    expect(opened(d).hash).toBe('#code=WXYZ-1234&email=ada%40example.com')
  })

  it('turns back to the sign-in card when the code expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      const expiresAt = Math.floor(Date.now() / 1000) + 60
      daemon({ plus: { ...PENDING, link: { ...PENDING.link, expiresAt } } })
      await act(async () => root.render(createElement(EngineDevicesSection)))
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(text()).toContain('Finish in your browser')
      expect(text()).toContain('1:00 left')
      await act(async () => vi.advanceTimersByTime(61_000))
      expect(text()).not.toContain('WXYZ-1234')
      expect(text()).toContain('The code expired. Sign in again.')
      expect(button('Continue with email')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['denied', 'Sign-in was declined.'],
    ['expired', 'The code expired. Sign in again.'],
    ['gone', 'Sign-in ended. Sign in again.']
  ])('says how a sign-in that did not finish ended: %s', async (linkResult, line) => {
    daemon({ plus: { configured: true, state: 'unlinked', linkResult } })
    await mount()
    expect(text()).toContain(line)
    expect(button('Sign in with Mousse ID')).toBeTruthy()
  })

  it('shows the account once the helper says the sign-in was approved', async () => {
    const d = daemon({ plus: PENDING })
    await mount()
    await d.change({ plus: { ...LINKED, linkResult: 'approved' } })
    expect(text()).not.toContain('Finish in your browser')
    expect(text()).toContain('Mousse ID')
    expect(text()).toContain('Connected')
    expect(button('Sign out')).toBeTruthy()
  })

  const GB = 1024 ** 3
  const RESETS = Date.UTC(2027, 0, 1, 12) / 1000
  const resets = `resets ${new Date(RESETS * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`
  it.each([
    {
      name: 'nothing used: the whole allowance',
      pools: { interactive: { allowance: GB, used: 0, available: GB }, bulk: { allowance: 10 * GB, used: 0, available: 10 * GB } },
      line: `10.00 GB of 10.00 GB left · ${resets}`,
      warn: false
    },
    {
      name: 'copies closer to running out, never added to typing',
      pools: { interactive: { allowance: GB, used: GB / 2, available: GB / 2 }, bulk: { allowance: 10 * GB, used: 8 * GB, available: 2 * GB } },
      line: `2.00 GB of 10.00 GB left · ${resets}`,
      warn: true
    },
    {
      name: 'typing closer to running out, named',
      pools: { interactive: { allowance: GB, used: 0.875 * GB, available: 0.125 * GB }, bulk: { allowance: 10 * GB, used: GB, available: 9 * GB } },
      line: `Typing: 128.0 MB of 1.00 GB left · ${resets}`,
      warn: true
    },
    {
      name: 'the reported use counts, not what open transfers hold',
      pools: { interactive: { allowance: GB, used: 0, available: GB }, bulk: { allowance: 10 * GB, used: GB, available: 7 * GB } },
      line: `9.00 GB of 10.00 GB left · ${resets}`,
      warn: false
    },
    {
      name: 'copies used up, said as such',
      pools: { interactive: { allowance: GB, available: GB }, bulk: { allowance: 10 * GB, used: 10 * GB, available: 0 } },
      line: `Copies used up · ${resets}`,
      warn: true
    }
  ])('says the Mousse relay allowance in one line while it is in use: $name', async ({ pools, line, warn }) => {
    const d = daemon({ plus: { ...LINKED, ...pools, usageResetsAt: RESETS, relayInUse: true } })
    await mount()
    const relay = host.querySelector('[data-plus-relay]')!
    expect(relay.textContent).toBe(line)
    expect(relay.classList.contains('settings-status-warn')).toBe(warn)
    expect(relay.closest('.settings-item')?.querySelector('.settings-item-title')?.textContent).toBe('Mousse relay')
    // One line: no separate Typing or Copies rows.
    expect(host.querySelector('[data-plus-usage]')).toBeNull()
    // Not in use: no line at all.
    await d.change({ plus: { ...LINKED, ...pools, usageResetsAt: RESETS } })
    expect(host.querySelector('[data-plus-relay]')).toBeNull()
  })

  it('shows a free account as Free, never Plus or a renewal, although its free period is active', async () => {
    daemon({
      plus: {
        ...LINKED,
        planId: 'free',
        periodEndsAt: Date.UTC(2027, 0, 1, 12) / 1000,
        usageResetsAt: Date.UTC(2027, 0, 1, 12) / 1000
      }
    })
    await mount()
    expect(text()).toContain('Free · Connected')
    expect(text()).not.toContain('renews')
    expect(text()).not.toMatch(/\bPlus ·/)
  })

  it('shows the plan, and never a block’s lifetime as time left on the Mousse relay', async () => {
    // Blocks that last about 2h and 5m: their lifetime is not a limit, and shows nowhere.
    const relay = {
      interactive: { state: 'funded' as const, bytesLeft: 1000, lastsSecs: 7200 },
      bulk: { state: 'funded' as const, bytesLeft: 1000, lastsSecs: 300 }
    }
    const d = daemon({ plus: { ...LINKED, relay } })
    await mount()
    expect(text()).toContain('Plus · Connected')
    // Blocks held, nothing running through it: no relay row.
    expect(host.querySelector('[data-plus-relay]')).toBeNull()
    expect(text()).not.toContain('Mousse relay')
    await d.change({ plus: { ...LINKED, relay, relayInUse: true } })
    expect(host.querySelector('[data-plus-relay]')?.textContent).toBe('20.00 GB of 50.00 GB left')
    expect(text()).not.toMatch(/\d+(h|m) left|about/)
    expect(statusLines()).toEqual([])
  })

  it('pauses copies over the Mousse relay with a line, never a prompt, while typing goes on', async () => {
    const d = daemon({
      plus: {
        ...LINKED,
        relayInUse: true,
        relay: {
          interactive: { state: 'funded', bytesLeft: 1000, lastsSecs: 7200 },
          bulk: { state: 'funded', bytesLeft: 0 }
        }
      }
    })
    await mount()
    await d.change({
      plus: {
        ...LINKED,
        relayInUse: true,
        relay: {
          interactive: { state: 'funded', bytesLeft: 1000, lastsSecs: 7200 },
          bulk: { state: 'paused', bytesLeft: 0, refillError: 'allowance_used' }
        }
      }
    })
    expect(statusLines()).toEqual([
      'Copy allowance used up for this period.',
      'Copies over the Mousse relay are paused.'
    ])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    // Resumed on its own: the line goes.
    await d.change({
      plus: { ...LINKED, relay: { bulk: { state: 'funded', bytesLeft: 9000, lastsSecs: 60 } } }
    })
    expect(statusLines()).toEqual([])
  })

  it('says the typing allowance is used up, with no top-up', async () => {
    daemon({
      plus: { ...LINKED, relay: { interactive: { state: 'unfunded', bytesLeft: 0, refillError: 'balance_empty' } } }
    })
    await mount()
    expect(statusLines()).toEqual(['Typing allowance used up for this period.'])
    expect(text()).not.toMatch(/top up|paid/i)
  })

  it.each([
    ['connected', { state: 'connected' }, 'Plus · Connected', true],
    ['degraded', { state: 'degraded' }, 'Plus · Limited', false],
    ['offline', { state: 'offline', since: 1_700_000_000 }, `Plus · Offline since ${new Date(1_700_000_000_000).toLocaleString()}`, false]
  ] as const)('shows green Connected only while Plus is connected: %s', async (_name, state, line, green) => {
    daemon({ plus: { ...LINKED, ...state } as NetEnginePlus })
    await mount()
    const word = host.querySelector<HTMLElement>('[data-plus-state]')!
    expect(word.dataset.plusState).toBe(state.state)
    expect(text()).toContain(line)
    expect(word.classList.contains('settings-status-ok')).toBe(green)
    if (!green) {
      expect(word.textContent).not.toContain('Connected')
      expect(word.classList.contains('settings-status-warn')).toBe(true)
      expect(word.title).not.toBe('')
    }
    // What was last known still shows, signed in.
    expect(button('Sign out')).toBeTruthy()
  })

  it('says the linked account first, and opens the Plus dashboard from Manage in dashboard', async () => {
    const d = daemon({ plus: { ...LINKED, linkedAccount: 'ada@example.com' } })
    await mount()
    const line = host.querySelector('[data-settings-anchor="account-mousse-plus"] .settings-item-desc')?.textContent
    expect(line?.startsWith('Linked to ')).toBe(true)
    // The email is scrambled until clicked, as provider account emails are.
    expect(line).not.toContain('ada@example.com')
    expect(host.querySelector('[data-plus-account] .hidden-email')?.getAttribute('aria-label')).toBe('Show email')
    expect(host.querySelector('[data-settings-anchor="account-mousse-plus"] .plus-avatar')?.getAttribute('data-plus-avatar')).toBe('default')
    await click(button('Manage in dashboard'))
    expect(d.openLoginUrl).toHaveBeenLastCalledWith('https://dash.mousse.work/')
  })

  it('opens Manage in dashboard on the Plus website this computer uses', async () => {
    const d = daemon({ plus: { ...LINKED, dashboard: 'https://dash.plus.test' } })
    await mount()
    await click(button('Manage in dashboard'))
    expect(d.openLoginUrl).toHaveBeenLastCalledWith('https://dash.plus.test/')
  })

  it('names the username and shows the picture once Plus has a profile', async () => {
    daemon({ plus: { ...LINKED, linkedAccount: 'ada@example.com', profile: { username: 'ada.l', avatarUrl: 'https://plus.test/v1/avatars/7f3a.webp', revision: 2 } } })
    await mount()
    const row = host.querySelector('[data-settings-anchor="account-mousse-plus"]')!
    expect(row.querySelector('.settings-item-desc')?.textContent?.startsWith('Linked to ada.l · ')).toBe(true)
    expect(row.querySelector('.plus-avatar img')?.getAttribute('src')).toBe('https://plus.test/v1/avatars/7f3a.webp')
    expect(host.innerHTML).not.toContain('ada@example.com')
  })

  // A picture that failed to load (offline, say) shows the default swirl, and is tried again on Refresh and when the
  // network is back: off screen, so the swirl stays until it has loaded. jsdom loads no pictures, so each retry is a
  // stand-in the test loads or fails.
  it('tries a picture that failed again on Refresh and once online, and shows a later picture at once', async () => {
    const retries: Array<{ src: string; onload: (() => void) | null; onerror: (() => void) | null }> = []
    vi.stubGlobal('Image', class {
      src = ''
      referrerPolicy = ''
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor() {
        retries.push(this)
      }
    })
    try {
      const first = 'https://plus.test/v1/avatars/7f3a.webp'
      const later = 'https://plus.test/v1/avatars/9b1c.webp'
      const d = daemon({ plus: { ...LINKED, profile: { username: 'ada', avatarUrl: first, revision: 2 } } })
      await mount()
      const avatar = () => host.querySelector('[data-settings-anchor="account-mousse-plus"] .plus-avatar')!
      const shown = () => avatar().querySelector('img')!.getAttribute('src')
      const fail = () => act(async () => void avatar().querySelector('img')!.dispatchEvent(new Event('error')))

      await fail()
      expect(avatar().getAttribute('data-plus-avatar')).toBe('default')
      expect(retries).toHaveLength(0)
      // Refresh while still offline: tried again, failed again, the swirl throughout.
      await click(button('Refresh'))
      expect(d.called('netEngine.plus.refresh')).toHaveLength(1)
      expect(retries.map((retry) => retry.src)).toEqual([first])
      expect(shown()).not.toBe(first)
      await act(async () => retries[0]!.onerror!())
      expect(avatar().getAttribute('data-plus-avatar')).toBe('default')
      // Back online: tried again, and shown once it has loaded.
      await act(async () => void window.dispatchEvent(new Event('online')))
      expect(retries.map((retry) => retry.src)).toEqual([first, first])
      expect(shown()).not.toBe(first)
      await act(async () => retries[1]!.onload!())
      expect(avatar().getAttribute('data-plus-avatar')).toBe('picture')
      expect(shown()).toBe(first)

      // A picture that failed does not hold back the next one the helper names.
      await fail()
      await d.change({ plus: { ...LINKED, profile: { username: 'ada', avatarUrl: later, revision: 2 } } })
      expect(avatar().getAttribute('data-plus-avatar')).toBe('picture')
      expect(shown()).toBe(later)
      expect(retries).toHaveLength(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('refreshes, and signs out of Mousse ID through the helper', async () => {
    const d = daemon({ plus: LINKED })
    await mount()
    await click(button('Refresh'))
    await click(button('Sign out'))
    expect(d.called('netEngine.plus.refresh')).toHaveLength(1)
    expect(d.called('netEngine.plus.signOut')).toHaveLength(1)
  })
})

describe('Choosing the Mousse ID picture', () => {
  const PROFILED: NetEnginePlus = { ...LINKED, profile: { username: 'ada', avatarUrl: PICTURES[2]!.url, revision: 3 } }
  const options = () => [...host.querySelectorAll<HTMLButtonElement>('.plus-picture-grid [role="radio"]')]
  const marked = () => options().filter((option) => option.getAttribute('aria-checked') === 'true').map((option) => option.getAttribute('aria-label'))
  const tabStops = () => options().filter((option) => option.tabIndex === 0).map((option) => option.getAttribute('aria-label'))
  const focused = () => document.activeElement?.getAttribute('aria-label')
  const press = async (key: string) => {
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    await flush()
  }

  it('offers Change picture only when the account has a profile', async () => {
    daemon({ plus: LINKED })
    await mount()
    expect(button('Refresh')).toBeTruthy()
    expect(button('Change picture')).toBeUndefined()
    act(() => root.unmount())
    root = createRoot(host)
    daemon({ plus: PROFILED })
    await mount()
    expect(button('Change picture')).toBeTruthy()
  })

  it('marks the current picture, or none for an uploaded photo, and makes it the one tab stop', async () => {
    const rows: Array<[string | undefined, string[], string]> = [
      [PICTURES[2]!.url, ['Lagoon'], 'Lagoon'],
      ['https://plus.test/v1/avatars/0f9e.webp', [], 'Lilac']
    ]
    for (const [avatarUrl, expectedMarked, stop] of rows) {
      daemon({ plus: { ...LINKED, profile: { username: 'ada', avatarUrl, revision: 3 } } })
      await mount()
      await click(button('Change picture'))
      expect(options()).toHaveLength(4)
      expect(marked()).toEqual(expectedMarked)
      expect(tabStops()).toEqual([stop])
      expect(focused()).toBe(stop)
      act(() => root.unmount())
      root = createRoot(host)
    }
  })

  it('moves with the arrow keys without saving, saves on Enter, and shows the new picture in the row', async () => {
    const d = daemon({ plus: PROFILED })
    await mount()
    await click(button('Change picture'))
    await press('ArrowRight')
    expect(focused()).toBe('Pistachio')
    expect(tabStops()).toEqual(['Pistachio'])
    await press('ArrowRight')
    expect(focused()).toBe('Lilac')
    await press('ArrowLeft')
    expect(focused()).toBe('Pistachio')
    expect(d.called('netEngine.plus.setPicture')).toHaveLength(0)
    expect(marked()).toEqual(['Lagoon'])
    await press('Enter')
    expect(d.called('netEngine.plus.setPicture')).toEqual([{ id: 'pistachio' }])
    expect(marked()).toEqual(['Pistachio'])
    const row = host.querySelector('[data-settings-anchor="account-mousse-plus"]')!
    expect(row.querySelector('.settings-item-lead .plus-avatar img')?.getAttribute('src')).toBe(PICTURES[3]!.url)
  })

  it('picks with Space, and goes to the ends with Home and End', async () => {
    const d = daemon({ plus: PROFILED })
    await mount()
    await click(button('Change picture'))
    await press('End')
    expect(focused()).toBe('Pistachio')
    await press('Home')
    expect(focused()).toBe('Lilac')
    expect(d.called('netEngine.plus.setPicture')).toHaveLength(0)
    await press(' ')
    expect(d.called('netEngine.plus.setPicture')).toEqual([{ id: 'lilac' }])
    expect(marked()).toEqual(['Lilac'])
  })

  it('keeps focus on the picture being saved: the arrow keys do not move until it is saved', async () => {
    let saved!: () => void
    const d = daemon({ plus: PROFILED }, { setWaits: new Promise<void>((resolve) => { saved = resolve }) })
    await mount()
    await click(button('Change picture'))
    await press('ArrowRight')
    await press('Enter')
    expect(d.called('netEngine.plus.setPicture')).toEqual([{ id: 'pistachio' }])
    await press('ArrowRight')
    await press('Home')
    expect(focused()).toBe('Pistachio')
    expect(tabStops()).toEqual(['Pistachio'])
    await act(async () => saved())
    await flush()
    expect(marked()).toEqual(['Pistachio'])
    expect(focused()).toBe('Pistachio')
  })

  it('reads the list again once when a pick finds it no longer offered (a restart), then saves', async () => {
    const restarted = new Error("That picture isn't offered any more. Pick another.")
    const d = daemon({ plus: PROFILED }, { setFailsOnce: restarted })
    await mount()
    await click(button('Change picture'))
    await press('ArrowRight')
    await press('Enter')
    expect(d.called('netEngine.plus.pictures')).toHaveLength(2)
    expect(d.called('netEngine.plus.setPicture')).toEqual([{ id: 'pistachio' }, { id: 'pistachio' }])
    expect(marked()).toEqual(['Pistachio'])
    expect(host.querySelector('.plus-picture-picker [role="alert"]')).toBeNull()

    // Plus really no longer offers it: the line shows, and it is not tried again.
    act(() => root.unmount())
    root = createRoot(host)
    const gone = daemon({ plus: PROFILED }, { setFailsOnce: restarted, offered: PICTURES.slice(0, 3) })
    await mount()
    await click(button('Change picture'))
    await press('ArrowRight')
    await press('Enter')
    expect(gone.called('netEngine.plus.setPicture')).toHaveLength(1)
    expect(host.querySelector('.plus-picture-picker [role="alert"]')?.textContent).toBe(restarted.message)
    expect(marked()).toEqual(['Lagoon'])
  })

  it('closes when the profile goes away, and stays closed when it comes back', async () => {
    const d = daemon({ plus: PROFILED })
    await mount()
    await click(button('Change picture'))
    expect(options()).toHaveLength(4)
    await d.change({ plus: LINKED })
    expect(host.querySelector('.plus-picture-picker')).toBeNull()
    await d.change({ plus: PROFILED })
    expect(button('Change picture')).toBeTruthy()
    expect(host.querySelector('.plus-picture-picker')).toBeNull()
  })

  it('closes on Escape and gives focus back to Change picture, also when the pictures did not load', async () => {
    daemon({ plus: PROFILED })
    await mount()
    await click(button('Change picture'))
    expect(focused()).toBe('Lagoon')
    await press('Escape')
    expect(options()).toHaveLength(0)
    expect(focused()).toBe('Change picture')
    expect(button('Change picture')!.getAttribute('aria-expanded')).toBe('false')

    act(() => root.unmount())
    root = createRoot(host)
    daemon({ plus: PROFILED }, { fails: { 'netEngine.plus.pictures': new Error("Mousse ID can't be reached. Try again later.") } })
    await mount()
    await click(button('Change picture'))
    expect(host.querySelector('.plus-picture-picker [role="alert"]')?.textContent).toBe("Mousse ID can't be reached. Try again later.")
    expect(host.querySelector('[aria-busy="true"]')).toBeNull()
    button('Change picture')!.focus()
    await press('Escape')
    expect(host.querySelector('.plus-picture-picker')).toBeNull()
    expect(focused()).toBe('Change picture')
  })
})

describe('Remove on all my hosts', () => {
  it('lists each host with the grant it named, says which hosts do not know the device, and removes on the chosen ones', async () => {
    const d = daemon()
    await mount()
    await click(canUseActions('Phone'))
    await click(menuItem('Remove on all my hosts…'))
    expect(d.called('netEngine.removeEverywhere.plan')).toEqual([{ node: 'n1' }])
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Not known on Laptop')
    const office = dialog.querySelector<HTMLInputElement>('[data-host="h2"] input')!
    expect(office.checked).toBe(true)
    expect(dialog.querySelector('[data-host="h3"] input')).toBeNull()
    await click(office)
    await click(
      [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === 'Remove')
    )
    expect(d.called('netEngine.removeEverywhere')).toEqual([{ node: 'n1', hosts: [{ host: 'h1', grant: 4 }] }])
  })

  it('offers it only once the helper has said who this computer is', async () => {
    daemon({ identity: undefined })
    await mount()
    await click(canUseActions('Phone'))
    expect(menuItem('Remove on all my hosts…')).toBeUndefined()
    expect(menuItem('Remove…')).toBeTruthy()
  })

  // Every state of design D.3, and the host named by its name here or the start of its id.
  const removal = (fields: Partial<NetEngineRemoval>): NetEngineRemoval => ({
    id: 'r1',
    host: 'h1aaaaaaaaaa',
    hostName: 'Studio',
    removed: 'x1',
    name: 'Phone',
    grant: 4,
    state: 'waiting',
    ...fields
  })
  it.each<[string, Partial<NetEngineRemoval>, string, boolean]>([
    ['applied', { state: 'done', result: 'applied' }, 'Removed', false],
    // A newer pairing of the device keeps its access on that host.
    ['stale', { state: 'done', result: 'stale' }, 'Already replaced by a newer pairing', true],
    ['refused', { state: 'done', result: 'refused' }, 'Refused', true],
    ['sent by mail', { state: 'sent' }, 'Waiting (sent)', false],
    ['fetched by the host', { state: 'delivered' }, 'Delivered, not confirmed', false],
    ['inbox full', { state: 'quota' }, 'Waiting for Studio to collect its mail', false],
    ['kept here', { state: 'waiting' }, 'Waits until this device reaches Studio', false],
    ['kept here, host unknown here', { state: 'waiting', hostName: undefined }, 'Waits until this device reaches h1aaaaaa', false],
    ['too old', { state: 'expired' }, "Couldn't remove from Studio; remove it there", true]
  ])('%s', (_name, fields, line, warn) => {
    const view = removalText(removal(fields))
    expect(view.line).toBe(line)
    expect(!!view.warn).toBe(warn)
  })

  it("shows each host's state under the removed device", async () => {
    daemon({
      removals: [
        removal({ id: 'r1', state: 'done', result: 'applied' }),
        removal({ id: 'r2', host: 'h2', hostName: 'Office', state: 'quota' })
      ]
    })
    await mount()
    expect(host.querySelector('[data-removal="x1"]')?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Studio: Removed · Office: Waiting for Office to collect its mail'
    )
    expect(removalTitle()).toEqual({ line: 'Removing Phone on my hosts', warn: false })
  })

  it.each<[string, Array<Partial<NetEngineRemoval>>, string, boolean]>([
    ['every host removed it', [{ state: 'done', result: 'applied' }, { state: 'done', result: 'applied' }], 'Phone removed on my hosts', false],
    ['one host refused', [{ state: 'done', result: 'applied' }, { state: 'done', result: 'refused' }], 'Phone not removed on every host', true],
    ['one host keeps a newer pairing', [{ state: 'done', result: 'applied' }, { state: 'done', result: 'stale' }], 'Phone not removed on every host', true],
    ['one host never answered in time', [{ state: 'sent' }, { state: 'expired' }], 'Phone not removed on every host', true]
  ])('titles the removal by its hosts’ states: %s', async (_name, states, line, warn) => {
    daemon({
      removals: states.map((fields, index) => removal({ id: `r${index}`, host: `h${index}`, hostName: `Host ${index}`, ...fields }))
    })
    await mount()
    expect(removalTitle()).toEqual({ line, warn })
  })

  it('asks again for a host that named the device later, and sends the answer', async () => {
    const d = daemon({ removalAsks: [{ identity: 'x1', name: 'Phone', host: 'h3', hostName: 'Laptop', grant: 12 }] })
    await mount()
    expect(statusLines()).toContain('Phone is also on Laptop. Remove it there?RemoveKeep')
    await click(button('Keep'))
    expect(d.called('netEngine.removeEverywhere.answer')).toEqual([
      { identity: 'x1', host: 'h3', grant: 12, yes: false }
    ])
  })
})

describe('Mousse ID sign-in through the browser (a newer Plus)', () => {
  const BROWSER_URL = 'https://dash.mousse.work/link/r/abc#v=verifier'
  const BROWSER_PENDING: NetEnginePlus = {
    configured: true,
    state: 'linking',
    link: { userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: BROWSER_URL }
  }
  const typeCode = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const useCode = () => click(button('Use code'))

  it('offers one Sign in with Mousse ID button, with no email or Google in the app', async () => {
    daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    const card = host.querySelector('[data-settings-anchor="account-mousse-plus"]')!
    const controls = [...card.querySelectorAll('input, button')].map(
      (item) => item.getAttribute('aria-label') ?? item.textContent?.trim()
    )
    expect(controls).toEqual(['Sign in with Mousse ID', 'Use a self-hosted relay'])
    expect(button('Sign in with Mousse ID')!.classList.contains('primary')).toBe(true)
  })

  it('on an older Plus (no browser page), opens its page with the code, then offers email and Google', async () => {
    const d = daemon({ plus: { configured: true, state: 'unlinked' } })
    await mount()
    await click(button('Sign in with Mousse ID'))
    expect(opened(d).hash).toBe('#code=WXYZ-1234')
    await d.change({ plus: { configured: true, state: 'unlinked', linkResult: 'expired' } })
    expect(button('Sign in with Mousse ID')).toBeUndefined()
    expect(button('Continue with email')).toBeTruthy()
    expect(button('Continue with Google')).toBeTruthy()
  })

  it('opens the page Plus gave as it is, with no code added, and shows Finish in your browser with no code to check', async () => {
    const d = daemon(
      { plus: { configured: true, state: 'unlinked' } },
      { signIn: { userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: BROWSER_URL } }
    )
    await mount()
    await click(button('Sign in with Mousse ID'))
    expect(d.openLoginUrl).toHaveBeenCalledTimes(1)
    expect(String(d.openLoginUrl.mock.calls[0]?.[0 as never])).toBe(BROWSER_URL)
    await d.change({ plus: BROWSER_PENDING })
    expect(text()).toContain('Finish in your browser…')
    expect(host.querySelector('.engine-plus-code')).toBeNull()
    expect(button('Paste code')).toBeTruthy()
    await click(button('Open the page again'))
    expect(String(d.openLoginUrl.mock.calls.at(-1)?.[0 as never])).toBe(BROWSER_URL)
    await click(button('Cancel'))
    expect(d.called('netEngine.plus.cancel')).toHaveLength(1)
  })

  it('never opens a browser page that is not https', async () => {
    const d = daemon(
      { plus: { configured: true, state: 'unlinked' } },
      { signIn: { userCode: 'C', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: 'javascript:alert(1)' } }
    )
    await mount()
    await click(button('Sign in with Mousse ID'))
    expect(d.openLoginUrl).not.toHaveBeenCalled()
  })

  it('keeps a code that did not pass in the field, and drops its error once signed in', async () => {
    const d = daemon({ plus: BROWSER_PENDING }, { fails: { 'netEngine.plus.code': new Error('No sign-in is waiting for a code. Sign in again.') } })
    await mount()
    await click(button('Paste code'))
    await typeCode('ABCD-EFGH')
    await useCode()
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.value).toBe('ABCD-EFGH')
    expect(document.querySelector('[role="alert"]')).toBeTruthy()
    await d.change({ plus: LINKED })
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('sends a pasted code to the helper, trimmed', async () => {
    const d = daemon({ plus: BROWSER_PENDING })
    await mount()
    await click(button('Paste code'))
    await typeCode('  abcd-efgh ')
    await useCode()
    expect(d.called('netEngine.plus.code')).toEqual([{ code: 'abcd-efgh' }])
  })

  it.each([
    ['bad_code', "That isn't a sign-in code. Copy it from the Mousse ID page and try again."],
    ['no_link', 'No sign-in is waiting for a code. Sign in again.'],
    ['code_rejected', "Mousse ID didn't accept that code. Show a new code on the Mousse ID page and paste it."]
  ])('says a pasted code that did not pass (%s) in a plain line', async (_code, line) => {
    daemon({ plus: BROWSER_PENDING }, { fails: { 'netEngine.plus.code': new Error(line) } })
    await mount()
    await click(button('Paste code'))
    await typeCode('ABCD-EFGH')
    await useCode()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(line)
  })

  it('says when Plus refused a code the browser handed back, and the sign-in goes on', async () => {
    const d = daemon({ plus: BROWSER_PENDING })
    await mount()
    await d.change({ plus: { ...BROWSER_PENDING, codeRejected: true } })
    expect(text()).toContain("Mousse ID didn't accept that code. Show a new code on the Mousse ID page and paste it.")
    expect(button('Paste code')).toBeTruthy()
  })

  it('keeps the typed-code card for an older Plus that gives no browser page', async () => {
    daemon({ plus: PENDING })
    await mount()
    expect(host.querySelector('.engine-plus-code')?.textContent).toBe('WXYZ-1234')
    expect(button('Paste code')).toBeUndefined()
  })

  it('says which account it linked to once approved', async () => {
    const d = daemon({ plus: BROWSER_PENDING })
    await mount()
    await d.change({ plus: { ...LINKED, linkResult: 'approved', linkedAccount: 'ada@example.com' } })
    expect(text()).toContain('Linked to')
    expect(text()).not.toContain('ada@example.com')
    await d.change({ plus: { ...LINKED, linkResult: 'approved' } })
    expect(text()).not.toContain('Linked to')
  })

  it("shows the keyring line for a Plus key this computer couldn't save", async () => {
    const line = "Couldn't save the Mousse ID key in the system keyring. Try again."
    daemon({ plus: { configured: true, state: 'unlinked' } }, { fails: { 'netEngine.plus.signIn': new Error(line) } })
    await mount()
    await click(button('Sign in with Mousse ID'))
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(line)
  })
})

describe('a phone let in from the Mousse ID account (release E2E, F3)', () => {
  it('offers no Remove, and Remove from your account in the dashboard instead', async () => {
    const d = daemon({ plus: LINKED, devices: [{ ...phone, fromAccount: true }] })
    await mount()
    // Nor in its detail panel (Access here): no Remove row.
    expect(button('Remove…')).toBeUndefined()
    await click(canUseActions('Phone'))
    expect(menuItem('Remove…')).toBeUndefined()
    expect(menuItem('Remove on all my hosts…')).toBeUndefined()
    await click(menuItem('Remove from your account in the dashboard'))
    expect(d.openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work/devices')
    expect(d.called('netEngine.remove')).toEqual([])
  })

  it('opens Devices on the Plus website this computer uses', async () => {
    const d = daemon({ plus: { ...LINKED, dashboard: 'https://dash.plus.test' }, devices: [{ ...phone, fromAccount: true }] })
    await mount()
    await click(canUseActions('Phone'))
    await click(menuItem('Remove from your account in the dashboard'))
    expect(d.openLoginUrl).toHaveBeenLastCalledWith('https://dash.plus.test/devices')
  })

  it('a paired phone still offers Remove', async () => {
    daemon({ plus: LINKED })
    await mount()
    expect(button('Remove…')).toBeTruthy()
    await click(canUseActions('Phone'))
    expect(menuItem('Remove…')).toBeTruthy()
  })
})

describe('Sign in with networking off (release E2E, first run)', () => {
  it('shows Sign in, which turns networking on and then starts the sign-in', async () => {
    const d = daemon({ on: false, enabled: false, helper: { state: 'off' } as never, devices: [] })
    await mount()
    expect(text()).toContain('Signing in turns on networking for this computer.')
    await click(button('Sign in'))
    expect(d.called('netEngine.enable')).toHaveLength(1)
    expect(d.called('netEngine.plus.signIn')).toHaveLength(1)
  })

  it('keeps a failure after networking came on and the card changed, until dismissed', async () => {
    const d = daemon(
      { on: false, enabled: false, helper: { state: 'off' } as never, devices: [] },
      { fails: { 'netEngine.plus.signIn': new Error("The Plus request didn't go through.") } }
    )
    await mount()
    await click(button('Sign in'))
    expect(d.called('netEngine.enable')).toHaveLength(1)
    // Networking is on now: the off card is gone, the failure stays where Sign in is.
    expect(text()).not.toContain('Signing in turns on networking')
    expect(document.querySelector('.plus-signin-error')?.textContent).toContain("The Plus request didn't go through.")
    await click(button('Dismiss'))
    expect(document.querySelector('.plus-signin-error')).toBeNull()
  })

  it('offers no Sign in when Mousse ID is switched off in this build (MOUSSE_NET_ENGINE_PLUS=0)', async () => {
    daemon({ on: false, enabled: false, helper: { state: 'off' } as never, devices: [], plusOff: true })
    await mount()
    expect(text()).not.toContain('Signing in turns on networking')
  })

  it('shows nothing when this build has no networking', async () => {
    daemon({ on: false, enabled: false, helper: { state: 'not_in_build', text: 'Not in this build' }, devices: [] })
    await mount()
    expect(text()).not.toContain('Signing in turns on networking')
  })
})

describe('signed out after Plus had unlinked this computer already', () => {
  it('shows the signed-out card with Sign in and no error', async () => {
    daemon({ plus: { configured: true, state: 'unlinked', linkResult: 'unlinked' } })
    await mount()
    expect(text()).toContain('Sign in')
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })
})
