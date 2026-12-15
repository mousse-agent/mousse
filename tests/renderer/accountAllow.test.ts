// @vitest-environment jsdom
/**
 * Allow for phones on the Mousse ID account, in the window (account trust §15): the existing approval card, app-wide,
 * for an approval of kind `account` ("Let <name> (<platform>) use this computer?", its short device id, the level
 * picker starting at Work on threads, Allow, Not now, Block); in Settings → Devices, a waiting phone's row with
 * Allow…, an allowed phone's level, and "Let phones on my Mousse ID account in without asking". The daemon is stubbed
 * at `platformRequest`, answering a fake `netEngine.status`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NetEngineAccount, NetEngineAccountApproval, NetEngineStatus } from '../../src/shared/netEngine/local'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { AccountAllowHost } = await import('../../src/renderer/components/netEngine/AccountAllowHost')
const { EngineAccountPhonesGroup } = await import('../../src/renderer/components/netEngine/EngineAccountPhonesGroup')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const CARD: NetEngineAccountApproval = {
  kind: 'account',
  request: 'account-aa-bb',
  identity: 'aa',
  device: 'a1b2c3d4e5f6',
  name: 'Mousse app',
  platform: 'android',
  endpoint: 'bb',
  since: 1_800_000_000
}

function status(extra: Partial<NetEngineStatus> = {}, account?: NetEngineAccount): NetEngineStatus {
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
let fail: Record<string, Error> = {}
const calls: Array<[string, Record<string, unknown>]> = []
let root: Root
let host: HTMLElement

beforeEach(() => {
  calls.length = 0
  fail = {}
  useAppStore.setState({ profileId: 'prf_a', profileReady: true })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: {
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method !== 'netEngine.status') calls.push([method, params])
        if (fail[method]) throw fail[method]
        return current
      })
    },
    netEngine: { onChanged: () => () => undefined }
  }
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
const mount = async (element: ReturnType<typeof createElement>) => {
  await act(async () => root.render(element))
  await flush()
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === name)
const click = async (target: HTMLElement | undefined | null) => {
  expect(target).toBeTruthy()
  await act(async () => target!.click())
  await flush()
}
const text = () => (document.body.textContent ?? '').replace(/\s+/g, ' ')
const picked = () => document.querySelector('[role="radio"][aria-checked="true"]')?.textContent ?? ''

describe('the card for a phone on the account', () => {
  it('asks with its name, platform and short device id, starting at Work on threads', async () => {
    current = status({ approvals: [CARD] })
    await mount(createElement(AccountAllowHost))
    expect(text()).toContain('Let Mousse app (Android) use this computer?')
    expect(text()).toContain('a1b2')
    expect(picked()).toContain('Work on threads')
  })

  it('Allow sends the level picked', async () => {
    current = status({ approvals: [CARD] })
    await mount(createElement(AccountAllowHost))
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((el) => el.textContent?.includes('Full control')))
    await click(button('Allow'))
    expect(calls).toEqual([
      ['netEngine.account.answer', { request: CARD.request, choice: 'allow', access: accessPreset('full').fields }]
    ])
  })

  it.each([
    ['Not now', 'not_now'],
    ['Block', 'block']
  ])('%s sends %s and no level', async (label, choice) => {
    current = status({ approvals: [CARD] })
    await mount(createElement(AccountAllowHost))
    await click(button(label))
    expect(calls).toEqual([['netEngine.account.answer', { request: CARD.request, choice }]])
  })

  it('shows the daemon’s plain words when an answer fails', async () => {
    current = status({ approvals: [CARD] })
    fail['netEngine.account.answer'] = new Error("This phone isn't waiting anymore.")
    await mount(createElement(AccountAllowHost))
    await click(button('Allow'))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("This phone isn't waiting anymore.")
  })

  it('does not show for an invitation approval', async () => {
    current = status({ approvals: [{ request: 'r1', invitation: 'i1', name: 'Laptop', device: 'x' }] })
    await mount(createElement(AccountAllowHost))
    expect(text()).not.toContain('use this computer?')
  })
})

describe('Phones on your account, with Allow', () => {
  const phone = { id: 'aa', name: 'Android phone', platform: 'android' }

  it('a waiting phone says so, and Allow… opens its card again', async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, waiting: CARD.request }], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain('Android · Waiting for Allow')
    await click(button('Allow…'))
    expect(calls).toEqual([['netEngine.account.reopen', { request: CARD.request }]])
  })

  it('an allowed phone shows its level, with no Allow…', async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, level: 'view' }], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain('Android · View and chat')
    expect(button('Allow…')).toBeUndefined()
  })

  it('the setting is off by default; turning it on asks for the level, then sends it', async () => {
    current = status({}, { state: 'active', phones: [], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    const toggle = document.querySelector<HTMLElement>('[role="switch"]')
    expect(toggle?.getAttribute('aria-checked')).toBe('false')
    await click(toggle)
    expect(calls).toEqual([])
    expect(picked()).toContain('Work on threads')
    await click(button('Turn on'))
    expect(calls).toEqual([['netEngine.account.autoAllow', { access: accessPreset('work').fields }]])
  })

  it('turning it off sends null', async () => {
    current = status({}, { state: 'active', phones: [], autoAllow: 'work' })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain('They get Work on threads.')
    await click(document.querySelector<HTMLElement>('[role="switch"]'))
    expect(calls).toEqual([['netEngine.account.autoAllow', { access: null }]])
  })

  it('is hidden when the helper does not say (account access off)', async () => {
    current = status({}, { state: 'active', phones: [] })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(document.querySelector('[role="switch"]')).toBeNull()
  })
})
