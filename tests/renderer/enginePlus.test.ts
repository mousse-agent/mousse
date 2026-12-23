// @vitest-environment jsdom
/**
 * The Mousse ID card of Settings → Devices: the page a sign-in opens, the code pasted back, signing out, signing in
 * while networking is off, what is left of the Mousse relay, and choosing the account's picture. The daemon is stubbed
 * at `platformRequest`.
 */
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NetEnginePlus } from '../../src/shared/netEngine/local'
import { button, click, daemon, flush, mount, part, render, text, type, unmount } from './devicesHarness'

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { accountKeptLine, mousseRelayLine, planLine } = await import('../../src/renderer/components/netEngine/plusRows')

const page = () => createElement(EngineDevicesSection)
const card = () => part('Mousse ID')!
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
    expect(card().querySelector('.hidden-email')).toBeTruthy()
    expect(document.body.innerHTML).not.toContain('ada@example.com')
  })

  it('signs out only on the second click', async () => {
    const d = daemon({ plus: SIGNED_IN })
    await mount(page())
    await click(button('Sign out'))
    expect(d.called('netEngine.plus.signOut')).toEqual([])
    await click([...card().querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === 'Sign out'))
    expect(d.called('netEngine.plus.signOut')).toHaveLength(1)
  })
})

describe('while Mousse’s servers don’t answer', () => {
  const NOW = 1_800_000_000_000
  const kept = (days: number) => accountKeptLine({ state: 'kept', phones: [], keptSince: NOW - days * 86_400_000 }, NOW)

  it('says nothing for a month, then since when the devices stand as they were', () => {
    expect(kept(29)).toBeUndefined()
    expect(kept(31)).toMatch(/^Its devices are as of .+\. Mousse can’t be reached since\.$/)
    expect(accountKeptLine({ state: 'active', phones: [] }, NOW)).toBeUndefined()
  })
})

describe('what is left of the Mousse relay', () => {
  const GB = 1024 ** 3
  // Copies and typing can't pay for each other: adding them up would promise data that isn't there.
  it.each([
    ['nothing used: the whole allowance', { interactive: { allowance: GB, used: 0, available: GB }, bulk: { allowance: 10 * GB, used: 0, available: 10 * GB } }, '10.00 GB of 10.00 GB left', false],
    ['copies closer to running out', { interactive: { allowance: GB, used: GB / 2, available: GB / 2 }, bulk: { allowance: 10 * GB, used: 8 * GB, available: 2 * GB } }, '2.00 GB of 10.00 GB left', true],
    ['typing closer to running out, named', { interactive: { allowance: GB, used: 0.875 * GB, available: 0.125 * GB }, bulk: { allowance: 10 * GB, used: GB, available: 9 * GB } }, 'Typing: 128.0 MB of 1.00 GB left', true],
    ['the reported use counts, not what open transfers hold', { bulk: { allowance: 10 * GB, used: GB, available: 7 * GB } }, '9.00 GB of 10.00 GB left', false],
    ['copies used up', { interactive: { allowance: GB, available: GB }, bulk: { allowance: 10 * GB, used: 10 * GB, available: 0 } }, 'Copies used up', true]
  ])('%s', (_name, pools, line, warn) => {
    expect(mousseRelayLine({ ...SIGNED_IN, ...pools })).toEqual({ line, warn })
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
    await click(button('Mousse ID settings'))
    await click(button('Change picture'))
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
