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

const toasts = vi.hoisted(() => [] as Array<{ title?: string; message?: string; tone?: string; durationMs?: number }>)
vi.mock('../../src/renderer/components/ui/Toast', async (original) => ({
  ...(await original<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: (input: { title?: string; message?: string }) => toasts.push(input)
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { AccountAllowHost } = await import('../../src/renderer/components/netEngine/AccountAllowHost')
const { EngineAccountPhonesGroup } = await import('../../src/renderer/components/netEngine/EngineAccountPhonesGroup')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useAccountAnswerNotices } = await import('../../src/renderer/components/netEngine/accountAnswerNotices')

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
  toasts.length = 0
  useAccountAnswerNotices.setState({ notices: [] })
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
})

describe('Phones on your account, with Allow', () => {
  const phone = { id: 'aa', name: 'Android phone', platform: 'android' }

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
})

describe('Also allow on (account trust §16)', () => {
  const STUDIO = { endpoint: 'c1'.repeat(16), name: 'Studio', device: '1a2b3c4d5e6f7a8b' }
  const LAPTOP = { endpoint: 'd2'.repeat(16), name: 'Windows PC', device: '9f8e7d6c5b4a3921' }
  const withComputers = () =>
    status({ approvals: [CARD] }, { state: 'active', phones: [], autoAllow: null, computers: [STUDIO, LAPTOP] })
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')]

  it('lists the other computers with their short device id, all ticked', async () => {
    current = withComputers()
    await mount(createElement(AccountAllowHost))
    expect(document.querySelector('fieldset legend')?.textContent).toBe('Also allow on')
    expect(text()).toContain('Studio1a2b 3c4d 5e6f 7a8b')
    expect(text()).toContain('Windows PC9f8e 7d6c 5b4a 3921')
    expect(boxes().map((box) => box.checked)).toEqual([true, true])
  })

  it('Allow names every ticked computer, and none unticked', async () => {
    current = withComputers()
    await mount(createElement(AccountAllowHost))
    await click(boxes()[0])
    await click(button('Allow'))
    expect(calls).toEqual([
      [
        'netEngine.account.answer',
        { request: CARD.request, choice: 'allow', access: accessPreset('work').fields, computers: [LAPTOP.endpoint] }
      ]
    ])
  })

  it('Allow with every computer unticked names none', async () => {
    current = withComputers()
    await mount(createElement(AccountAllowHost))
    for (const box of boxes()) await click(box)
    await click(button('Allow'))
    expect(calls).toEqual([['netEngine.account.answer', { request: CARD.request, choice: 'allow', access: accessPreset('work').fields }]])
  })

  it('is not on the card when the account names no other computer', async () => {
    current = status({ approvals: [CARD] }, { state: 'active', phones: [], autoAllow: null })
    await mount(createElement(AccountAllowHost))
    expect(text()).not.toContain('Also allow on')
    expect(boxes()).toHaveLength(0)
  })
})

describe('Accept phone approvals from your other computers (account trust §16)', () => {
  const NAME = 'Accept phone approvals from your other computers'
  const toggle = () => document.querySelector<HTMLElement>(`[role="switch"][aria-label="${NAME}"]`)

  it('shows on when the helper says so, and turning it off asks the daemon', async () => {
    current = status({}, { state: 'active', phones: [], autoAllow: null, acceptShared: true })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(toggle()?.getAttribute('aria-checked')).toBe('true')
    await click(toggle())
    expect(calls).toEqual([['netEngine.account.acceptShared', { on: false }]])
  })

  it('is absent when the helper does not say (an older helper)', async () => {
    current = status({}, { state: 'active', phones: [], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain('Phones on your account')
    expect(toggle()).toBeNull()
  })
})
