// @vitest-environment jsdom
/**
 * Pair with IP in the pairing dialogs (pair-with-IP design §4, "App"): the tabs show only when the helper lists
 * `pair-with-ip`; the code is typed forgivingly and sent in its canonical form; every way a join ends reads as one
 * line; the host's tab shows the address, the code, the expiry and tries, then the Allow prompt with the device id,
 * "Waiting for <name> to reconnect" for a device allowed while away, and the code again once the request ended;
 * the joiner's tab shows each step, its own device id while it waits for Allow, and Cancel; closing the dialog drops
 * the typed code, but never ends the host's code: it stays open until used, expired or cancelled. Where the helper
 * lists `pair-with-ip-names`, the host shows its computer name beside the IP and the joiner types a name or an IP;
 * without it, an IP only. The daemon is stubbed at `platformRequest`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type NetEngineApproval, type NetEngineStatus } from '../../src/shared/netEngine/local'
import { accessPreset } from '../../src/shared/net/accessPresets'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { LetDeviceInDialog } = await import('../../src/renderer/components/netEngine/LetDeviceInDialog')
const { UseComputerDialog } = await import('../../src/renderer/components/netEngine/UseComputerDialog')
const { directJoinText } = await import('../../src/renderer/components/netEngine/PairWithIpParts')

const CODE = 'K7QM-2XPA-9RTE'
const ADDRESS = '192.168.1.20:47100'
const DEVICE = '0a1b2c3d4e5f6071'

/** The daemon: a status the test changes, and every call it was asked. */
function daemon(
  initial: Partial<NetEngineStatus> = {},
  options: { invite?: () => Promise<unknown>; hostName?: string; address?: string } = {}
) {
  const state: { status: NetEngineStatus } = {
    status: {
      enabled: true,
      on: true,
      helper: { state: 'running' },
      devices: [],
      approvals: [],
      sendLink: true,
      reach: { lan: true, tailnet: false, public: [], tunnels: [] } as unknown as NetEngineStatus['reach'],
      features: ['invite-way', 'route-readiness', 'pair-with-ip'],
      ...initial
    }
  }
  const calls: Array<[string, any]> = []
  /** The codes the daemon would give a reopened dialog, by invitation (never in the status). */
  const codes: Record<string, string> = { 'inv-ip': CODE, 'inv-open': 'AAAA-BBBB-CCCC' }
  const request = vi.fn(async (method: string, params: any) => {
    calls.push([method, params])
    switch (method) {
      case 'netEngine.routes.available':
        return {
          ways: [
            { way: 'lan', state: 'ready', routes: [`tcp://${ADDRESS}`] },
            { way: 'tailnet', state: 'ready', routes: ['tcp://100.84.12.7:47100'] },
            { way: 'tunnel', state: 'ready', routes: ['wss://pair.example.net'] }
          ]
        }
      case 'netEngine.invite.code':
        if (params.invitation === 'inv-broken') throw new Error('The daemon stopped answering.')
        return { code: codes[params.invitation] ?? null }
      case 'netEngine.invite':
        if (params?.kind === 'direct' && options.invite) return options.invite()
        if (params?.kind === 'direct')
          return {
            invitation: 'inv-ip',
            way: params.way,
            address: options.address ?? ADDRESS,
            addresses: ['10.0.0.5:47100'],
            ...(options.hostName ? { hostName: options.hostName } : {}),
            code: CODE,
            attemptsLeft: 5,
            expiresAt: Math.floor(Date.now() / 1000) + 600
          }
        return { invitation: 'inv-qr', uri: 'mousse://pair#AAAA' }
      case 'netEngine.join.direct':
        return { join: 'direct-1' }
      default:
        return state.status
    }
  })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    netEngine: { onChanged: () => () => undefined }
  }
  return {
    state,
    called: (method: string) => calls.filter(([name]) => name === method).map(([, params]) => params)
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
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? ''
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === name || item.getAttribute('aria-label') === name
  )
const tab = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((item) => item.textContent?.trim() === name)
const tabNames = () => [...document.querySelectorAll('.engine-dialog > .settings-seg [role="radio"]')].map((item) => item.textContent?.trim())
const click = async (target: HTMLElement | undefined | null) => {
  expect(target).toBeTruthy()
  await act(async () => target!.click())
  await flush()
}
const pickWay = async (way: string, action: 'Make code' | 'Make link') => {
  await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((row) => row.textContent?.startsWith(way)))
  await click(button(action))
}
const startPairWithIp = async () => {
  await click(tab('Pair with IP'))
  await pickWay('Same Wi-Fi', 'Make code')
}
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const input = (label: string) =>
  [...document.querySelectorAll('label')]
    .filter((item) => item.textContent === label)
    .map((item) => document.getElementById(item.htmlFor) as HTMLInputElement)[0]!
/** What the host's Pair with IP shows under one label (Computer name, IP, Port, Code), or undefined. */
const fact = (label: string) => document.querySelector(`dd[aria-label="${label}"]`)?.textContent ?? undefined

