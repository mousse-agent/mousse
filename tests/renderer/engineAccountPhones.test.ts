// @vitest-environment jsdom
/**
 * Settings → Devices, "Phones on your account" (account trust, design §8.3): the phones signed in to this computer's
 * Mousse ID account, under the Plus card, and one non-blocking notice when a phone joins. The daemon is stubbed at
 * `platformRequest`, answering a fake `netEngine.status`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetEngineAccount, NetEngineStatus } from '../../src/shared/netEngine/local'

const toasts = vi.hoisted(() => [] as Array<{ title?: string; message?: string; action?: { label: string } }>)
vi.mock('../../src/renderer/components/ui/Toast', async (original) => ({
  ...(await original<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: (input: { title?: string; message?: string; action?: { label: string } }) => {
    toasts.push(input)
    return toasts.length
  }
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { forgetAccountPhoneNotices, tellAccountPhones, useAccountPhoneNotices, ACCOUNT_PHONE_READ_MS } = await import(
  '../../src/renderer/lib/accountPhoneNotices'
)

const ANDROID = { id: 'aa01', name: 'Android phone', platform: 'android', lastSeenAt: Date.now() - 5 * 60_000 }
const IPHONE = { id: 'bb02', name: 'iPhone', platform: 'ios' }

function status(account: NetEngineAccount | undefined, extra: Partial<NetEngineStatus> = {}): NetEngineStatus {
  return {
    enabled: true,
    on: true,
    helper: { state: 'running' },
    identity: 'me',
    devices: [],
    approvals: [],
    plus: { configured: true, linked: true, plan: 'active' },
    ...(account ? { account } : {}),
    ...extra
  }
}

let current: NetEngineStatus
/** Phones whose notice the daemon already granted to a window (`netEngine.accountPhoneNotice.claim`). */
let claimed: Set<string>
/** When set, answers `netEngine.accountPhoneNotice.claim` instead (a held or failing claim). */
let claim: (() => Promise<unknown>) | undefined
const changed = new Set<(change: { profileId?: string }) => void>()
let root: Root
let host: HTMLElement

beforeEach(() => {
  toasts.length = 0
  forgetAccountPhoneNotices()
  claimed = new Set()
  claim = undefined
  useAppStore.setState({ profileId: 'prf_a', profileReady: true })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: {
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === 'bridge.nodes') return { nodes: [] }
        if (method === 'net.status') return { enabled: false }
        if (method === 'netEngine.accountPhoneNotice.claim') {
          if (claim) return claim()
          const id = params.id as string
          const show = !claimed.has(id)
          claimed.add(id)
          return { show }
        }
        return current
      })
    },
    providers: {},
    netEngine: {
      onChanged: (cb: (change: { profileId?: string }) => void) => {
        changed.add(cb)
        return () => changed.delete(cb)
      }
    }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  changed.clear()
})

const flush = async () => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}
const mount = async (value: NetEngineStatus) => {
  current = value
  await act(async () => root.render(createElement(EngineDevicesSection)))
  await flush()
}
const change = async (value: NetEngineStatus) => {
  current = value
  await act(async () => {
    for (const cb of changed) cb({})
  })
  await flush()
}
const group = () =>
  [...host.querySelectorAll('section, [class*="settings-group"]')].find((el) =>
    el.textContent?.includes('Phones on your account')
  )
const text = () => (group()?.textContent ?? '').replace(/\s+/g, ' ')

describe('Phones on your account', () => {
  it.each([
    ['networking is off', status({ state: 'active', phones: [ANDROID] }, { on: false })],
    ['Plus is not linked', status({ state: 'active', phones: [ANDROID] }, { plus: { configured: true, linked: false } })],
    ['the helper has no account access', status(undefined)],
    ['account access is off', status({ state: 'off', phones: [] })],
    ['the account is signed out', status({ state: 'signed_out', phones: [] })],
    ['the helper does not support it', status({ state: 'unsupported', phones: [] })]
  ])('is hidden when %s', async (_why, value) => {
    await mount(value)
    expect(host.textContent).not.toContain('Phones on your account')
  })

  it('says where phones come from when there are none', async () => {
    await mount(status({ state: 'active', phones: [] }))
    expect(text()).toContain('Phones signed in to the same Mousse ID account show up here.')
  })

  it('lists one phone with its platform and when it was last seen', async () => {
    await mount(status({ state: 'active', phones: [ANDROID] }))
    expect(text()).toContain('Android phone')
    expect(text()).toContain('Android · Seen 5m ago')
    expect(text()).not.toContain('show up here')
  })

  it('lists two phones', async () => {
    await mount(status({ state: 'active', phones: [ANDROID, IPHONE] }))
    expect(text()).toContain('Android phone')
    expect(text()).toContain('iPhone')
    expect(text()).toContain('iOS')
  })

  it('tells once, without asking, about a phone that joined, and marks it New', async () => {
    await mount(status({ state: 'active', phones: [ANDROID] }))
    expect(toasts).toHaveLength(0)
    expect(text()).not.toContain('New')

    const joined = { ...IPHONE, joinedAt: Date.now(), waiting: 'account-bb02-e2' }
    await change(status({ state: 'active', phones: [ANDROID, joined] }))
    expect(toasts.map((t) => `${t.title}: ${t.message}`)).toEqual(['iPhone: Waiting for your Allow'])
    expect(toasts[0]?.action?.label).toBe('Show')
    expect(text()).toContain('iPhoneNew')

    // Another read of the same state tells nothing again.
    await change(status({ state: 'active', phones: [ANDROID, { ...joined }] }))
    expect(toasts).toHaveLength(1)
  })
})

