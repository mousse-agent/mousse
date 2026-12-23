// @vitest-environment jsdom
/**
 * The Mousse ID of Settings → Devices: the page a sign-in opens, the code pasted back, signing out, signing in while
 * networking is off, how much of the Mousse relay is used, and changing the account's picture and username. The daemon
 * is stubbed at `platformRequest`.
 */
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NetEnginePlus } from '../../src/shared/netEngine/local'
import { button, click, daemon, flush, mount, part, render, text, type, unmount } from './devicesHarness'

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { closestUse, planLine, plusDevices, plusUse, percentUsed } = await import('../../src/renderer/components/netEngine/plusRows')

const page = () => createElement(EngineDevicesSection)
const card = () => part('Mousse ID')!
const win = () => document.querySelector('[role="dialog"][aria-label="Mousse ID"]')!
const openTab = async (name: string) => {
  await click(button('Manage Mousse ID'))
  await click([...win().querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => text(tab) === name))
}
const alert = () => document.querySelector('[role="alert"]')?.textContent
const fails = (message: string) => () => {
  throw new Error(message)
}

const SIGNED_OUT: NetEnginePlus = { configured: true, state: 'unlinked' }
const SIGNED_IN: NetEnginePlus = { configured: true, state: 'connected', plan: 'active', planId: 'plus' }
const PAGE = 'https://dash.mousse.work/link/r/abc#v=verifier'
const PENDING: NetEnginePlus = {
  configured: true,
  state: 'linking',
  link: { userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl: PAGE }
}

afterEach(unmount)

it('lists every computer of the account once, also two with the same name', () => {
  const linked = { node: 'a', shortId: 'AA11', name: 'Windows PC', automaticComputer: true, online: true }
  const status = {
    devices: [linked],
    account: { state: 'active', phones: [], computers: [{ endpoint: 'e1', name: 'Windows PC', device: 'aa11' }, { endpoint: 'e2', name: 'Windows PC', device: 'bb22' }] }
  }
  expect(plusDevices(status as never).map((device) => [device.id, device.online])).toEqual([
    ['a', true],
    ['e2', undefined]
  ])
})

