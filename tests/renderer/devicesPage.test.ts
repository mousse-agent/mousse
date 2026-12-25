// @vitest-environment jsdom
/**
 * Settings → Devices, where a wrong reaction lets something in, cuts something off or leaves half of it behind: who
 * gets an Allow and with what, what Remove takes, turning off the last way, and pairing by a link or a code. How the
 * page looks is checked in the app. The daemon is stubbed at `platformRequest`.
 */
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { PersonId } from '../../src/shared/accessByPerson'
import type { AskedLevel } from '../../src/shared/people'
import type { DeviceAccess } from '../../src/shared/netEngine/deviceAccess'
import type { NetEngineApproval, NetEngineInvite, NetEngineRemoval } from '../../src/shared/netEngine/local'
import { buildBugReportDraft } from '../../src/shared/bugReports'
import { useBugReportStore } from '../../src/renderer/stores/bugReportStore'
import { useUpdateStore } from '../../src/renderer/stores/updateStore'
import { button, choose, click, daemon, device, flush, LINK, mount, part, soon, text, type, unmount } from './devicesHarness'

const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { AccountAllowHost } = await import('../../src/renderer/components/netEngine/AccountAllowHost')
const { BugReportDialogHost } = await import('../../src/renderer/components/bugReports/BugReportDialog')

afterEach(unmount)

const page = () => mount(createElement(EngineDevicesSection))
const pill = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button[data-device-node]')].find((item) => text(item.querySelector('span')) === name)
/** What a yes to a device named `name` gives. */
const given = (name: string, level: AskedLevel) => ({ whose: { name, level } })

const invite: NetEngineInvite = { invitation: 'inv-link', kind: 'link', way: 'lan', expiresAt: soon() }
const asking = (request: string, name: string, id: string, extra: Partial<NetEngineApproval> = {}): NetEngineApproval =>
  ({ request, invitation: 'inv-link', name, device: id, identity: 'ff', state: 'connected', ...extra }) as NetEngineApproval

/** What this computer may do on Studio, as the daemon says it. */
const there = (now: Record<string, unknown>, ask: Record<string, unknown> = { state: 'none' }) =>
  ({ there: { ...now, ask }, here: { level: 'full', change: 'now' } }) as unknown as DeviceAccess
const NONE = { kind: 'level', level: 'off', isMe: false, raise: ['read', 'full'] }
const READ = { kind: 'level', level: 'read', isMe: false, raise: ['full'] }

describe('access that is on and does nothing', () => {
  const here = (more: object) => ({ here: { level: 'full', change: 'now', ...more } }) as unknown as DeviceAccess
  const card = () => part('What Studio can do on This computer') ?? document.querySelector('.dp-duo')!

  it.each<[string, DeviceAccess, boolean]>([
    ['the other one uses it', here({}), false],
    ['the other one doesn’t', here({ unused: true }), true]
  ])('is said, and only then: %s', async (_, access, said) => {
    daemon({ devices: [device({ node: 'n1', access: { ...there(READ), ...access } })] })
    await page()
    expect(text(card()).includes('Studio doesn’t use this computer yet')).toBe(said)
  })
})