describe('the new-phone notice, app-wide', () => {
  function Shell() {
    useAccountPhoneNotices()
    return null
  }
  const joined = { ...IPHONE, joinedAt: Date.now(), waiting: 'account-bb02-e2' }

  it('shows wherever the window is, once networking says it changed', async () => {
    vi.useFakeTimers()
    try {
      current = status({ state: 'active', phones: [ANDROID] })
      await act(async () => root.render(createElement(Shell)))
      current = status({ state: 'active', phones: [ANDROID, joined] })
      await act(async () => {
        for (const cb of changed) cb({})
        await vi.advanceTimersByTimeAsync(ACCOUNT_PHONE_READ_MS + 10)
      })
      expect(toasts.map((t) => `${t.title}: ${t.message}`)).toEqual(['iPhone: Waiting for your Allow'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows in one window only: a second window the daemon refuses shows nothing', async () => {
    claimed.add(joined.id)
    vi.useFakeTimers()
    try {
      current = status({ state: 'active', phones: [ANDROID, joined] })
      await act(async () => root.render(createElement(Shell)))
      await act(async () => {
        for (const cb of changed) cb({})
        await vi.advanceTimersByTimeAsync(ACCOUNT_PHONE_READ_MS + 10)
      })
      expect(toasts).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the new-phone notice, edge cases', () => {
  const joined = { ...IPHONE, joinedAt: Date.now(), waiting: 'account-bb02-e2' }
  const withJoined = () => status({ state: 'active', phones: [ANDROID, joined] })

  it('shows nothing when the window switched profile while the claim was pending', async () => {
    let answer!: (value: unknown) => void
    claim = () => new Promise((resolve) => (answer = resolve))
    tellAccountPhones(withJoined())
    useAppStore.setState({ profileId: 'prf_b' })
    answer({ show: true })
    await flush()
    expect(toasts).toHaveLength(0)
  })

  it('asks again after a claim that failed, and only once after one that went through', async () => {
    claim = () => Promise.reject(new Error('Not connected'))
    tellAccountPhones(withJoined())
    await flush()
    expect(toasts).toHaveLength(0)
    claim = undefined
    tellAccountPhones(withJoined())
    await flush()
    expect(toasts).toHaveLength(1)
    tellAccountPhones(withJoined())
    await flush()
    expect(toasts).toHaveLength(1)
  })

  it('reads once when the window\'s profile becomes active, with no change event', async () => {
    function Shell() {
      useAccountPhoneNotices()
      return null
    }
    useAppStore.setState({ profileId: 'prf_b', profileReady: false })
    current = withJoined()
    await act(async () => root.render(createElement(Shell)))
    await flush()
    expect(toasts).toHaveLength(0)
    await act(async () => useAppStore.setState({ profileReady: true }))
    await flush()
    expect(toasts.map((t) => t.title)).toEqual(['iPhone'])
  })
})

describe('the notice says whether the phone waits for Allow', () => {
  it('an auto-allowed phone (with a level) is only new; one without waits for your Allow', async () => {
    const at = Date.now()
    tellAccountPhones(
      status({
        state: 'active',
        phones: [
          { ...IPHONE, joinedAt: at, level: 'work' },
          { ...ANDROID, joinedAt: at, waiting: 'account-aa01-e1' },
          // Neither waiting nor with a level yet (its grant not read): never said to wait.
          { id: 'cc03', name: 'Phone', platform: '', joinedAt: at }
        ]
      })
    )
    await flush()
    expect(toasts.map((t) => `${t.title}: ${t.message}`).sort()).toEqual([
      'Android phone: Waiting for your Allow',
      'Phone: New on your Mousse ID account',
      'iPhone: New on your Mousse ID account'
    ])
  })
})

describe('notices about phones from the account’s other computers (account trust §16)', () => {
  const allowed = { id: 'allowed-account-aa01-e1', kind: 'allowed_by' as const, name: 'Android phone', at: Date.now() }

  it.each([
    ['names the computer that allowed it', { ...allowed, by: 'Studio' }, 'Android phone: Allowed by Studio'],
    ['says another computer when it set no name', allowed, 'Android phone: Allowed by another of your computers'],
    [
      'says the other computers still ask when the approval did not reach them',
      { ...allowed, id: 'shared-account-aa01-e1', kind: 'shared_failed' as const },
      'Android phone: Allowed here. Your other computers will still ask.'
    ]
  ])('%s, once, in the window that claims it', async (_case, notice, shown) => {
    const value = status({ state: 'active', phones: [ANDROID], notices: [notice] })
    tellAccountPhones(value)
    await flush()
    tellAccountPhones(value)
    await flush()
    expect(toasts.map((t) => `${t.title}: ${t.message}`)).toEqual([shown])
    expect(toasts[0]?.action?.label).toBe('Show')
  })

  it('shows nothing when another window claimed it first', async () => {
    claimed.add(allowed.id)
    tellAccountPhones(status({ state: 'active', phones: [ANDROID], notices: [allowed] }))
    await flush()
    expect(toasts).toHaveLength(0)
  })
})
