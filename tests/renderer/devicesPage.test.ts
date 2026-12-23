// @vitest-environment jsdom
/**
 * Settings → Devices, where a wrong reaction lets something in, cuts something off or leaves half of it behind: who
 * gets an Allow and with what, what Remove takes, turning off the last way, and pairing by a link or a code. How the
 * page looks is checked in the app. The daemon is stubbed at `platformRequest`.
 */
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NetEngineApproval, NetEngineInvite, NetEngineRemoval } from '../../src/shared/netEngine/local'
import { button, choose, click, daemon, device, flush, LINK, mount, part, soon, text, type, unmount } from './devicesHarness'

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { AccountAllowHost } = await import('../../src/renderer/components/netEngine/AccountAllowHost')

afterEach(unmount)

const page = () => mount(createElement(EngineDevicesSection))
const pill = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button[data-device-node]')].find((item) => text(item) === name)
/** What a yes gives: the preset's fields. Its bots are picked later. */
const given = (preset: 'view' | 'work' | 'full') => ({ ...accessPreset(preset).fields })

const invite: NetEngineInvite = { invitation: 'inv-link', kind: 'link', way: 'lan', expiresAt: soon() }
const asking = (request: string, name: string, id: string, extra: Partial<NetEngineApproval> = {}): NetEngineApproval =>
  ({ request, invitation: 'inv-link', name, device: id, identity: 'ff', state: 'connected', ...extra }) as NetEngineApproval

describe('a device asks to be let in', () => {
  it('answers the one that was picked when two ask on the same link, with the access picked for it', async () => {
    const d = daemon({
      devices: [device({ node: 'n1' })],
      invites: [invite],
      approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071'), asking('r-desk', 'Desktop', '1111222233334444')]
    })
    await page()
    await click(pill('Laptop'))
    expect(text()).toContain('0a1b 2c3d 4e5f 6071')
    await choose('Access', 'Full control')
    await click(pill('Desktop'))
    expect(text()).toContain('1111 2222 3333 4444')
    await click(button('Allow', document.querySelector('.dp-pair')))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-desk', yes: true, access: given('work') }])
  })

  it('a no gives no access', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071')] })
    await page()
    await click(button('Don’t allow'))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-lap', yes: false }])
  })

  it('after a yes it asks nothing again while the device is away, and Cancel takes the yes back', async () => {
    const d = daemon({
      devices: [device({ node: 'n1' })],
      invites: [invite],
      approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071', { state: 'away', decision: 'allowed' } as never)]
    })
    await page()
    await click(pill('Laptop'))
    expect(button('Allow')).toBeUndefined()
    await click(button('Cancel', document.querySelector('.dp-pair')))
    expect(d.called('netEngine.invite.cancel')).toEqual([{ invitation: 'inv-link' }])
  })

  it('a phone of the Mousse ID gets the same answer here as on the card over the app', async () => {
    const request = 'account-aa-bb'
    const approval = { kind: 'account', request, identity: '04aa', device: 'a1b2c3d4e5f67890', name: 'Pixel', platform: 'android', endpoint: 'bb', since: 1 } as NetEngineApproval
    const d = daemon({ devices: [device({ node: 'n1' })], approvals: [approval] })
    await page()
    await click(button('Allow'))
    unmount()
    const e = daemon({ devices: [device({ node: 'n1' })], approvals: [approval] })
    await mount(createElement(AccountAllowHost))
    await click(button('Allow'))
    const [here] = d.called('netEngine.account.answer')
    const [there] = e.called('netEngine.account.answer')
    expect(here).toEqual({ request, choice: 'allow', access: given('work') })
    expect(here!.choice).toEqual(there!.choice)
  })

  it('a computer this one uses is let in for its own request', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', direction: 'out', other: { offer: 'let' } })],
      accessAsks: [{ node: 'n1', request: 'r1', name: 'Studio' }]
    })
    await page()
    await choose('Access', 'View and chat')
    await click(button('Allow', document.querySelector('.dp-pair')))
    expect(d.called('netEngine.access.answer')).toEqual([{ node: 'n1', request: 'r1', yes: true, access: given('view') }])
  })
})