describe('what this computer may do on the other one', () => {
  const card = () => part('What you can do on Studio')!
  const picker = () => part('Your access to Studio')
  const seen = { node: 'n1', name: 'Studio', self: false, revoked: false, caps: [], kind: 'computer', platform: 'linux', state: 'open', source: 'engine', routes: [] }
  const show = (access: DeviceAccess) => daemon({ devices: [device({ node: 'n1', access })] }, { 'bridge.nodes': () => ({ nodes: [seen] }) })

  // Every state the daemon can say, each in words of its own, and whether anything can be picked.
  it.each<[string, DeviceAccess, boolean, string]>([
    ['no access', there(NONE), true, 'Someone has to say yes on Studio.'],
    ['no access and nothing to ask over', there({ ...NONE, raise: [] }), false, 'Studio can’t be asked right now.'],
    ['a level', there(READ), true, 'Read-only'],
    ['not said yet', there({ kind: 'reading' }), false, 'Checking…'],
    ['said again now', there({ kind: 'reading', last: 'read' }), false, 'Read-only'],
    ['away, had a level', there({ kind: 'offline', last: 'full' }), false, 'Full'],
    ['away, had none', there({ kind: 'offline', last: 'off' }), false, 'Studio isn’t connected right now.'],
    ['away, never said', there({ kind: 'offline' }), false, 'It shows once Studio is connected.'],
    ['added over SSH from there', there({ kind: 'unavailable', why: 'one_way' }), false, 'Studio added this computer over SSH.'],
    ['asked', there(NONE, { state: 'waiting', level: 'read' }), false, 'Asked for “Read-only”. Someone has to say yes on Studio.'],
    ['asked, and it is away', there({ kind: 'offline', last: 'off' }, { state: 'waiting', level: 'read' }), false, 'Studio isn’t connected right now.'],
    ['answered no', there(NONE, { state: 'declined', level: 'full' }), true, 'Studio said no to “Full”.'],
    ['not answered', there(READ, { state: 'expired', level: 'full' }), true, 'No one on Studio answered about “Full”.']
  ])('says what holds: %s', async (_, access, can, line) => {
    show(access)
    await page()
    expect(text(card())).toContain(line)
    expect(!!picker()).toBe(can)
  })

  it('asks for more, and changes nothing by itself', async () => {
    const d = show(there(NONE))
    await page()
    await choose('Your access to Studio', 'Read-only')
    expect(d.called('netEngine.access.ask')).toEqual([{ node: 'n1', level: 'read' }])
  })

  it('takes a request back, and puts away an answer that was read', async () => {
    const d = show(there(NONE, { state: 'waiting', level: 'read' }))
    await page()
    await click(button('Cancel', card()))
    await d.change({ devices: [device({ node: 'n1', access: there(NONE, { state: 'declined', level: 'read' }) })] })
    await click(button('OK', card()))
    expect(d.called('netEngine.access.cancel')).toEqual([{ node: 'n1' }, { node: 'n1' }])
  })

  it('keeps a request that can be taken back while the pairing itself is in the way', async () => {
    const d = show(there({ kind: 'unavailable', why: 'link' }, { state: 'waiting', level: 'read' }))
    await page()
    expect(text(card())).toContain('Asked for “Read-only”.')
    await click(button('Cancel', card()))
    expect(d.called('netEngine.access.cancel')).toEqual([{ node: 'n1' }])
  })

  it('offers its update as before while more access is asked for', async () => {
    const behind = { ...seen, version: '0.3.0', olderThanThis: true, update: { channel: 'stable', self: true, requests: true } }
    daemon({ devices: [device({ node: 'n1', access: there(READ, { state: 'waiting', level: 'full' }) })] }, {
      'bridge.nodes': () => ({ nodes: [behind] })
    })
    useUpdateStore.setState({ currentVersion: '0.3.1' })
    await page()
    expect(button('Update')).toBeTruthy()
  })

  it('is shown as it is now as soon as the daemon hears it changed', async () => {
    const d = show(there(READ))
    await page()
    expect(text(card())).toContain('Read-only')
    await d.change({ devices: [device({ node: 'n1', access: there({ kind: 'level', level: 'full', isMe: false, raise: [] }) })] })
    expect(text(card())).toContain('Full')
  })
})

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
    await choose('Access', 'Full')
    await click(pill('Desktop'))
    expect(text()).toContain('1111 2222 3333 4444')
    await click(button('Allow', document.querySelector('.dp-duo')))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-desk', yes: true, ...given('Desktop', 'read') }])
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
    await click(button('Cancel', document.querySelector('.dp-duo')))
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
    expect(here).toEqual({ request, choice: 'allow', ...given('Pixel', 'read') })
    expect(here!.choice).toEqual(there!.choice)
  })

  it.each([
    ['one that does nothing here yet', { level: 'off', change: 'now' }, 'Let Studio use this computer?', 'It asks for “Full”.', given('Studio', 'full')],
    ['one that wants more', { person: 'person_1' as PersonId, level: 'read', change: 'now' }, 'Let Studio do more here?', 'It has “Read-only” and asks for “Full”.', {}]
  ] as const)('%s asks for a level, and a yes gives that one', async (_, here, question, line, whose) => {
    const asks = () => daemon({ devices: [device({ node: 'n1', access: { here } })], accessAsks: [{ node: 'n1', request: 'r1', name: 'Studio', level: 'full' }] })
    const duo = () => document.querySelector('.dp-duo')
    const d = asks()
    await page()
    expect(text(duo())).toContain(question)
    expect(text(duo())).toContain(line)
    await click(button('Allow', duo()))
    expect(d.called('netEngine.access.answer')).toEqual([{ node: 'n1', request: 'r1', yes: true, ...whose }])
    unmount()
    const e = asks()
    await page()
    await click(button('Don’t allow', duo()))
    expect(e.called('netEngine.access.answer')).toEqual([{ node: 'n1', request: 'r1', yes: false }])
  })
})

