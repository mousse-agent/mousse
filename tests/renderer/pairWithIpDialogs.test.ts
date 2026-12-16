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
import { directAddress, directCode, type NetEngineApproval, type NetEngineStatus } from '../../src/shared/netEngine/local'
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

describe('the code as typed', () => {
  it.each([
    ['K7QM-2XPA-9RTE', CODE],
    ['k7qm2xpa9rte', CODE],
    [' k7qm 2xpa 9rte ', CODE],
    ['K7QM--2XPA-9RTE', CODE],
    // O reads as 0, I and L as 1.
    ['K7QM-2XPA-ORTE', 'K7QM-2XPA-0RTE'],
    ['KIQM-2XPL-9RTE', 'K1QM-2XP1-9RTE'],
    // U is not in the alphabet; neither is punctuation; the length is 12 exactly.
    ['K7QM-2XPA-9RTU', undefined],
    ['K7QM.2XPA.9RTE', undefined],
    ['K7QM-2XPA-9RT', undefined],
    ['K7QM-2XPA-9RTEE', undefined],
    ['', undefined]
  ])('%j reads as %j', (typed, read) => {
    expect(directCode(typed)).toBe(read)
  })
})

describe('the computer and port as typed', () => {
  // Inputs: a name (with and without names), IPv4, a port typed after the address, bracketed and bare IPv6, a missing,
  // out-of-range, zero-led or non-numeric port, an empty or spaced computer, and names and addresses the helper
  // refuses (tests/netEngine/directAddress.test.ts has its full list).
  const notOne = { error: 'That isn’t a computer name or IP address.' }
  it.each([
    ['office-pc', '47100', true, { address: 'office-pc:47100' }],
    ['Office-PC.local', '47100', true, { address: 'Office-PC.local:47100' }],
    ['office-pc', '47100', false, { error: 'That isn’t an IP address.' }],
    ['192.168.1.20', '47100', false, { address: '192.168.1.20:47100' }],
    [' 192.168.1.20 ', ' 47100 ', true, { address: '192.168.1.20:47100' }],
    ['192.168.1.20:47100', '', false, { address: '192.168.1.20:47100' }],
    ['office-pc:47100', '', true, { address: 'office-pc:47100' }],
    ['[fd00::5]', '47100', false, { address: '[fd00::5]:47100' }],
    ['[fd00::5]:47100', '', false, { address: '[fd00::5]:47100' }],
    ['fd00::5', '47100', false, { address: '[fd00::5]:47100' }],
    ['192.168.1.20', '', true, { error: 'Type its port.' }],
    ['192.168.1.20', '0', true, { error: 'The port is a number from 1 to 65535.' }],
    ['192.168.1.20', '07443', true, { error: 'The port is a number from 1 to 65535.' }],
    ['192.168.1.20', '70000', true, { error: 'The port is a number from 1 to 65535.' }],
    ['192.168.1.20', 'http', true, { error: 'The port is a number from 1 to 65535.' }],
    ['', '47100', true, { error: 'Type its computer name or IP address.' }],
    ['', '47100', false, { error: 'Type its IP address.' }],
    ['office pc', '47100', true, notOne],
    ['office_pc', '47100', true, notOne],
    ['office.123', '47100', true, notOne],
    ['0x.0x1', '47100', true, notOne],
    ['a'.repeat(64), '47100', true, notOne],
    ['192.168.01.20', '47100', true, notOne],
    ['fd00:::5', '47100', true, notOne],
    ['fe80::1%eth0', '47100', true, notOne],
    ['::ffff:192.168.1.20', '47100', true, notOne],
    ['192.168.01.20', '47100', false, { error: 'That isn’t an IP address.' }],
    // The computer is fixed first, then the port.
    ['office_pc', '', true, notOne]
  ])('%j port %j (names %s) reads as %j', (computer, port, names, read) => {
    expect(directAddress(computer, port, names)).toEqual(read)
  })
})