describe('a device that was here before', () => {
  const custom = { ...given('work'), terminal: true }

  it.each([
    ['Full control', given('full')],
    ['Custom', custom]
  ] as const)('asks with the level it had, %s, and a yes that picks nothing leaves it to that', async (label, access) => {
    const approval = asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071', { access } as never)
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [approval] })
    await page()
    expect(text()).toContain(`It keeps “${label}”.`)
    await click(pill('Laptop'))
    expect(text(document.querySelector('.dp-pair'))).toContain(label)
    await click(button('Allow', document.querySelector('.dp-pair')))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-lap', yes: true }])
  })

  it('gets another level when one is picked', async () => {
    const approval = asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071', { access: given('full') } as never)
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [approval] })
    await page()
    await click(pill('Laptop'))
    await choose('Access', 'View and chat')
    await click(button('Allow', document.querySelector('.dp-pair')))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-lap', yes: true, access: given('view') }])
  })

  it('keeps its level too when it asks over its own connection, which has to be told', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', direction: 'out', other: { offer: 'let' } })],
      accessAsks: [{ node: 'n1', request: 'r1', name: 'Studio', access: custom }]
    })
    await page()
    await click(button('Allow', document.querySelector('.dp-pair')))
    expect(d.called('netEngine.access.answer')).toEqual([{ node: 'n1', request: 'r1', yes: true, access: custom }])
  })

  it('is said when it can do less here than before, until its owner reads it or gives it back', async () => {
    const d = daemon({ devices: [device({ node: 'n1' }), device({ node: 'n2', name: 'Laptop', hadAccess: given('full') })] })
    await page()
    expect(text()).toContain('Laptop can do less here than before')
    await click(button('OK'))
    expect(d.called('netEngine.accessNotice.dismiss')).toEqual([{ node: 'n2' }])
    await click(button('Give back “Full control”'))
    expect(d.called('bridge.policy')).toEqual([{ node: 'n2', ...given('full'), running: 'ask' }])
  })
})

describe('before the first device', () => {
  // The page is then only "Add your first device": what it hides can't be undone anywhere else.
  it('a phone that was blocked can be let ask again, and what needs the owner still shows', async () => {
    const d = daemon({
      plus: { configured: true, state: 'connected' },
      account: { state: 'active', phones: [{ id: 'p1', name: 'Pixel', blocked: true }] } as never,
      removalAsks: [{ identity: 'x1', name: 'Tablet', host: 'h3', hostName: 'Laptop', grant: 12 }]
    })
    await page()
    await click(button('Let it ask again'))
    expect(d.called('netEngine.account.unblock')).toEqual([{ id: 'p1' }])
    await click(button('Keep'))
    expect(d.called('netEngine.removeEverywhere.answer')).toEqual([{ identity: 'x1', host: 'h3', grant: 12, yes: false }])
    expect(button('Sign out')).toBeTruthy()
  })
})

describe('the first start after the update', () => {
  const ended = (node: string, name: string, why = 'updated') => ({ node, name, why, at: 1 }) as never

  it('says it once for every device, with what to do, and OK takes it off for all of them', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], ended: [ended('o1', 'Desk'), ended('o2', 'Laptop')] })
    await page()
    expect(text()).toContain('Desk and Laptop need pairing once more')
    expect(text()).toContain('This update asks for it once. Their settings are kept.')
    // Nothing of the old records is left on the page.
    expect(pill('Desk')).toBeUndefined()
    await click(button('OK'))
    expect(d.called('netEngine.ended.dismiss')).toEqual([{ node: 'o1' }])
  })

  it('names the one sign-in to Mousse ID too, and signs out of what is left first', async () => {
    const asked: string[] = []
    daemon(
      { devices: [], ended: [ended('o1', 'Desk')], plus: { configured: true, state: 'connected' }, account: { state: 'error', phones: [], signInAgain: true } },
      { 'netEngine.plus.signOut': () => (asked.push('sign out'), {}), 'netEngine.plus.signIn': () => (asked.push('sign in'), { userCode: 'A', verifyUrl: '', expiresAt: 0 }) }
    )
    await page()
    expect(text()).toContain('Desk needs pairing once more')
    expect(text()).toContain('and for one sign-in to Mousse ID')
    await click(button('Sign in', part('Mousse ID')))
    expect(asked).toEqual(['sign out', 'sign in'])
  })
})