describe('a device that was here before', () => {
  it('stays whose it was with a yes', async () => {
    const approval = asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071', { person: 'person_1' } as never)
    const d = daemon({ devices: [device({ node: 'n1' })], invites: [invite], approvals: [approval] })
    await page()
    await click(pill('Laptop'))
    expect(text(document.querySelector('.dp-duo'))).toContain('It gets back what it had here.')
    await click(button('Allow', document.querySelector('.dp-duo')))
    expect(d.called('netEngine.approve')).toEqual([{ request: 'r-lap', yes: true }])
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
    expect(button('Manage Mousse ID')).toBeTruthy()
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
      device({ node: 'n1', route: 'lan', addresses: [old, 'tcp://100.101.7.2:47100'], reach: { addresses: ['tcp://100.101.7.2:47100'], off: [] } } as never)
    ]
    const d = daemon({ devices })
    await page()
    await click(document.querySelector<HTMLElement>('[data-way="tailnet"] button'))
    expect(button('Change address')).toBeUndefined()
    await click(document.querySelector<HTMLElement>('[data-way="public"] button'))
    await click(button('Change address'))
    const input = document.querySelector<HTMLInputElement>('.dp-pop input')!
    expect(input.value).toBe('203.0.113.7:47100')
    await type(input, '203.0.113.8')
    await click(button('Save'))
    expect(d.called('netEngine.address.add')).toEqual([{ node: 'n1', address: '203.0.113.8:47100', replaces: old }])
  })

  it('one of several is turned off for both directions at once, and can be turned on again', async () => {
    const devices = (waysOff?: string[]) => [
      device({ node: 'n1', route: 'lan', addresses: ['tcp://192.168.1.20:47100'], relay: { allowed: [relay], offered: [], kinds: { [relay]: 'own' } }, ...(waysOff ? { waysOff } : {}) } as never)
    ]
    const d = daemon({ devices: devices() })
    await page()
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
    await click(button('Allow', document.querySelector('.dp-duo')))
    await d.change({ approvals: [], devices: [device({ node: 'n1' }), device({ node: 'n9', name: 'Laptop' })] })
    expect(pill('Laptop')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('says of a device that never connected neither that it is a computer nor that you could use it', async () => {
    const d = daemon({ devices: [device({ node: 'n9', name: 'Pixel', direction: 'in', online: false, access: there({ kind: 'offline', last: 'off' }) })] })
    await page()
    const card = () => text(document.querySelector('[aria-label="What you can do on Pixel"], section[aria-label="Pixel"]'))
    expect(card()).toContain('Not connected yet')
    expect(card()).not.toMatch(/Computer|access|asked first/i)
    await d.change({ devices: [device({ node: 'n9', name: 'Pixel', direction: 'in', deviceKind: 'phone' })] })
    expect(card()).toMatch(/^PixelPhone/)
  })

  describe('what it made only to show it', () => {
    const code: NetEngineInvite = { invitation: 'inv-code', kind: 'ip', way: 'lan', expiresAt: soon() }
    const cancelled = (d: ReturnType<typeof daemon>) => d.called('netEngine.invite.cancel').map((params) => params?.invitation)

    it('ends when the page goes, but not what was copied, and is no open link of the list meanwhile', async () => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined } })
      const d = daemon({ devices: [device({ node: 'n1' })], invites: [] })
      await add()
      await click(button('Copy link'))
      await click(button('Type it instead'))
      await d.change({ invites: [invite, code] })
      expect(button('1 open link')).toBeTruthy()
      expect(cancelled(d)).toEqual([])
      await click(button('Back'))
      expect(cancelled(d)).toEqual(['inv-code'])
    })

    // Nothing is paired yet, so the page goes in the very moment someone asks: the link they came on must live on.
    it('stays when the first device asks on it', async () => {
      const d = daemon({ devices: [], invites: [] })
      await page()
      await d.change({ invites: [invite] })
      await d.change({ approvals: [asking('r-lap', 'Laptop', '0a1b2c3d4e5f6071')] })
      expect(text()).toContain('Let Laptop use this computer?')
      expect(cancelled(d)).toEqual([])
    })

    it('ends even when it was only made after the page went', async () => {
      let made: (value: unknown) => void = () => undefined
      const d = daemon({ devices: [device({ node: 'n1' })], invites: [] }, { 'netEngine.invite': () => new Promise((resolve) => (made = resolve)) })
      await add()
      await click(button('Back'))
      expect(cancelled(d)).toEqual([])
      await act(async () => made({ invitation: 'inv-late', uri: LINK, expiresAt: soon() }))
      await flush()
      expect(cancelled(d)).toEqual(['inv-late'])
    })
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
    return daemon({ devices: [device({ node: 'n1' })] }, { 'netEngine.remove': answered })
  }
  it('removing it asks first, again when another thread began meanwhile, and Cancel keeps it', async () => {
    const work: { count: number; runs: string; name?: string } = { count: 1, runs: 'a', name: 'Fix the login' }
    const d = running(work)
    await page()
    const remove = async () => {
      await click(button('Remove Studio…'))
      await click(button('Remove', part('Remove Studio')))
    }
    await remove()
    expect(text()).toContain('“Fix the login” from Studio is still running. Removing Studio stops it.')
    await click(button('Cancel'))
    expect(text()).not.toContain('Studio is removed')
    await remove()
    Object.assign(work, { count: 2, runs: 'a b', name: undefined })
    await click(button('Stop it and remove'))
    expect(text()).toContain('2 threads from Studio are still running. Removing Studio stops them.')
    await click(button('Stop them and remove'))
    expect(d.called('netEngine.remove').map((params) => params?.running)).toEqual(['ask', 'ask', { runs: 'a' }, { runs: 'a b' }])
  })

})

