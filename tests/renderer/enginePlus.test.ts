// @vitest-environment jsdom
/**
 * Settings → Devices with Mousse Plus (Phase 4, M16 and M17): sign-in with email or Google on the Plus website,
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

const { EngineDevicesSection, mousseIdPlacement } = await import(
  '../../src/renderer/components/netEngine/EngineDevicesSection'
)
const { removalText } = await import('../../src/renderer/components/netEngine/plusRows')
const { accountLine, phoneName } = await import('../../src/renderer/components/netEngine/AccountPhonesGroup')

const phone: NetEngineDevice = { node: 'n1', name: 'Phone', shortId: 'a1b2c3d4', state: 'connected', online: true }
const LINKED: NetEnginePlus = {
  configured: true,
  linked: true,
  plan: 'active',
  bulk: { allowance: 50 * 1024 ** 3, available: 20 * 1024 ** 3 },
  interactive: { allowance: 1024 ** 3, available: 512 * 1024 ** 2 }
}

function daemon(initial: Partial<NetEngineStatus> = {}) {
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
    switch (method) {
      case 'netEngine.plus.signIn':
        return { userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0 }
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
const PENDING = { configured: true, linked: false, link: { userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0 } }

describe('Mousse Plus in Settings → Devices', () => {
  it('shows nothing for Plus in a build without a Plus address', async () => {
    daemon({ plus: { configured: false, linked: false } })
    await mount()
    expect(button('Continue with email')).toBeUndefined()
    expect(text()).not.toContain('Mousse Plus')
  })

  it('leads with Continue with email and Continue with Google, and keeps a self-hosted relay a quiet link', async () => {
    daemon({ plus: { configured: true, linked: false } })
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
    const d = daemon({ plus: { configured: true, linked: false } })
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
    const d = daemon({ plus: { configured: true, linked: false } })
    await mount()
    await typeEmail('ada')
    await click(button('Continue with email'))
    expect(d.called('netEngine.plus.signIn')).toHaveLength(0)
    expect(d.openLoginUrl).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Enter your email address.')
  })

  it('signs in with Google: the fragment names the provider', async () => {
    const d = daemon({ plus: { configured: true, linked: false } })
    await mount()
    await click(button('Continue with Google'))
    const page = opened(d)
    expect(page.search).toBe('')
    expect(Object.fromEntries(new URLSearchParams(page.hash.slice(1)))).toEqual({ code: 'WXYZ-1234', provider: 'google' })
  })

  it('shows Finish in your browser with the code while the helper waits, opens the same page again, and can cancel', async () => {
    const d = daemon({ plus: { configured: true, linked: false } })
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
    const d = daemon({ plus: { configured: true, linked: false } })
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
    daemon({ plus: { configured: true, linked: false, linkResult } })
    await mount()
    expect(text()).toContain(line)
    expect(button('Continue with email')).toBeTruthy()
  })

  it('shows the account once the helper says the sign-in was approved', async () => {
    const d = daemon({ plus: PENDING })
    await mount()
    await d.change({ plus: { ...LINKED, linkResult: 'approved' } })
    expect(text()).not.toContain('Finish in your browser')
    expect(text()).toContain('Mousse Plus')
    expect(text()).toContain('Connected')
    expect(button('Sign out of Mousse Plus')).toBeTruthy()
  })

  it('shows what is used of typing and copies separately, the reset date, and turns amber from 80%', async () => {
    daemon({
      plus: {
        ...LINKED,
        plan: 'none',
        usageResetsAt: Date.UTC(2027, 0, 1, 12) / 1000,
        interactive: { allowance: 1024 ** 3, used: 512 * 1024 ** 2, available: 512 * 1024 ** 2 },
        bulk: { allowance: 10 * 1024 ** 3, used: 8 * 1024 ** 3, available: 2 * 1024 ** 3 }
      }
    })
    await mount()
    const reset = `Allowance resets ${new Date(Date.UTC(2027, 0, 1, 12)).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`
    expect(text()).toContain(`Free · ${reset} · Connected`)
    const typing = host.querySelector('[data-plus-usage="typing"]')!
    const copies = host.querySelector('[data-plus-usage="copies"]')!
    expect(typing.textContent).toBe('512.0 MB of 1.00 GB used')
    expect(typing.classList.contains('settings-status-warn')).toBe(false)
    expect(copies.textContent).toBe('8.00 GB of 10.00 GB used')
    expect(copies.classList.contains('settings-status-warn')).toBe(true)
  })

  it('shows the plan, and the Plus relay per class with its remaining time', async () => {
    daemon({
      plus: {
        ...LINKED,
        relay: {
          interactive: { state: 'funded', bytesLeft: 1000, lastsSecs: 7200 },
          bulk: { state: 'funded', bytesLeft: 1000, lastsSecs: 300 }
        }
      }
    })
    await mount()
    expect(text()).toContain('Plus · Connected')
    // With no use sent, only what is left shows, and never a warning.
    const typing = host.querySelector('[data-plus-usage="typing"]')!
    expect(typing.textContent).toBe('512.0 MB of 1.00 GB left')
    expect(typing.classList.contains('settings-status-warn')).toBe(false)
    expect(host.querySelector('[data-plus-relay]')?.textContent).toBe('Typing: about 2h left · Copies: about 5m left')
    expect(statusLines()).toEqual([])
  })

  it('pauses copies over the Plus relay with a line, never a prompt, while typing goes on', async () => {
    const d = daemon({
      plus: {
        ...LINKED,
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
        relay: {
          interactive: { state: 'funded', bytesLeft: 1000, lastsSecs: 7200 },
          bulk: { state: 'paused', bytesLeft: 0, refillError: 'allowance_used' }
        }
      }
    })
    expect(host.querySelector('[data-plus-relay]')?.textContent).toBe('Typing: about 2h left · Copies: paused')
    expect(statusLines()).toEqual([
      'Copy allowance used up for this period.',
      'Copies over the Plus relay are paused.'
    ])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    // Resumed on its own: the line goes.
    await d.change({
      plus: { ...LINKED, relay: { bulk: { state: 'funded', bytesLeft: 9000, lastsSecs: 60 } } }
    })
    expect(statusLines()).toEqual([])
  })

  it('says the typing allowance is used up, with no top-up, and the outage line while Plus is down', async () => {
    daemon({
      plus: {
        ...LINKED,
        unreachableSince: 1_700_000_000,
        relay: { interactive: { state: 'unfunded', bytesLeft: 0, refillError: 'balance_empty' } }
      }
    })
    await mount()
    expect(statusLines()).toEqual([
      'Typing allowance used up for this period.',
      "Plus can't be reached. Showing what was last known."
    ])
    expect(text()).not.toMatch(/top up|paid/i)
    // What was last known still shows.
    expect(text()).toContain('Plus · Connected')
  })

  it('refreshes, and signs out of Mousse Plus through the helper', async () => {
    const d = daemon({ plus: LINKED })
    await mount()
    await click(button('Refresh'))
    await click(button('Sign out of Mousse Plus'))
    expect(d.called('netEngine.plus.refresh')).toHaveLength(1)
    expect(d.called('netEngine.plus.signOut')).toHaveLength(1)
  })
})

describe('Mousse ID (legacy) next to Mousse Plus', () => {
  it('leaves the top to Mousse Plus, and shows Mousse ID below the devices only while signed in to it', () => {
    expect(mousseIdPlacement({ available: true, plusFirst: true, signedIn: false })).toBe('hidden')
    expect(mousseIdPlacement({ available: true, plusFirst: true, signedIn: true })).toBe('below')
  })

  it('keeps the top without Plus, and is never shown in a build without Mousse ID', () => {
    expect(mousseIdPlacement({ available: true, plusFirst: false, signedIn: false })).toBe('top')
    expect(mousseIdPlacement({ available: false, plusFirst: true, signedIn: true })).toBe('hidden')
    expect(mousseIdPlacement({ available: false, plusFirst: false, signedIn: false })).toBe('hidden')
  })
})

describe('Phones on your Plus account', () => {
  const PIXEL = 'aa'.repeat(32)
  const IPAD = 'bb'.repeat(32)
  const ACCOUNT = {
    state: 'active' as const,
    notAfter: 1_900_000_000,
    phones: [
      { identity: PIXEL, platform: 'android', name: 'Pixel 9', connected: true, paired: false },
      { identity: IPAD, platform: 'ios', connected: false, paired: true, joinedAt: 1_800_000_000_000 }
    ]
  }
  const group = () => host.querySelector('[data-settings-anchor="devices-account-phones"]')

  it('lists each phone with its name, platform and whether it is connected, after Mousse Plus', async () => {
    daemon({ plus: LINKED, account: ACCOUNT })
    await mount()
    const anchors = [...host.querySelectorAll('[data-settings-anchor]')].map((item) => item.getAttribute('data-settings-anchor'))
    expect(anchors.indexOf('devices-account-phones')).toBe(anchors.indexOf('account-mousse-plus') + 1)
    const card = group()!
    expect(card.textContent).toContain('Phones on your Plus account')
    expect(card.querySelector('[data-account-status]')?.textContent).toBe('Full access from your Plus account')
    expect(card.querySelector(`[data-account-phone="${PIXEL}"]`)?.textContent).toBe('Connected')
    expect(card.textContent).toContain('Pixel 9')
    expect(card.querySelector(`[data-account-phone="${IPAD}"]`)?.textContent).toBe('Not connected · Also paired · New')
    expect(card.textContent).toContain('iPhone')
  })

  it('offers no Remove for a phone the account lets in, only its dashboard', async () => {
    const d = daemon({ plus: LINKED, account: ACCOUNT })
    await mount()
    const labels = [...group()!.querySelectorAll('button')].map((item) => item.getAttribute('aria-label') ?? item.textContent)
    expect(labels).toEqual(['Manage Pixel 9 in dashboard', 'Manage iPhone in dashboard'])
    expect(labels.some((label) => /remove|block/i.test(label ?? ''))).toBe(false)
    await click(group()!.querySelector('button'))
    expect(d.openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work')
  })

  it('says when there are no phones yet', async () => {
    daemon({ plus: LINKED, account: { state: 'active', phones: [] } })
    await mount()
    expect(group()?.textContent).toContain('No phones yet.')
  })

  it('says only what is wrong, with no empty-list line, when Plus must be linked again', async () => {
    daemon({ plus: LINKED, account: { state: 'error', why: 'account state lost: link Plus again', phones: [] } })
    await mount()
    expect(group()?.querySelector('[data-account-status]')?.textContent).toBe('Sign in to Mousse Plus again to let your phones in.')
    expect(group()?.textContent).not.toContain('No phones yet.')
  })

  it.each([
    ['off', { state: 'off' as const, phones: [] }],
    ['signed out', { state: 'signed_out' as const, phones: [] }],
    ['not offered by the helper', undefined]
  ])('shows nothing while account access is %s', async (_name, account) => {
    daemon({ plus: LINKED, ...(account ? { account } : {}) })
    await mount()
    expect(group()).toBeNull()
  })

  it('words each state of account access, with its tone', () => {
    const now = 1_800_000_000_000
    expect(accountLine({ state: 'active', phones: [] }, now)).toEqual({ line: 'Full access from your Plus account', tone: 'ok' })
    const offline = accountLine({ state: 'error', why: 'unreachable', notAfter: now / 1000 + 3600, phones: [] }, now)
    expect(offline.tone).toBe('warn')
    expect(offline.line).toMatch(/^Can't reach Mousse Plus\. Phones keep access until .+\.$/)
    expect(accountLine({ state: 'error', notAfter: now / 1000 - 1, phones: [] }, now)).toEqual({
      line: "Can't reach Mousse Plus. Phones on your account can't connect.",
      tone: 'danger'
    })
    expect(accountLine({ state: 'error', why: 'account state lost: link Plus again', phones: [] }, now)).toEqual({
      line: 'Sign in to Mousse Plus again to let your phones in.',
      tone: 'danger'
    })
    expect(accountLine({ state: 'key_changed', phones: [] }, now).tone).toBe('danger')
    expect(accountLine({ state: 'unsupported', phones: [] }, now).tone).toBe('muted')
  })

  it('names a phone by its grant name, else by its platform', () => {
    const phone = { identity: PIXEL, connected: false, paired: false }
    expect(phoneName({ ...phone, platform: 'android', name: 'Pixel 9' })).toBe('Pixel 9')
    expect(phoneName({ ...phone, platform: 'android', name: 'android' })).toBe('Android phone')
    expect(phoneName({ ...phone, platform: 'ios' })).toBe('iPhone')
    expect(phoneName({ ...phone, platform: '' })).toBe('Phone')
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