describe('Remove', () => {
  const plan = (hosts: unknown[]) => ({ 'netEngine.removeEverywhere.plan': () => ({ hosts }) })

  it('asks first, and takes every pairing with that device', async () => {
    const d = daemon({
      devices: [
        device({ node: 'n1', deviceId: 'dev-1' }),
        device({ node: 'n1-old', deviceId: 'dev-1', state: 'offline', online: false }),
        device({ node: 'n2', name: 'Laptop', deviceId: 'dev-2' })
      ]
    })
    await page()
    // One device, one entry, though two pairings with it are stored.
    expect(pill('Studio')).toBeTruthy()
    expect(document.querySelectorAll('button[data-device-node]')).toHaveLength(2)
    await click(button('Remove Studio…'))
    expect(d.called('netEngine.remove')).toEqual([])
    await click(button('Remove', part('Remove Studio')))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1', running: 'ask' }])
  })

  it('takes it off the owner’s other computers that have it, unless unticked', async () => {
    const hosts = [
      { host: 'h1', name: 'Studio PC', grant: 4 },
      { host: 'h2', name: 'NAS', grant: null }
    ]
    const status = { identity: 'me', devices: [device({ node: 'n1', name: 'Pixel', deviceKind: 'phone', direction: 'in' })] }
    const d = daemon(status, plan(hosts))
    await page()
    await click(button('Remove Pixel…'))
    // Only the computer that has it is named.
    expect(text(part('Remove Pixel'))).toContain('Also from Studio PC')
    expect(text(part('Remove Pixel'))).not.toContain('NAS')
    await click(button('Remove', part('Remove Pixel')))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1', hosts: [{ host: 'h1', grant: 4 }], running: 'ask' }])

    unmount()
    const e = daemon(status, plan(hosts))
    await page()
    await click(button('Remove Pixel…'))
    await click(part('Remove Pixel')!.querySelector<HTMLElement>('input[type="checkbox"]'))
    await click(button('Remove', part('Remove Pixel')))
    expect(e.called('netEngine.remove')).toEqual([{ node: 'n1', running: 'ask' }])
  })

  it('turning off one of two directions ends that one alone; turning off the only one is a Remove', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] })
    await page()
    await click(part('You can use Studio'))
    expect(d.called('netEngine.remove')).toEqual([{ node: 'n1', direction: 'out' }])
    unmount()
    const e = daemon({ devices: [device({ node: 'n1', direction: 'out' })] })
    await page()
    await click(part('You can use Studio'))
    expect(e.called('netEngine.remove')).toEqual([])
    expect(part('Remove Studio')).toBeTruthy()
  })
})