describe('Report a bug in Diagnostics, which files a public issue', () => {
  afterEach(() => useBugReportStore.setState({ open: null }))

  // Each name reaches the report another way: in the line of its own, in what is wrong, and in why a way fails.
  it.each([
    ['Maya’s Laptop (work)', { unreachable: 'out' as const, online: false, state: 'offline' as const }],
    ['Maya-PC', {}]
  ])('names neither the device nor an address of it, even while the page shows them: %s', async (name, extra) => {
    const LAN6 = 'tcp://[fd12:3456:789a::42]:47100'
    daemon({
      devices: [
        device({
          node: 'n1',
          name,
          realName: 'MAYA-HOME-7',
          direction: 'both',
          route: 'tunnel',
          routeAddress: 'wss://maya.example/a/mousse-net/1',
          addresses: [LAN6, 'wss://maya.example/a/mousse-net/1'],
          routeChoice: { checks: [{ key: LAN6, failed: true, refused: true }] },
          directMisses: [{ kind: 'quic', why: 'timeout', at: 1_000, routeAddress: '[2001:db8::7]:9', reason: 'dial [2001:db8::7]:9: no answer' }],
          ...extra
        } as never)
      ]
    }, { 'bugReports.draft': ({ source }) => ({ draft: buildBugReportDraft({ ...source, kind: 'error' }), diagnostics: { logs: [] } }) })
    // The app behind Settings is inert, and so is all that it shows itself.
    await mount(createElement('div', null, createElement('div', { inert: true }, createElement(BugReportDialogHost)), createElement(EngineDevicesSection)))
    await click(button('Diagnostics'))
    await click(part('Include IP addresses'))
    const shown = text(document.querySelector('.dp-report'))
    expect(shown).toContain(name)
    expect(shown).toMatch(/fd12:3456[^]*maya\.example[^]*2001:db8/)
    await click(button('Report a bug'))
    const dialog = document.querySelector('.bug-report-overlay')
    expect(dialog?.closest('[inert]')).toBeNull()
    const sent = [...dialog!.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input:not([type=checkbox]), textarea')].map((field) => field.value).join('\n')
    expect(sent).toMatch(/Device: the other device[^]*QUIC: failed \(timeout\)/)
    expect(sent).not.toMatch(/maya|fd12|2001:db8|\.example/i)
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