describe('signing in', () => {
  // The page's address holds the sign-in's secret: it opens exactly as Plus gave it, and nothing but a web page opens.
  it.each([
    ['the page Plus gave, unchanged', PAGE, [PAGE]],
    ['nothing that is not a secure page', 'javascript:alert(1)', []],
    ['nothing over plain http', 'http://plus.test/link', []]
  ])('opens %s', async (_name, browserUrl, opened) => {
    const d = daemon(
      { plus: SIGNED_OUT },
      { 'netEngine.plus.signIn': () => ({ userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 0, browserUrl }) }
    )
    await mount(page())
    await click(button('Sign in', card()))
    expect(d.opened).toEqual(opened)
  })

  it('sends a pasted code trimmed; one that did not pass stays to fix, and its error goes once signed in', async () => {
    const d = daemon({ plus: PENDING }, { 'netEngine.plus.code': fails('No sign-in is waiting for a code. Sign in again.') })
    await mount(page())
    await click(button('Paste code'))
    const field = () => document.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')
    await type(field(), '  abcd-efgh ')
    await click(button('Use code'))
    expect(d.called('netEngine.plus.code')).toEqual([{ code: 'abcd-efgh' }])
    expect(field()?.value).toBe('  abcd-efgh ')
    expect(alert()).toBe('No sign-in is waiting for a code. Sign in again.')
    await d.change({ plus: SIGNED_IN })
    expect(alert()).toBeUndefined()
  })

  it('a sign-in whose time ran out offers Sign in again by itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      daemon({ plus: { ...PENDING, link: { ...PENDING.link!, expiresAt: Math.floor(Date.now() / 1000) + 60 } } })
      await render(page())
      for (let i = 0; i < 6; i++) await act(async () => vi.advanceTimersByTime(0))
      expect(button('Sign in')).toBeUndefined()
      await act(async () => vi.advanceTimersByTime(61_000))
      expect(text(card())).toContain('The code expired. Sign in again.')
      expect(button('Sign in')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('signing in while networking is off', () => {
  const OFF = { on: false, enabled: false, helper: { state: 'off' } as never }
  /** Turning networking on brings Mousse ID up, signed out. */
  const enable = (d: ReturnType<typeof daemon>) => () =>
    (d.state.status = { ...d.state.status, on: true, enabled: true, helper: { state: 'running' }, plus: SIGNED_OUT })

  it('turns networking on first, then signs in; a failure stays until dismissed although the card changed', async () => {
    const answers: Record<string, () => unknown> = { 'netEngine.plus.signIn': fails("The Mousse ID request didn't go through.") }
    const d = daemon(OFF, answers)
    answers['netEngine.enable'] = enable(d)
    await mount(page())
    await click(button('Sign in', card()))
    expect(d.called('netEngine.enable')).toHaveLength(1)
    expect(d.called('netEngine.plus.signIn')).toHaveLength(1)
    expect(d.state.status.on).toBe(true)
    expect(alert()).toContain("The Mousse ID request didn't go through.")
    await click(button('Dismiss'))
    expect(alert()).toBeUndefined()
  })

  it.each([
    ['Mousse ID is switched off in this build', { ...OFF, plusOff: true }],
    ['this build has no networking', { ...OFF, helper: { state: 'not_in_build', text: 'Not in this build' } as never }]
  ])('is not offered when %s', async (_name, status) => {
    daemon(status)
    await mount(page())
    expect(button('Sign in')).toBeUndefined()
  })
})

describe('signed in', () => {
  it('keeps the account’s email off the page', async () => {
    daemon({ plus: { ...SIGNED_IN, linkedAccount: 'ada@example.com' } })
    await mount(page())
    expect(document.body.innerHTML).not.toContain('ada@example.com')
    await openTab('Account')
    expect(win().querySelector('.hidden-email')).toBeTruthy()
    expect(document.body.innerHTML).not.toContain('ada@example.com')
  })

  it('signs out only on the second click', async () => {
    const d = daemon({ plus: SIGNED_IN })
    await mount(page())
    await openTab('Account')
    await click(button('Sign out', win()))
    expect(d.called('netEngine.plus.signOut')).toEqual([])
    await click(button('Sign out', win()))
    expect(d.called('netEngine.plus.signOut')).toHaveLength(1)
  })
})

describe('how much of the Mousse relay is used', () => {
  const GB = 1024 ** 3
  // Copies and typing can't pay for each other: the bar shows the one that runs out first, never their sum.
  it.each([
    ['nothing used: the whole allowance', { interactive: { allowance: GB, used: 0, available: GB }, bulk: { allowance: 10 * GB, used: 0, available: 10 * GB } }, 'Threads and typing', '0%'],
    ['copies closer to running out', { interactive: { allowance: GB, used: GB / 2, available: GB / 2 }, bulk: { allowance: 10 * GB, used: 8 * GB, available: 2 * GB } }, 'File copies', '80%'],
    ['typing closer to running out', { interactive: { allowance: GB, used: 0.875 * GB, available: 0.125 * GB }, bulk: { allowance: 10 * GB, used: GB, available: 9 * GB } }, 'Threads and typing', '88%'],
    ['the reported use counts, not what open transfers hold', { bulk: { allowance: 10 * GB, used: GB, available: 7 * GB } }, 'File copies', '10%'],
    ['copies used up', { interactive: { allowance: GB, available: GB }, bulk: { allowance: 10 * GB, used: 10 * GB, available: 0 } }, 'File copies', '100%'],
    ['a little never reads as nothing, nor nearly all as all of it', { interactive: { allowance: GB, used: 1024, available: GB }, bulk: { allowance: 0, used: 0, available: 0 } }, 'Threads and typing', '<1%'],
    ['nearly all', { bulk: { allowance: 10 * GB, used: 9.999 * GB, available: 0.001 * GB } }, 'File copies', '99%']
  ])('%s', (_name, pools, name, percent) => {
    const use = closestUse(plusUse({ ...SIGNED_IN, ...pools } as NetEnginePlus))!
    expect([use.name, percentUsed(use.share)]).toEqual([name, percent])
  })

  it('a free account never reads as Plus or as renewing, although its period is active', () => {
    const periodEndsAt = Date.UTC(2027, 0, 1, 12) / 1000
    expect(planLine({ ...SIGNED_IN, planId: 'free', periodEndsAt })).toBe('Free')
    expect(planLine({ ...SIGNED_IN, periodEndsAt })).toContain('Plus · renews')
    // No plan named: the row claims none.
    expect(planLine({ ...SIGNED_IN, planId: undefined })).toBe('Signed in')
  })
})

describe('choosing the Mousse ID picture', () => {
  const PICTURES = ['lilac', 'sorbet', 'lagoon', 'pistachio'].map((id) => ({ id, url: `https://plus.test/v1/avatars/${id}.webp` }))
  const PROFILED: NetEnginePlus = { ...SIGNED_IN, profile: { username: 'ada', avatarUrl: PICTURES[2]!.url, revision: 3 } }
  const marked = () => document.querySelector('.plus-picture-grid [role="radio"][aria-checked="true"]')?.getAttribute('aria-label')
  const press = async (key: string) => {
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
    await flush()
  }
  /** The daemon that saves a picture and answers with the new profile; `once` fails the first save, `offered` is every later list. */
  const open = async ({ once, offered = PICTURES }: { once?: string; offered?: typeof PICTURES } = {}) => {
    let lists = 0
    const d = daemon(
      { plus: PROFILED },
      {
        'netEngine.plus.pictures': () => ({ pictures: lists++ ? offered : PICTURES }),
        'netEngine.plus.setPicture': ({ id }: { id: string }) => {
          const fail = once
          once = undefined
          if (fail) throw new Error(fail)
          const avatarUrl = PICTURES.find((picture) => picture.id === id)!.url
          return (d.state.status = { ...d.state.status, plus: { ...PROFILED, profile: { ...PROFILED.profile!, avatarUrl, revision: 4 } } })
        }
      }
    )
    await mount(page())
    await openTab('Profile')
    await act(async () => document.querySelector<HTMLElement>('.plus-picture-grid [aria-checked="true"]')!.focus())
    expect(marked()).toBe('Lagoon')
    return d
  }

  it('the arrow keys move without saving; Enter saves the one they are on', async () => {
    const d = await open()
    await press('ArrowRight')
    expect(d.called('netEngine.plus.setPicture')).toEqual([])
    await press('Enter')
    expect(d.called('netEngine.plus.setPicture')).toEqual([{ id: 'pistachio' }])
    expect(marked()).toBe('Pistachio')
  })

  it('a pick no longer known (Mousse restarted) is read again once and saved; one really gone says so', async () => {
    const gone = "That picture isn't offered any more. Pick another."
    const again = await open({ once: gone })
    await press('ArrowRight')
    await press('Enter')
    expect(again.called('netEngine.plus.setPicture')).toEqual([{ id: 'pistachio' }, { id: 'pistachio' }])
    expect(marked()).toBe('Pistachio')
    expect(alert()).toBeUndefined()
    unmount()

    const d = await open({ once: gone, offered: PICTURES.slice(0, 3) })
    await press('ArrowRight')
    await press('Enter')
    expect(d.called('netEngine.plus.setPicture')).toHaveLength(1)
    expect(alert()).toBe(gone)
    expect(marked()).toBe('Lagoon')
  })
})

describe('changing the Mousse ID username', () => {
  const PROFILED: NetEnginePlus = { ...SIGNED_IN, profile: { username: 'ada', avatarUrl: 'https://plus.test/v1/avatars/lagoon.webp', revision: 3 } }
  const rest = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 400))))
  const field = () => win().querySelector<HTMLInputElement>('input[maxlength="24"]')

  it('offers Save only for the name Mousse ID called free, never for one typed since', async () => {
    const d = daemon({ plus: PROFILED }, { 'netEngine.plus.checkUsername': ({ username }) => ({ available: username === 'grace' }) })
    await mount(page())
    await openTab('Profile')
    await type(field(), 'grace')
    await rest()
    expect(button('Save', win())).toBeTruthy()
    await type(field(), 'gracie')
    expect(button('Save', win())).toBeUndefined()
    await rest()
    expect(button('Save', win())).toBeUndefined()
    expect(text(win())).toContain('That username is taken.')
    await type(field(), 'grace')
    await rest()
    await click(button('Save', win()))
    expect(d.called('netEngine.plus.setUsername')).toEqual([{ username: 'grace' }])
  })
})