describe('the ways to a device', () => {
  const relay = 'relay://r1.example:443'

  it('the last one is turned off only after saying so', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', direction: 'in', deviceKind: 'phone', inbound: { ways: ['relay'], route: 'relay' } } as never)],
      relays: { available: true, list: [{ id: 'aa', endpoint: 'r1.example:443', state: 'registered' }] }
    })
    await page()
    await click(document.querySelector<HTMLElement>('[data-way="relay"] button'))
    await click(button('Turn off'))
    expect(d.called('netEngine.way.set')).toEqual([])
    await click(button('Turn off anyway'))
    expect(d.called('netEngine.way.set')).toEqual([{ node: 'n1', way: 'relay', on: false, force: true }])
  })

  it('the same network can’t be turned off where this computer finds the device by itself, so nothing offers it', async () => {
    daemon({ devices: [device({ node: 'n1', route: 'lan' })] })
    await page()
    await click(document.querySelector<HTMLElement>('[data-way="lan"] button'))
    expect(text()).toContain('finds Studio by itself')
    expect(button('Turn off')).toBeUndefined()
  })

  it('an address that went stale is changed in place, and one the device gives itself is not', async () => {
    const old = 'tcp://203.0.113.7:47100'
    const devices = [
      device({
        node: 'n1',
        route: 'lan',
        routes: [
          { key: old, way: 'public', status: 'active', from: 'owner' },
          { key: 'tcp://100.101.7.2:47100', way: 'tailnet', status: 'active', from: 'device' }
        ]
      })
    ]
    const d = daemon({ devices })
    await page()
    await click([...document.querySelectorAll<HTMLElement>('button')].find((item) => /more way/.test(item.textContent ?? '')))
    await click(document.querySelector<HTMLElement>('[data-way="tailnet"] button'))
    expect(button('Change address')).toBeUndefined()
    await click(document.querySelector<HTMLElement>('[data-way="public"] button'))
    await click(button('Change address'))
    const input = document.querySelector<HTMLInputElement>('.dp-box input')!
    expect(input.value).toBe('203.0.113.7:47100')
    await type(input, '203.0.113.8')
    await click(button('Save'))
    expect(d.called('netEngine.address.add')).toEqual([{ node: 'n1', address: '203.0.113.8:47100', replaces: old }])
  })

  it('an address nothing answers at is kept only when the owner says so', async () => {
    const answers: Record<string, (params: any) => unknown> = {
      'netEngine.address.add': ({ offline }: { offline?: boolean }) => {
        if (offline) return undefined
        throw Object.assign(new Error('Studio didn’t answer there.'), { code: 'route_unreachable', details: { reason: 'unreachable', canSave: true } })
      }
    }
    const d = daemon({ devices: [device({ node: 'n1', route: 'lan' })] }, answers)
    await page()
    await click(button('Add a way'))
    await click([...document.querySelectorAll<HTMLElement>('button')].find((item) => /Needs its public address/.test(item.textContent ?? '')))
    await type(document.querySelector<HTMLInputElement>('.dp-box input'), '203.0.113.8:47100')
    expect(button('Save anyway')).toBeUndefined()
    await act(async () => document.querySelector<HTMLInputElement>('.dp-box input')!.form!.requestSubmit())
    await flush()
    expect(text()).toContain('Studio didn’t answer there.')
    await click(button('Save anyway'))
    expect(d.called('netEngine.address.add')).toEqual([
      { node: 'n1', address: '203.0.113.8:47100' },
      { node: 'n1', address: '203.0.113.8:47100', offline: true }
    ])
  })

  it('one of several is turned off for both directions at once, and can be turned on again', async () => {
    const devices = (waysOff?: string[]) => [
      device({
        node: 'n1',
        route: 'lan',
        routes: [
          { key: 'tcp://192.168.1.20:47100', way: 'lan', status: 'active' },
          { key: relay, way: 'relay', status: 'active', from: 'device', relayKind: 'own' }
        ],
        ...(waysOff ? { waysOff } : {})
      } as never)
    ]
    const d = daemon({ devices: devices() })
    await page()
    await click([...document.querySelectorAll<HTMLElement>('button')].find((item) => /more way/.test(item.textContent ?? '')))
    await click(document.querySelector<HTMLElement>('[data-way="relay"] button'))
    await click(button('Turn off'))
    expect(d.called('netEngine.way.set')).toEqual([{ node: 'n1', way: 'relay', on: false }])
    await d.change({ devices: devices(['relay']) })
    expect(document.querySelector('[data-way="relay"]')).toBeNull()
    await click(button('Add a way'))
    await click([...document.querySelectorAll<HTMLElement>('button')].find((item) => /relay/i.test(item.textContent ?? '') && /Turn back on/.test(item.textContent ?? '')))
    expect(d.called('netEngine.way.set').at(-1)).toEqual({ node: 'n1', way: 'relay', on: true })
  })
})