describe('how a join ended, in one line', () => {
  it.each([
    ['unreachable', undefined, 'Can’t reach that address.'],
    ['not_mousse', undefined, 'Can’t reach Mousse at that address.'],
    ['invitation_invalid', undefined, 'No open invitation at that address. Check the address and code, or ask for a new code.'],
    ['pairing_failed', 4, 'That code didn’t work. 4 tries left.'],
    ['pairing_failed', 1, 'That code didn’t work. 1 try left.'],
    ['not_received', 3, 'The connection dropped before the code arrived. Connect again. 3 tries left.'],
    ['attempts_exhausted', undefined, 'No tries left. Ask for a new code.'],
    ['needs_update', undefined, 'That computer needs a Mousse update.'],
    ['busy', undefined, 'That computer is busy. Try again.'],
    ['declined', undefined, 'That computer didn’t allow it.'],
    ['cancelled', undefined, 'Cancelled.'],
    ['paused', undefined, 'Networking is paused. Try again once it resumes.'],
    ['bad_address', undefined, 'Mousse doesn’t connect to that address.'],
    ['own_device', undefined, 'That address is this computer.'],
    ['bad_code', undefined, 'Type the 12-character code.'],
    ['settled', undefined, 'This pairing finished another way.'],
    ['removed', undefined, 'Removed while pairing.'],
    ['store_failed', undefined, 'Couldn’t save the pairing. Try again.'],
    ['connection_lost', undefined, 'Networking stopped before it finished. Connect again.'],
    ['bad_name', undefined, 'This computer’s name can’t be sent. Rename it and try again.'],
    ['unsupported', undefined, 'Update networking to pair with an IP address.'],
    ['something_new', undefined, 'Couldn’t pair. Try again.']
  ])('%s (%s tries left) reads %j', (error, left, line) => {
    expect(directJoinText(error, left)).toBe(line)
  })

  it.each([
    ['not_found', 'Can’t find office-pc. Try its IP.'],
    ['unreachable', 'Can’t reach office-pc. Try its IP.'],
    ['not_mousse', 'Can’t reach office-pc. Try its IP.'],
    ['bad_address', 'Mousse doesn’t connect to office-pc. Try its IP.'],
    ['pairing_failed', 'That code didn’t work.'],
    ['declined', 'That computer didn’t allow it.']
  ])('%s for a typed name reads %j', (error, line) => {
    expect(directJoinText(error, undefined, 'office-pc')).toBe(line)
  })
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

  it('show Pair with IP in both dialogs, and Pair with SSH under More options, when it does', async () => {
    const d = daemon()
    await dialog(d, 'in')
    expect(tabNames()).toEqual(['Link', 'Pair with IP'])
    act(() => root.unmount())
    root = createRoot(host)
    await dialog(d, 'out')
    expect(tabNames()).toEqual(['Link', 'Pair with IP'])
    expect(await moreOptions()).toEqual(['Scan QR code', 'Pair with SSH'])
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

  it('opens on the invitation already shown, and closing ends nothing', async () => {
    const d = daemon({
      directs: [{ invitation: 'inv-ip', way: 'lan', address: ADDRESS, addresses: [], attemptsLeft: 4 }],
      approvals: [approval({ state: 'away', decision: 'allowed' })]
    })
    await dialog(d, 'in')
    expect(text()).toContain('Waiting for Laptop to reconnect')
    // No second invitation was made for it.
    expect(d.called('netEngine.invite')).toEqual([])
    act(() => root.unmount())
    root = createRoot(host)
    await flush()
    expect(d.called('netEngine.invite.cancel')).toEqual([])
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

  it('keeps the same code through a tab switch: nothing ends, nothing new is made', async () => {
    const d = daemon({
      directs: [{ invitation: 'inv-open', way: 'lan', address: ADDRESS, addresses: [], attemptsLeft: 5 }]
    })
    await dialog(d, 'in')
    // Its code comes by its own call, never in the status.
    expect(d.called('netEngine.invite.code')).toEqual([{ invitation: 'inv-open' }])
    expect(text()).toContain('AAAA-BBBB-CCCC')
    await click(tab('Link'))
    await click(tab('Pair with IP'))
    expect(text()).toContain('AAAA-BBBB-CCCC')
    expect(d.called('netEngine.invite.cancel')).toEqual([])
    expect(d.called('netEngine.invite').filter((params) => params?.kind === 'direct')).toEqual([])
  })

  it('says a code revoked from another window was revoked, with New code, instead of showing it live', async () => {
    const d = daemon({
      directs: [{ invitation: 'inv-open', way: 'lan', address: ADDRESS, addresses: [], attemptsLeft: 5 }]
    })
    const update = await dialog(d, 'in')
    expect(text()).toContain('AAAA-BBBB-CCCC')
    // Revoked in Active invites elsewhere: the status lists it no more.
    await update({ directs: [] })
    expect(text()).toContain('This code was revoked.')
    expect(text()).not.toContain('AAAA-BBBB-CCCC')
    expect(button('New code')).toBeTruthy()
  })

  it('Cancel ends the invitation and offers a new code', async () => {
    const d = daemon()
    await dialog(d, 'in')
    await startPairWithIp()
    await click(button('Cancel'))
    expect(d.called('netEngine.invite.cancel')).toEqual([{ invitation: 'inv-ip' }])
    expect(text()).toContain('Code cancelled.')
    await click(button('New code'))
    expect(d.called('netEngine.invite').filter((params) => params?.kind === 'direct')).toHaveLength(2)
  })
})

describe('Let a device in → Pair with IP, with computer names', () => {
  const NAMES = ['invite-way', 'route-readiness', 'pair-with-ip', 'pair-with-ip-names'] as NetEngineStatus['features']

  it('shows the computer name beside the IP and port, with when to use the IP in its tooltip', async () => {
    const d = daemon({ features: NAMES }, { hostName: 'office-pc' })
    await dialog(d, 'in')
    await startPairWithIp()
    expect(fact('Computer name')).toBe('office-pc')
    expect(document.querySelector('dd[aria-label="Computer name"]')?.getAttribute('title')).toMatch(/^office-pc\n.*use the IP/)
    expect(fact('IP')).toBe('192.168.1.20')
    expect(fact('Port')).toBe('47100')
    expect(fact('Code')).toBe(CODE)
  })

  it('leaves the name out when the reply has none, or networking here doesn’t list names', async () => {
    const none = daemon({ features: NAMES })
    await dialog(none, 'in')
    await startPairWithIp()
    expect(fact('Computer name')).toBeUndefined()
    expect(fact('IP')).toBe('192.168.1.20')
    act(() => root.unmount())
    root = createRoot(host)
    const unlisted = daemon({}, { hostName: 'office-pc' })
    await dialog(unlisted, 'in')
    await startPairWithIp()
    expect(fact('Computer name')).toBeUndefined()
    expect(text()).not.toContain('office-pc')
  })

  it('shows an IPv6 address without its brackets, and its port apart', async () => {
    const d = daemon({ features: NAMES }, { address: '[fd00::5]:47100' })
    await dialog(d, 'in')
    await startPairWithIp()
    expect(fact('IP')).toBe('fd00::5')
    expect(fact('Port')).toBe('47100')
  })
})

describe('Connect to a computer → Pair with IP, with computer names', () => {
  const NAMES = ['invite-way', 'route-readiness', 'pair-with-ip', 'pair-with-ip-names'] as NetEngineStatus['features']

  it('takes a computer name and port, and says to try the IP when the name can’t be found', async () => {
    const d = daemon({ features: NAMES })
    const update = await dialog(d, 'out')
    await click(tab('Pair with IP'))
    expect(input('Computer name or IP').getAttribute('title')).toMatch(/use the IP/)
    await type(input('Computer name or IP'), 'office-pc')
    await type(input('Port'), '47100')
    await type(input('Code'), CODE)
    await click(button('Connect'))
    expect(d.called('netEngine.join.direct')).toEqual([{ address: 'office-pc:47100', code: CODE }])
    await update({ directJoins: [{ join: 'direct-1', flow: 'f1', address: 'office-pc:47100', error: 'not_found' }] })
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Can’t find office-pc. Try its IP.')
    // What was typed stays, to switch to the IP.
    expect(input('Computer name or IP').value).toBe('office-pc')
    // Switching to the IP drops that outcome; a try without the port says what is wrong now, and sends nothing.
    await type(input('Computer name or IP'), '192.168.1.20')
    expect(document.querySelector('[role="alert"]')).toBeNull()
    await type(input('Port'), '')
    await click(button('Connect'))
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Type its port.')
    expect(d.called('netEngine.join.direct')).toHaveLength(1)
  })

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

describe('Connect to a computer → Pair with IP', () => {
  async function fill(d: ReturnType<typeof daemon>, code: string) {
    await click(tab('Pair with IP'))
    await type(input('IP address'), '192.168.1.20')
    await type(input('Port'), '47100')
    await type(input('Code'), code)
  }

  it('takes an IP address only where networking doesn’t dial names, and sends nothing for a name', async () => {
    const d = daemon()
    await dialog(d, 'out')
    await click(tab('Pair with IP'))
    expect(input('Computer name or IP')).toBeUndefined()
    await type(input('IP address'), 'office-pc')
    await type(input('Port'), '47100')
    await type(input('Code'), CODE)
    await click(button('Connect'))
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('That isn’t an IP address.')
    expect(d.called('netEngine.join.direct')).toEqual([])
  })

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

  it('keeps what was typed after a wrong code, says the tries left, and Connect again drops that outcome', async () => {
    const d = daemon()
    const update = await dialog(d, 'out')
    await fill(d, CODE)
    await click(button('Connect'))
    await update({ directJoins: [{ join: 'direct-1', flow: 'f1', address: ADDRESS, error: 'pairing_failed', attemptsLeft: 4 }] })
    expect(text()).toContain('That code didn’t work. 4 tries left.')
    expect(input('Code').value).toBe(CODE)
    await click(button('Connect'))
    expect(d.called('netEngine.join.direct.dismiss')).toEqual([{ join: 'direct-1' }])
    expect(d.called('netEngine.join.direct')).toHaveLength(2)
  })

  it('closes once paired, and a code nobody sent is gone when the dialog opens again', async () => {
    const d = daemon()
    const onClose = vi.fn()
    const update = await dialog(d, 'out', onClose)
    await fill(d, CODE)
    await click(button('Connect'))
    await update({ directJoins: [{ join: 'direct-1', flow: 'f1', address: ADDRESS, done: { node: 'n1', name: 'Studio' } }] })
    expect(onClose).toHaveBeenCalled()
    expect(d.called('netEngine.join.direct.dismiss')).toEqual([{ join: 'direct-1' }])

    // Typed, never sent, then the dialog closed: it opens empty.
    d.state.status = { ...d.state.status, directJoins: [] }
    act(() => root.unmount())
    root = createRoot(host)
    await dialog(d, 'out')
    await click(tab('Pair with IP'))
    await type(input('Code'), 'K7QM-2XPA')
    act(() => root.unmount())
    root = createRoot(host)
    await dialog(d, 'out')
    await click(tab('Pair with IP'))
    expect(input('Code').value).toBe('')
    expect(input('IP address').value).toBe('')
  })
})

describe('review fixes', () => {

  const choices = () => [...document.querySelectorAll<HTMLElement>('[role="radio"]')]
  const checked = (label: string) =>
    choices().find((row) => row.textContent?.startsWith(label))?.getAttribute('aria-checked')

  it('shows no device id in the QR code Allow prompt when the helper does not list pair-with-ip', async () => {
    const d = daemon({ features: ['invite-way', 'route-readiness'] })
    const update = await dialog(d, 'in')
    await pickWay('Same Wi-Fi', 'Make link')
    await update({ approvals: [{ request: 'r1', invitation: 'inv-qr', name: 'Laptop', device: DEVICE }] })
    expect(text()).toContain('Let Laptop use this computer?')
    expect(text()).not.toContain('0a1b')
  })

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

  it('offers a new code, never a blank one, when a reopened dialog cannot get the code of its invitation', async () => {
    for (const invitation of ['inv-gone', 'inv-broken']) {
      const d = daemon({ directs: [{ invitation, way: 'lan', address: ADDRESS, addresses: [], attemptsLeft: 5 }] })
      await dialog(d, 'in')
      expect(d.called('netEngine.invite.code')).toEqual([{ invitation }])
      expect(text()).toContain('Couldn’t show this code.')
      expect(text()).not.toContain('Expires in')
      await click(button('New code'))
      expect(text()).toContain(CODE)
      act(() => root.unmount())
      root = createRoot(host)
    }
  })

  it('offers only direct ways on the Pair with IP tab before making an invitation', async () => {
    const d = daemon()
    await dialog(d, 'in')
    await click(tab('Pair with IP'))
    expect(text()).toContain('How will it connect?')
    expect(text()).toContain('Same Wi-Fi')
    expect(text()).not.toContain('Cloudflare Tunnel')
    expect(button('Make code')?.disabled).toBe(true)
    expect(d.called('netEngine.invite')).toEqual([])
    await pickWay('Tailscale', 'Make code')
    expect(fact('Code')).toBe(CODE)
    expect(d.called('netEngine.invite')).toEqual([{ kind: 'direct', way: 'tailnet' }])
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

  it('shows Needs update for a computer on an older Mousse with a line to update it, and no Devices button', async () => {
    const d = daemon()
    const update = await dialog(d, 'out')
    await click(tab('Pair with IP'))
    await type(input('IP address'), ADDRESS)
    await type(input('Code'), CODE)
    await click(button('Connect'))
    await update({ directJoins: [{ join: 'direct-1', flow: 'f1', address: ADDRESS, error: 'needs_update' }] })
    expect(text()).toContain('Needs update')
    expect(text()).toContain('Update Mousse on that computer to use it from here.')
    expect(button('Show in Devices')).toBeUndefined()
    // A paired device that needs an update is not known to be that computer: still no button.
    await update({
      devices: [
        { node: 'n9', name: 'Studio', needsUpdate: { who: 'there' } } as unknown as NetEngineStatus['devices'][number]
      ]
    })
    expect(button('Show in Devices')).toBeUndefined()
    expect(text()).toContain('Update Mousse on that computer to use it from here.')
    // A try at another computer with a mistyped port says so in its place.
    await type(input('IP address'), '192.168.1.21:0')
    await click(button('Connect'))
    expect(text()).not.toContain('Needs update')
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('The port is a number from 1 to 65535.')
  })
})