/** A dialog with the status the daemon gives now; the answer re-renders it with a changed status. */
async function dialog(d: ReturnType<typeof daemon>, side: 'in' | 'out', onClose: () => void = () => undefined) {
  const render = () =>
    root.render(
      side === 'in'
        ? createElement(LetDeviceInDialog, { status: d.state.status, onClose, onSetUp: () => undefined })
        : createElement(UseComputerDialog, { status: d.state.status, onClose })
    )
  await act(async () => render())
  await flush()
  return async (next: Partial<NetEngineStatus>) => {
    d.state.status = { ...d.state.status, ...next }
    await act(async () => render())
    await flush()
  }
}

const approval = (fields: Partial<NetEngineApproval> = {}): NetEngineApproval => ({
  request: 'direct-inv-ip-abc',
  invitation: 'inv-ip',
  name: 'Laptop',
  device: DEVICE,
  kind: 'direct',
  state: 'connected',
  decision: 'pending',
  ...fields
})

describe('the tabs', () => {
  /** The buttons More options opens, by name. */
  const moreOptions = async () => {
    await click(button('More options'))
    return [...document.querySelectorAll<HTMLButtonElement>('.engine-more .settings-btn')].map((item) => item.textContent?.trim())
  }

  it('show no Pair with IP, and SSH keeps its name, when the helper does not list pair-with-ip', async () => {
    const d = daemon({ features: ['invite-way', 'route-readiness'] })
    await dialog(d, 'in')
    // The link alone: no tabs to pick from.
    expect(tabNames()).toEqual([])
    await pickWay('Same Wi-Fi', 'Make link')
    expect(document.querySelector('input[aria-label="Link"]')).toBeTruthy()
    act(() => root.unmount())
    root = createRoot(host)
    await dialog(d, 'out')
    expect(tabNames()).toEqual([])
    expect(await moreOptions()).toEqual(['Scan QR code', 'SSH'])
  })
})

describe('Let a device in → Pair with IP', () => {
  it('shows the address, the code, the expiry and tries; Allow shows the device id; away reads as waiting; ended goes back', async () => {
    const d = daemon()
    const update = await dialog(d, 'in')
    await startPairWithIp()
    expect(d.called('netEngine.invite')).toContainEqual({ kind: 'direct', way: 'lan' })
    expect(fact('IP')).toBe('192.168.1.20')
    expect(fact('Port')).toBe('47100')
    expect(fact('Code')).toBe(CODE)
    // No computer name where the helper doesn't dial names.
    expect(fact('Computer name')).toBeUndefined()
    expect(text()).toMatch(/Expires in (9|10):\d\d · 5 tries left/)
    // Other addresses open on demand.
    expect(text()).not.toContain('10.0.0.5:47100')
    await click(button('Other addresses'))
    expect(text()).toContain('10.0.0.5:47100')

    // The device passed the code: Allow, with its short id to compare.
    await update({ approvals: [approval()] })
    expect(text()).toContain('Let Laptop use this computer?')
    expect(text()).toContain('Device 0a1b 2c3d 4e5f 6071')
    await click(button('Allow'))
    // The level picked goes with the answer.
    expect(d.called('netEngine.approve')).toEqual([
      { request: 'direct-inv-ip-abc', yes: true, access: accessPreset('work').fields }
    ])

    // It dropped and was allowed: the helper sends the same request again, allowed and away.
    await update({ approvals: [approval({ state: 'away', decision: 'allowed' })] })
    expect(text()).toContain('Waiting for Laptop to reconnect')
    expect(button('Allow')).toBeUndefined()

    // The request ended without enrolling (its window ended): the code shows again.
    await update({ approvals: [] })
    expect(text()).toContain(CODE)
  })

  it('Cancel while waiting for an allowed device ends the invitation', async () => {
    const d = daemon({
      directs: [{ invitation: 'inv-ip', way: 'lan', address: ADDRESS, addresses: [], attemptsLeft: 4 }],
      approvals: [approval({ state: 'away', decision: 'allowed' })]
    })
    await dialog(d, 'in')
    await click(button('Cancel'))
    expect(d.called('netEngine.invite.cancel')).toEqual([{ invitation: 'inv-ip' }])
    expect(text()).toContain('Code cancelled.')
  })
})

describe('Use another computer → Pair with IP, with computer names', () => {
  const NAMES = ['invite-way', 'route-readiness', 'pair-with-ip', 'pair-with-ip-names'] as NetEngineStatus['features']

  it('sends an IPv6 address in brackets, typed with or without them', async () => {
    const d = daemon({ features: NAMES })
    await dialog(d, 'out')
    await click(tab('Pair with IP'))
    await type(input('Computer name or IP'), 'fd00::5')
    await type(input('Port'), '47100')
    await type(input('Code'), CODE)
    await click(button('Connect'))
    expect(d.called('netEngine.join.direct')).toEqual([{ address: '[fd00::5]:47100', code: CODE }])
  })
})

