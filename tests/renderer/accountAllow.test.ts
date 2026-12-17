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
const levelOption = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[aria-label="Access for Android phone"] [role="radio"]')].find(
    (el) => el.textContent?.trim() === label
  )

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
    // Its level is the control on its row (release E2E, F4): View picked.
    const group = document.querySelector('[aria-label="Access for Android phone"]')
    expect(group?.querySelector('[aria-checked="true"], [aria-pressed="true"]')?.textContent).toBe('View')
    expect(button('Allow…')).toBeUndefined()
  })

  it("changing an allowed phone's level moves at once, says Saving… until it is applied, then shows the new level", async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, level: 'view' }], autoAllow: null })
    let answer!: () => void
    const request = (window as unknown as { mousse: { platformRequest: { request: ReturnType<typeof vi.fn> } } }).mousse
      .platformRequest.request
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'netEngine.status') calls.push([method, params])
      if (method === 'netEngine.account.setLevel') await new Promise<void>((resolve) => (answer = resolve))
      return current
    })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    await click(levelOption('Full'))
    // At once: Full is picked, and the change is shown as under way.
    expect(picked()).toBe('Full')
    expect(text()).toContain('Saving…')
    expect(calls).toEqual([['netEngine.account.setLevel', { id: 'aa', access: accessPreset('full').fields }]])
    // Applied: the daemon answers, and the row reads the new level.
    current = status({}, { state: 'active', phones: [{ ...phone, level: 'full' }], autoAllow: null })
    await act(async () => answer())
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(picked()).toBe('Full')
    expect(text()).not.toContain('Saving…')
  })

  it('a refused level change goes back to the level it had, with the daemon’s words', async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, level: 'view' }], autoAllow: null })
    fail['netEngine.account.setLevel'] = new Error('Phones let in without asking get the level that setting names. Turn it off to set one here.')
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    await click(levelOption('Work'))
    expect(picked()).toBe('View')
    expect(text()).not.toContain('Saving…')
    const alert = document.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alert).toContain('Android phone stays at View and chat.')
    expect(alert).toContain('Turn it off to set one here.')
  })

  it('a blocked phone shows neither a level nor Allow…, even with a level or a request still on its row', async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, blocked: true, level: 'work', waiting: 'account-aa-bb' }], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain('Android · Blocked')
    expect(document.querySelector('[aria-label="Access for Android phone"]')).toBeNull()
    expect(button('Allow…')).toBeUndefined()
  })

  it('a level the daemon applied but could not read back leaves no Saving… behind', async () => {
    // The change went through, but the status still says View (the account read after it failed).
    current = status({}, { state: 'active', phones: [{ ...phone, level: 'view' }], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    await click(levelOption('Full'))
    expect(text()).not.toContain('Saving…')
    // The control works again: it shows what the status says, not stuck.
    expect(picked()).toBe('View')
    expect(levelOption('Work')?.getAttribute('aria-disabled')).not.toBe('true')
  })

  it('a phone the helper says is blocked reads Blocked', async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, blocked: true }], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain('Android · Blocked')
    expect(document.querySelector('[aria-label="Access for Android phone"]')).toBeNull()
  })

  it('an allowed phone offers no Remove and no Block, but the dashboard, with why', async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, level: 'work' }], autoAllow: null })
    const openLoginUrl = vi.fn(async () => ({ ok: true }))
    ;(window as unknown as { mousse: { providers: unknown } }).mousse.providers = { openLoginUrl }
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(button('Remove…')).toBeUndefined()
    expect(button('Block')).toBeUndefined()
    expect(text()).toContain('To remove a phone, remove it from your Mousse ID account in the dashboard.')
    await click(button('Remove from your account in the dashboard'))
    // The dashboard's Devices page, where a phone is removed.
    expect(openLoginUrl).toHaveBeenCalledWith('https://dash.mousse.work/devices')
  })

  it('a phone let in without asking shows the setting\'s level, fixed, with why', async () => {
    current = status({}, { state: 'active', phones: [{ ...phone, level: 'view' }], autoAllow: 'view' })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(document.querySelector('[aria-label="Access for Android phone"]')).toBeNull()
    expect(text()).toContain('Android · Set by Let phones in without asking')
    expect(text()).toContain('View and chat')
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

describe('the card after a failed answer, and reopening', () => {
  const OTHER: NetEngineAccountApproval = { ...CARD, request: 'account-cc-dd', identity: 'cc', name: 'iOS', platform: 'ios' }
  const changed = new Set<(change: { profileId?: string }) => void>()
  const refresh = async (next: NetEngineStatus) => {
    current = next
    await act(async () => {
      for (const cb of changed) cb({})
    })
    await flush()
  }
  beforeEach(() => {
    changed.clear()
    ;(window as unknown as { mousse: { netEngine: unknown } }).mousse.netEngine = {
      onChanged: (cb: (change: { profileId?: string }) => void) => {
        changed.add(cb)
        return () => changed.delete(cb)
      }
    }
  })
  const alert = () => document.querySelector('[role="alert"]')?.textContent ?? ''

  it("shows an answer's error on its own card only, never on the next phone's", async () => {
    current = status({ approvals: [CARD, OTHER] })
    fail['netEngine.account.answer'] = new Error("That answer didn't go through. Try again.")
    await mount(createElement(AccountAllowHost))
    await click(button('Allow'))
    expect(alert()).toContain("didn't go through")
    // Closed: the next phone's card shows, without the first one's error.
    await click(document.querySelector<HTMLElement>('[aria-label="Close"]'))
    expect(text()).toContain('Let iOS use this computer?')
    expect(alert()).toBe('')
  })

  it('an error whose card is gone (stale, no_request, store_failed) stays as a notice', async () => {
    current = status({ approvals: [CARD] })
    fail['netEngine.account.answer'] = new Error("This phone isn't waiting anymore.")
    // The daemon drops the card with that answer: the next status has none.
    const request = (window as unknown as { mousse: { platformRequest: { request: ReturnType<typeof vi.fn> } } }).mousse
      .platformRequest.request
    request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'netEngine.status') calls.push([method, params])
      if (fail[method]) {
        current = status({ approvals: [] })
        throw fail[method]
      }
      return current
    })
    await mount(createElement(AccountAllowHost))
    await click(button('Allow'))
    expect(text()).not.toContain('use this computer?')
    expect(toasts).toMatchObject([{ tone: 'error', message: "This phone isn't waiting anymore.", durationMs: Infinity }])
    // Kept in Phones on your account until dismissed, whatever happens to the toast (newer ones push it out).
    toasts.length = 0
    current = status({}, { state: 'active', phones: [], autoAllow: null })
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain("This phone isn't waiting anymore.")
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    expect(text()).toContain("This phone isn't waiting anymore.")
    await click(button('Dismiss'))
    expect(text()).not.toContain("This phone isn't waiting anymore.")
  })

  it('a closed card stays closed on refresh, and Allow… (opened) shows it again', async () => {
    current = status({ approvals: [CARD] })
    await mount(createElement(AccountAllowHost))
    await click(document.querySelector<HTMLElement>('[aria-label="Close"]'))
    await refresh(status({ approvals: [{ ...CARD }] }))
    expect(text()).not.toContain('use this computer?')
    await refresh(status({ approvals: [{ ...CARD, opened: Date.now() }] }))
    expect(text()).toContain('Let Mousse app (Android) use this computer?')
  })
})