describe('Add a device', () => {
  const add = async () => {
    await page()
    await click(button('Add a device'))
  }
  const typed = () => document.querySelector<HTMLInputElement>('input[placeholder="Link, address or user@host"]')
  const submit = async () => {
    await act(async () => typed()!.form!.requestSubmit())
    await flush()
  }

  it('makes one invitation per way and kind, however often the page switches between them', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [] })
    await add()
    await click(button('Type it instead'))
    expect(text()).toContain('K7QM-2XPA-9RTE')
    await click(button('QR code'))
    await click(button('Type it instead'))
    expect(d.called('netEngine.invite')).toEqual([{ way: 'lan' }, { kind: 'direct', way: 'lan' }])
    expect(d.called('netEngine.invite.cancel')).toEqual([])
  })

  it('shows this computer’s ID with the code, for the phone or computer the link is pasted on', async () => {
    daemon({ devices: [device({ node: 'n1' })], me: { name: 'Studio', device: '1cd8fcc2dbab8a3d' } })
    await add()
    await click(button('Phone'))
    expect(text()).toContain('1cd8 fcc2 dbab 8a3d')
    await click(button('Computer'))
    await click(button('QR code'))
    expect(text()).toContain('1cd8 fcc2 dbab 8a3d')
  })

  it('opens the device that came in on it by itself, and none that was here before', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] })
    await add()
    await d.change({ approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071')] })
    expect(text()).toContain('Let Laptop use this computer?')
    await click(button('Allow', document.querySelector('.dp-pair')))
    await d.change({ approvals: [], devices: [device({ node: 'n1' }), device({ node: 'n9', name: 'Laptop' })] })
    expect(pill('Laptop')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('says of a device that never connected neither that it is a computer nor that you could use it', async () => {
    const d = daemon({ devices: [device({ node: 'n9', name: 'Pixel', direction: 'in', online: false })] })
    await page()
    const there = () => text(document.querySelector('[aria-label="What you can do on Pixel"], section[aria-label="Pixel"]'))
    expect(there()).toContain('Not connected yet')
    expect(there()).not.toMatch(/Computer|You can use it|asked first/)
    await d.change({ devices: [device({ node: 'n9', name: 'Pixel', direction: 'in', deviceKind: 'phone' })] })
    expect(there()).toContain('Nothing to use on a phone.')
  })

  it('ends the codes it only showed once a device is in, and keeps one that was copied', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined } })
    const code: NetEngineInvite = { invitation: 'inv-code', kind: 'ip', way: 'lan', expiresAt: soon() }
    // The first device: the page shows a code by itself, before anything was asked for.
    const d = daemon({ devices: [] })
    await page()
    await click(button('Copy link'))
    await click(button('Computer'))
    await d.change({ invites: [invite, code] })
    await d.change({ approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071', { invitation: 'inv-other' })] })
    expect(d.called('netEngine.invite.cancel')).toEqual([])
    await d.change({ approvals: [], devices: [device({ node: 'n9', name: 'Laptop' })] })
    expect(d.called('netEngine.invite.cancel')).toEqual([{ invitation: 'inv-code' }])
  })

  it('a pasted link pairs only with the id shown for it, once that id is known', async () => {
    let answer: (value: unknown) => void = () => undefined
    const id = '0a1b2c3d4e5f6071'
    const d = daemon(
      { devices: [device({ node: 'n1' })] },
      {
        'netEngine.join.preview': () => ({ kind: 1, name: 'Office', device: id, destinations: [], shareable: [] }),
        'netEngine.join.check': () => new Promise((resolve) => (answer = resolve))
      }
    )
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), LINK)
    await submit()
    expect(button('Connect')!.disabled).toBe(true)
    await act(async () => answer({ kind: 1, name: 'Office', device: id, hostDevice: id, needsConfirm: true, hints: [{ route: 'tcp://192.168.1.20:47100', way: 'lan', eligibility: 'automatic', local: 'interface_present' }] }))
    await flush()
    expect(text()).toContain('0a1b 2c3d 4e5f 6071 — same as on the other screen?')
    expect(d.called('netEngine.join.probe')).toEqual([])
    await click(button('Connect'))
    expect(d.called('netEngine.join')).toEqual([{ ticket: LINK, back: false, arrival: 'link', confirmed: id }])
  })

  it('says that a link is this computer’s own, with nothing to connect to', async () => {
    daemon(
      { devices: [device({ node: 'n1' })] },
      {
        'netEngine.join.preview': () => ({ kind: 1, name: 'Studio', own: true, destinations: [], shareable: [] }),
        'netEngine.join.check': () => Promise.reject(Object.assign(new Error('This link is damaged.'), { code: 'bad_request' }))
      }
    )
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), LINK)
    await submit()
    await flush()
    expect(text()).toContain('This link is from this computer. Open it on the other one.')
    expect(button('Connect')).toBeUndefined()
  })

  it('an address and code are sent as the other computer reads them, and a failure says what to do', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })] }, { 'netEngine.join.direct': () => ({ join: 'j1' }) })
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), 'fd00::5')
    await type(document.querySelector<HTMLInputElement>('input[aria-label="The code it shows"]'), 'k7qm 2xpa 9rte')
    await submit()
    expect(d.called('netEngine.join.direct')).toEqual([{ address: '[fd00::5]:47100', code: 'K7QM-2XPA-9RTE' }])
    await d.change({ directJoins: [{ join: 'j1', flow: 'f', address: '[fd00::5]:47100', step: 'awaiting_approval', shortId: 'a1b2c3d4e5f67890' }] })
    expect(text()).toContain('a1b2 c3d4 e5f6 7890')
    await d.change({ directJoins: [{ join: 'j1', flow: 'f', address: '[fd00::5]:47100', error: 'declined' }] } as never)
    const alert = document.querySelector('[role="alert"]')
    expect(alert).toBeTruthy()
    // A sentence, never the reason's own word.
    expect(text(alert)).toMatch(/^[A-Z].* .*\.$/)
    expect(text(alert)).not.toMatch(/declined|_/)
  })

  it('goes on with a pairing that waits for its code after a restart', async () => {
    const d = daemon({
      devices: [device({ node: 'n1', state: 'finishing', online: false, unfinished: true, linkValid: true })],
      joins: [{ invitation: 'inv-r', node: 'n1', needsCode: true, attemptsLeft: 2 }]
    } as never)
    await page()
    await type(document.querySelector<HTMLInputElement>('[aria-label^="Digit "]'), '654321')
    await click(button('Confirm'))
    expect(d.called('netEngine.join.code')).toEqual([{ invitation: 'inv-r', code: '654321' }])
  })

  it('an SSH key is trusted only by the click on the one shown, and connects the profile picked', async () => {
    const d = daemon(
      { devices: [device({ node: 'n1' })], reach: { lan: true, tailnet: false, public: [], tunnels: [] } },
      {
        'netEngine.ssh.resolve': () => ({ routeId: 'r1', user: 'me', hostname: 'box.example', port: 22, pinned: false }),
        'netEngine.ssh.probe': () => ({ keyType: 'ssh-ed25519', sha256: 'SHA256:abc', inUserKnownHosts: true }),
        'netEngine.ssh.trust': () => ({}),
        'netEngine.ssh.profiles': () => ({
          computer: 'Box',
          os: 'macos',
          profiles: [
            { selector: 'a'.repeat(26), label: 'Main', networking: true },
            { selector: 'b'.repeat(26), label: 'Work', networking: true, identity: 'ff' }
          ]
        }),
        'netEngine.ssh.connect': () => ({ node: 'n9' })
      }
    )
    await add()
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item) === 'Computer'))
    await type(typed(), 'me@box.example')
    await submit()
    expect(text()).toContain('SHA256:abc')
    expect(d.called('netEngine.ssh.profiles')).toEqual([])
    await click(button('Trust and continue'))
    expect(d.called('netEngine.ssh.trust')).toEqual([{ routeId: 'r1', sha256: 'SHA256:abc', host: 'box.example' }])
    await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find((item) => text(item).startsWith('Work')))
    await click(button('Connect'))
    expect(d.called('netEngine.ssh.connect')).toEqual([
      { routeId: 'r1', target: 'me@box.example', host: 'box.example', user: 'me', selector: 'b'.repeat(26) }
    ])
  })
})

