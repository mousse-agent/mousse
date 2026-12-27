// @vitest-environment jsdom
/**
 * A phone on the Mousse ID that waits for a yes, wherever the window is: it is let in with the mode picked for it here,
 * paired with the computers left ticked, and never without one. And the switch in the Mousse ID window that lets one yes count everywhere.
 */
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetEngineAccount, NetEngineAccountApproval, NetEngineStatus } from '../../src/shared/netEngine/local'
import { button, click, daemon, mount, pick, text, unmount } from './devicesHarness'

const toasts = vi.hoisted(() => [] as Array<{ message?: string; action?: { label: string } }>)
vi.mock('../../src/renderer/components/ui/Toast', async (original) => ({
  ...(await original<typeof import('../../src/renderer/components/ui/Toast')>()),
  showToast: (input: { message?: string; action?: { label: string } }) => toasts.push(input)
}))

const { AskHost } = await import('../../src/renderer/components/netEngine/AskHost')
const { EnginePlusGroup } = await import('../../src/renderer/components/netEngine/EnginePlusGroup')

const CARD: NetEngineAccountApproval = {
  kind: 'account',
  request: 'account-aa-bb',
  identity: '04' + 'aa'.repeat(64),
  device: 'a1b2c3d4e5f67890',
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
    plus: { configured: true, state: 'connected', plan: 'active' },
    ...(account ? { account } : {}),
    ...extra
  }
}

let page: ReturnType<typeof daemon>
const open = async (extra: Partial<NetEngineStatus>, account?: NetEngineAccount) => {
  page = daemon(status(extra, account))
  await mount(createElement(AskHost))
}
const answers = () => page.called('netEngine.account.answer')
afterEach(unmount)

describe('a phone on the Mousse ID', () => {
  it('goes in with the mode picked for it, and none is picked before', async () => {
    await open({ approvals: [CARD] })
    expect(text()).toContain('a1b2 c3d4')
    expect(document.querySelector('[role="radio"][aria-checked="true"]')).toBeNull()
    await click(button('Allow'))
    expect(answers()).toEqual([])
    await pick('Full')
    await click(button('Allow'))
    expect(answers()).toEqual([{ request: CARD.request, choice: 'allow', access: { level: 'full' } }])
  })

  it('lights up no mode when it opens: the first key press is on Don’t allow', async () => {
    // jsdom lays nothing out, and a dialog looks only at what shows.
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    await open({ approvals: [CARD] })
    expect(document.activeElement).toBe(button('Don’t allow'))
    vi.restoreAllMocks()
  })

  it('a no blocks it, and can be taken back', async () => {
    await open({ approvals: [CARD] })
    await click(button('Don’t allow'))
    expect(answers()).toEqual([{ request: CARD.request, choice: 'block' }])
    expect(toasts.at(-1)?.action?.label).toBe('Undo')
  })

  it('closed without an answer, it says nothing and comes back once it is opened again', async () => {
    await open({ approvals: [CARD] })
    await click(button('Close'))
    expect(answers()).toEqual([])
    expect(button('Allow')).toBeUndefined()
    await page.change({ approvals: [{ ...CARD, opened: 2 }] })
    expect(button('Allow')).toBeTruthy()
  })
})

describe('Also pair it with (account trust §16)', () => {
  const STUDIO = { endpoint: 'c1'.repeat(16), name: 'Studio', device: '1a2b3c4d5e6f7a8b' }
  const LAPTOP = { endpoint: 'd2'.repeat(16), name: 'Windows PC', device: '9f8e7d6c5b4a3921' }
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')]
  beforeEach(async () => {
    await open({ approvals: [CARD] }, { state: 'active', phones: [], computers: [STUDIO, LAPTOP] })
  })

  it('names every ticked computer, and none unticked', async () => {
    expect(boxes().map((box) => box.checked)).toEqual([true, true])
    await click(boxes()[0])
    await pick('Full')
    await click(button('Allow'))
    expect(answers()).toEqual([{ request: CARD.request, choice: 'allow', access: { level: 'full' }, computers: [LAPTOP.endpoint] }])
  })

  it('names none with every computer unticked', async () => {
    for (const box of boxes()) await click(box)
    await pick('Full')
    await click(button('Allow'))
    expect(answers()).toEqual([{ request: CARD.request, choice: 'allow', access: { level: 'full' } }])
  })
})

describe('the switch in the Mousse ID window', () => {
  const ON = status({}, { state: 'active', phones: [], acceptShared: true })
  const toggle = (name: string) => document.querySelector<HTMLElement>(`[role="switch"][aria-label="${name}"]`)

  it('one yes for a phone counts everywhere: off is sent, and it is the only one', async () => {
    const name = 'One yes for a phone counts everywhere'
    page = daemon(ON)
    await mount(createElement(EnginePlusGroup, { status: ON, read: () => undefined }))
    await click(button('Manage Mousse ID'))
    await click([...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent === 'Devices'))
    await click(button('Advanced'))
    expect(document.querySelectorAll('[role="switch"]')).toHaveLength(1)
    expect(toggle(name)?.getAttribute('aria-checked')).toBe('true')
    await click(toggle(name))
    expect(page.called('netEngine.account.acceptShared')).toEqual([{ on: false }])
  })
})
