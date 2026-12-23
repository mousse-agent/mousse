// @vitest-environment jsdom
/**
 * Settings → Devices, "Phones on your account" (account trust, design §8.3): the phones signed in to this computer's
 * Mousse ID account, under the Plus card, and one non-blocking notice when a phone joins. The daemon is stubbed at
 * `platformRequest`, answering a fake `netEngine.status`.
 */
import { act } from 'react'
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
    plus: { configured: true, state: 'connected', plan: 'active' },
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
const change = async (value: NetEngineStatus) => {
  current = value
  await act(async () => {
    for (const cb of changed) cb({})
  })
  await flush()
}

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