describe('a removal on the other computers', () => {
  const line = async (fields: Partial<NetEngineRemoval>) => {
    daemon({
      devices: [device({ node: 'n1', direction: 'both' })],
      removals: [{ id: 'r1', host: 'h1', hostName: 'Office', removed: 'x1', name: 'Phone', grant: 4, state: 'waiting', ...fields }]
    })
    await page()
    const shown = [...document.querySelectorAll('.dp-note')].map((item) => item.textContent).join()
    unmount()
    return shown
  }

  // A removed device that still gets in somewhere must be said: nothing else on the page would show it.
  it('says where the device still gets in, and nothing once it is gone everywhere', async () => {
    expect(await line({ state: 'done', result: 'applied' })).toBe('')
    for (const result of ['stale', 'refused'] as const)
      expect(await line({ state: 'done', result })).toBe('Office still lets Phone in. Remove it there.')
    expect(await line({ state: 'expired' })).toContain('Remove it there.')
    for (const state of ['waiting', 'sent', 'delivered', 'quota'] as const)
      expect(await line({ state })).toBe('Office drops Phone when it’s next online.')
  })
})

describe('a device whose own side ended the pairing', () => {
  const ended = [{ node: 'n9', name: 'Laptop', at: 1, why: 'removed_there' as const }]

  it('is said once, with a way to pair again, until it is read', async () => {
    const d = daemon({ devices: [device({ node: 'n1' })], ended })
    await page()
    expect(text()).toContain('Laptop removed this computer')
    await click(button('OK'))
    expect(d.called('netEngine.ended.dismiss')).toEqual([{ node: 'n9' }])
    await click(button('Pair again'))
    expect(text()).toContain('Add a device')
  })

  it.each([
    ['declined', 'Laptop didn’t let this computer in'],
    ['link_over', 'That link doesn’t work any more. Get a new one there.'],
    ['not_reached', 'Couldn’t reach Laptop']
  ] as const)('says why a pairing asked for here never came about (%s)', async (why, line) => {
    const d = daemon({ devices: [device({ node: 'n1' })], ended: [{ ...ended[0]!, why }] })
    await page()
    expect(text()).toContain(line)
    expect(button('Try again')).toBeDefined()
    await click(button('OK'))
    expect(d.called('netEngine.ended.dismiss')).toEqual([{ node: 'n9' }])
  })

  it('is said over Add a device when it was the only one, with no button that opens what is open', async () => {
    daemon({ ended })
    await page()
    expect(text()).toContain('Laptop removed this computer')
    expect(button('Pair again')).toBeUndefined()
  })
})