describe('Use another computer → Pair with IP', () => {
  async function fill(d: ReturnType<typeof daemon>, code: string) {
    await click(tab('Pair with IP'))
    await type(input('IP address'), '192.168.1.20')
    await type(input('Port'), '47100')
    await type(input('Code'), code)
  }

  it('sends the canonical code, shows each step and this computer’s id while it waits for Allow, and cancels', async () => {
    const d = daemon()
    const update = await dialog(d, 'out')
    await fill(d, 'k7qm 2xpa 9rte')
    await click(button('Connect'))
    expect(d.called('netEngine.join.direct')).toEqual([{ address: ADDRESS, code: CODE }])

    await update({ directJoins: [{ join: 'direct-1', flow: 'f1', address: ADDRESS, step: 'checking_code' }] })
    expect(text()).toContain('Checking the code…')
    await update({
      directJoins: [{ join: 'direct-1', flow: 'f1', address: ADDRESS, step: 'awaiting_approval', shortId: DEVICE }]
    })
    expect(text()).toContain(`Waiting for Allow on ${ADDRESS}`)
    expect(text()).toContain('This computer: 0a1b 2c3d 4e5f 6071')
    await update({ directJoins: [{ join: 'direct-1', flow: 'f1', address: ADDRESS, step: 'reconnecting' }] })
    expect(text()).toContain(`Reconnecting to ${ADDRESS}…`)

    await click(button('Cancel'))
    expect(d.called('netEngine.join.direct.cancel')).toEqual([{ join: 'direct-1' }])
    await update({ directJoins: [{ join: 'direct-1', flow: 'f1', address: ADDRESS, error: 'cancelled' }] })
    expect(text()).toContain('Cancelled.')
  })
})

describe('review fixes', () => {
  const choices = () => [...document.querySelectorAll<HTMLElement>('[role="radio"]')]
  const checked = (label: string) =>
    choices().find((row) => row.textContent?.startsWith(label))?.getAttribute('aria-checked')

  it('keeps a code whose reply came after the tab changed, and shows it when the tab comes back', async () => {
    let answer: (value: unknown) => void = () => undefined
    const late = () => new Promise((resolve) => (answer = resolve))
    const d = daemon({}, { invite: late })
    await dialog(d, 'in')
    await startPairWithIp()
    await click(tab('Link'))
    await act(async () => answer({ invitation: 'inv-late', way: 'lan', address: ADDRESS, addresses: [], code: CODE, attemptsLeft: 5 }))
    await flush()
    await click(tab('Pair with IP'))
    expect(text()).toContain(CODE)
    expect(d.called('netEngine.invite').filter((params) => params?.kind === 'direct')).toHaveLength(1)
    expect(d.called('netEngine.invite.cancel')).toEqual([])
  })

  it('lets the owner pick among devices that passed the code, each keeping its own level when picked again', async () => {
    const d = daemon()
    const update = await dialog(d, 'in')
    await startPairWithIp()
    await update({
      approvals: [
        approval({ state: 'away' }),
        approval({ request: 'direct-inv-ip-def', name: 'Desktop', device: '1111222233334444' })
      ]
    })
    expect(text()).toContain('Laptop')
    expect(text()).toContain('Desktop')
    // Each id shows once, in the list; the prompt below does not repeat it, or that Laptop is away.
    expect(text().split('0a1b 2c3d 4e5f 6071')).toHaveLength(2)
    expect(text().split('reconnecting')).toHaveLength(2)
    // A level picked for Laptop stays with Laptop, through picking Desktop and back.
    await click(choices().find((row) => row.textContent?.startsWith('Full control')))
    expect(checked('Full control')).toBe('true')
    await click(choices().find((row) => row.textContent?.startsWith('Desktop')))
    expect(text()).toContain('Let Desktop use this computer?')
    expect(checked('Full control')).toBe('false')
    expect(checked('Work on threads')).toBe('true')
    await click(choices().find((row) => row.textContent?.startsWith('Laptop')))
    expect(text()).toContain('Let Laptop use this computer?')
    expect(checked('Full control')).toBe('true')
    await click(button('Allow'))
    expect(d.called('netEngine.approve')).toEqual([
      { request: 'direct-inv-ip-abc', yes: true, access: accessPreset('full').fields }
    ])
  })

  it('follows a join a reopened dialog adopted to its outcome', async () => {
    const d = daemon({ directJoins: [{ join: 'direct-7', flow: 'f7', address: ADDRESS, step: 'awaiting_approval', shortId: DEVICE }] })
    const onClose = vi.fn()
    const update = await dialog(d, 'out', onClose)
    expect(text()).toContain(`Waiting for Allow on ${ADDRESS}`)
    await update({ directJoins: [{ join: 'direct-7', flow: 'f7', address: ADDRESS, error: 'declined' }] })
    expect(text()).toContain('That computer didn’t allow it.')

    act(() => root.unmount())
    root = createRoot(host)
    d.state.status = { ...d.state.status, directJoins: [{ join: 'direct-8', flow: 'f8', address: ADDRESS, step: 'reconnecting' }] }
    const next = await dialog(d, 'out', onClose)
    await next({ directJoins: [{ join: 'direct-8', flow: 'f8', address: ADDRESS, done: { node: 'n1', name: 'Studio' } }] })
    expect(onClose).toHaveBeenCalled()
    expect(d.called('netEngine.join.direct.dismiss')).toContainEqual({ join: 'direct-8' })
  })
})