describe('the auto-allow level', () => {
  it('offers only the presets (no Customize), and a failed Turn on shows in its dialog', async () => {
    current = status({}, { state: 'active', phones: [], autoAllow: null })
    fail['netEngine.account.autoAllow'] = new Error("That didn't go through.")
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    await click(document.querySelector<HTMLElement>('[role="switch"]'))
    const dialog = () => document.querySelector('[role="dialog"]')
    expect(dialog()?.textContent).not.toContain('Customize')
    expect(dialog()?.textContent).toContain('Every phone gets this level.')
    await click(button('Turn on'))
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("That didn't go through.")
  })
})

describe('Unblock on a blocked phone (mousse-net 8b5b93a)', () => {
  const phone = { id: 'aa', name: 'Android phone', platform: 'android' }
  const blocked = () => status({}, { state: 'active', phones: [{ ...phone, blocked: true }], autoAllow: null })
  const waiting = () =>
    status({ approvals: [CARD] }, { state: 'active', phones: [{ ...phone, waiting: CARD.request }], autoAllow: null })

  it('shows Unblock; Unblock says Unblocking… while it runs, then the row waits and the Allow card comes on its own', async () => {
    current = blocked()
    let answer!: () => void
    const changed = new Set<(change: { profileId?: string }) => void>()
    const mousse = window as unknown as { mousse: { platformRequest: { request: ReturnType<typeof vi.fn> }; netEngine: unknown } }
    mousse.mousse.netEngine = {
      onChanged: (cb: (change: { profileId?: string }) => void) => (changed.add(cb), () => changed.delete(cb))
    }
    mousse.mousse.platformRequest.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== 'netEngine.status') calls.push([method, params])
      if (method === 'netEngine.account.unblock') {
        await new Promise<void>((resolve) => (answer = resolve))
        current = waiting()
      }
      return current
    })
    function Page({ value }: { value: NetEngineStatus }) {
      return createElement('div', null, createElement(EngineAccountPhonesGroup, { status: value }), createElement(AccountAllowHost))
    }
    await mount(createElement(Page, { value: current }))
    expect(text()).toContain('Android · Blocked')
    expect(document.querySelector('[aria-label="Access for Android phone"]')).toBeNull()
    expect(button('Allow…')).toBeUndefined()
    await click(button('Unblock'))
    expect(button('Unblocking…')?.disabled).toBe(true)
    // A second click while it runs sends nothing more.
    await click(button('Unblocking…'))
    expect(calls.filter(([method]) => method === 'netEngine.account.unblock')).toEqual([['netEngine.account.unblock', { id: 'aa' }]])
    await act(async () => answer())
    await flush()
    await act(async () => {
      for (const cb of changed) cb({})
    })
    await mount(createElement(Page, { value: current }))
    expect(text()).toContain('Android · Waiting for Allow')
    expect(text()).not.toContain('Blocked')
    expect(text()).toContain('Let Mousse app (Android) use this computer?')
  })

  it('a failed Unblock says why on the page, and the button works again', async () => {
    current = blocked()
    fail['netEngine.account.unblock'] = new Error("That phone couldn't be unblocked. Try again.")
    await mount(createElement(EngineAccountPhonesGroup, { status: current }))
    await click(button('Unblock'))
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("That phone couldn't be unblocked. Try again.")
    expect(button('Unblock')?.disabled).toBe(false)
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