describe('a device whose threads run here', () => {
  /** The computer asks until it is answered about `work.runs`. */
  const running = (work: { count: number; runs: string; name?: string }) => {
    const answered = ({ running }: Record<string, unknown>) => {
      if ((running as { runs?: string }).runs !== work.runs) throw Object.assign(new Error('Still running.'), { code: 'work_running', details: { ...work } })
      return {}
    }
    return daemon({ devices: [device({ node: 'n1' })] }, { 'bridge.policy': answered, 'netEngine.remove': answered })
  }
  const sent = (d: ReturnType<typeof daemon>) => d.called('bridge.policy').map((params) => (params?.running as { then?: string }).then ?? params?.running)

  it('lowering it asks what becomes of them; Cancel changes nothing, and each answer is sent as picked', async () => {
    const d = running({ count: 1, runs: 'a', name: 'Fix the login' })
    await page()
    await choose('Access', 'View and chat')
    expect(text()).toContain('“Fix the login” from Studio is still running with the access it had.')
    await click(button('Cancel'))
    expect(sent(d)).toEqual(['ask'])
    expect(text()).not.toContain('still running')
    await choose('Access', 'View and chat')
    await click(button('Let it finish'))
    await choose('Access', 'View and chat')
    await click(button('Stop it'))
    expect(sent(d)).toEqual(['ask', 'ask', 'finish', 'ask', 'stop'])
    expect(d.called('bridge.policy').at(-1)).toEqual({ node: 'n1', ...given('view'), running: { then: 'stop', runs: 'a' } })
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('asks again, about them all, when another thread began meanwhile', async () => {
    const work = { count: 1, runs: 'a', name: 'Fix the login' } as { count: number; runs: string; name?: string }
    const d = running(work)
    await page()
    await choose('Access', 'View and chat')
    Object.assign(work, { count: 2, runs: 'a b', name: undefined })
    await click(button('Stop it'))
    expect(text()).toContain('2 threads from Studio are still running with the access it had.')
    await click(button('Let them finish'))
    expect(d.called('bridge.policy').map((params) => params?.running)).toEqual(['ask', { then: 'stop', runs: 'a' }, { then: 'finish', runs: 'a b' }])
    expect(text()).not.toContain('still running')
  })

  it('removing it asks what becomes of them, and Cancel keeps it', async () => {
    const d = running({ count: 1, runs: 'a', name: 'Fix the login' })
    await page()
    const remove = async () => {
      await click(button('Remove Studio…'))
      await click(button('Remove', part('Remove Studio')))
    }
    await remove()
    expect(text()).toContain('“Fix the login” from Studio is still running. Stop it, or remove Studio and let it finish?')
    await click(button('Cancel'))
    expect(text()).not.toContain('Studio is removed')
    await remove()
    await click(button('Stop it and remove'))
    expect(d.called('netEngine.remove').map((params) => params?.running)).toEqual(['ask', 'ask', { then: 'stop', runs: 'a' }])
  })

  it('turning it off says that stops them, and has no way to let them finish', async () => {
    const d = running({ count: 3, runs: 'a b c' })
    await page()
    await click(part('Studio can use this computer'))
    expect(text()).toContain('3 threads from Studio are still running. Turning Studio off stops them.')
    expect(button('Let them finish')).toBeUndefined()
    await click(button('Stop them and turn off'))
    expect(d.called('bridge.policy').at(-1)).toEqual({ node: 'n1', blocked: true, running: { then: 'stop', runs: 'a b c' } })
  })
})

describe('what the other computer lets this one do', () => {
  it('is shown as it is now as soon as that computer says it changed', async () => {
    let fields = accessPreset('work').fields
    const d = daemon(
      { devices: [device({ node: 'n1', direction: 'both' })] },
      { 'bridge.access.there': () => ({ state: 'known', access: { blocked: false, threads: true, bots: 'use', ...fields } }) }
    )
    await page()
    const there = () => text(part('What you can do on Studio'))
    expect(there()).toContain('Work on threads')
    fields = accessPreset('full').fields
    await d.change({ devices: [device({ node: 'n1', direction: 'both', accessSaid: 1 })] })
    expect(there()).toContain('Full control')
  })
})

describe('a request that failed', () => {
  it('says why in the daemon’s words and leaves the page as it was', async () => {
    const d = daemon(
      { devices: [device({ node: 'n1' })] },
      {
        'netEngine.remove': () => {
          throw new Error('Studio couldn’t be removed. Try again.')
        }
      }
    )
    await page()
    await click(button('Remove Studio…'))
    await click(button('Remove', part('Remove Studio')))
    expect(d.called('netEngine.remove')).toHaveLength(1)
    expect(text(document.querySelector('[role="alert"]'))).toBe('Studio couldn’t be removed. Try again.')
    expect(pill('Studio')).toBeTruthy()
  })
})
