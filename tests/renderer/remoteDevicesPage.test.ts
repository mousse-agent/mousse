// @vitest-environment jsdom
/**
 * Settings → Devices of another of the owner's computers, picked in the page's own "Applying settings for": the picker
 * lists the ones whose lists said that they have this page; every question and change goes to the picked computer, never
 * to this one; and a device is shown as on that computer's own page, less what can't be done from here. The page is
 * mounted as a person uses it, with only the daemon stubbed; both on real daemons is `peopleOnServices.test.ts`.
 */
import { act, createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DevicesHost } from '../../src/mms/bridge/routed/devicesHost'
import type { PeerRow } from '../../src/mms/bridge/peers'
import type { NodeId } from '../../src/shared/net'
import type { DeviceActivity } from '../../src/shared/bridge/deviceActivity'
import type { RemoteDevicesView } from '../../src/shared/bridge/remoteDevices'
import type { AccessThere } from '../../src/shared/netEngine/deviceAccess'
import type { NetEngineDevice, NetEngineStatus } from '../../src/shared/netEngine/local'
import type { PeopleView } from '../../src/shared/people'
import { button, click, daemon, device, flush, mount, person, text, tick, unmount, whose } from './devicesHarness'

const { DevicesSettings } = await import('../../src/renderer/components/netEngine/DevicesSettings')
const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { takeComputerStatus } = await import('../../src/renderer/lib/computers')
const { useComputerProjectsStore } = await import('../../src/renderer/lib/computerProjects')
const { dismissToastByKey, isToastShown } = await import('../../src/renderer/components/ui/Toast')
const { useUpdateStore } = await import('../../src/renderer/stores/updateStore')

const ONLINE = { kind: 'online', since: 0, revision: 1, links: { out: 'ready', in: true }, facts: { calls: true, accepted: true } }
const COMPUTERS = [device({ node: 'nod_mac', name: 'Mac mini' }), device({ node: 'nod_old', name: 'Old PC' }), device({ node: 'nod_ravi', name: 'Ravi’s desk' })]
COMPUTERS[2]!.access.there = { kind: 'level', level: 'read', isMe: false, raise: ['full'], ask: { state: 'none' } }

const LAPTOP = 'nod_laptop' as NodeId
/** The people of Mac mini. This computer is one of its owner's. */
const people = (): PeopleView => ({
  people: [
    { id: 'me', name: 'Me', level: 'full', projects: null, devices: [{ device: 'nod_pc', name: 'PC', kind: 'computer', direction: 'both', online: true, caller: true }] },
    { ...person('p-ravi', 'Ravi', ['Laptop'], { projects: ['app'] }), devices: [{ device: LAPTOP, name: 'Laptop', kind: 'computer', direction: 'both', online: true }] }
  ],
  unplaced: [{ device: 'nod_tab', name: 'Tablet', kind: 'phone', direction: 'in', online: false, level: 'read' }],
  tickable: [{ id: 'app', name: 'App' }, { id: 'site', name: 'Site' }],
  mayChange: true
})

/** `devices` as Mac mini has them, and as it tells this computer of them. */
const status = (devices: NetEngineDevice[]): NetEngineStatus =>
  ({
    enabled: true, on: true, helper: { state: 'running' }, approvals: [], devices,
    reach: { lan: true, tailnet: true, public: [], tunnels: [], port: 47100 },
    relays: { available: true, list: [{ id: 'r', endpoint: 'r1.example:443', state: 'registered', callers: 1 }] }
  }) as unknown as NetEngineStatus
const rowsOf = (devices: NetEngineDevice[], more: Partial<PeerRow>): PeerRow[] =>
  devices.map(({ node, name, deviceKind, online }) => ({
    node: node as NodeId, name, caps: [], kind: deviceKind ?? 'computer', self: false, keeper: false, connection: 'connected', routeHeld: false,
    revoked: false, state: online ? 'open' : 'closed', source: 'engine', version: '0.1.5', platform: 'linux', ...more
  }) as unknown as PeerRow)
const told = (devices: NetEngineDevice[], more: Partial<PeerRow> = {}): Promise<RemoteDevicesView> =>
  new DevicesHost({
    peers: { nodes: async () => ({ nodes: rowsOf(devices, more) }) },
    netEngine: { on: () => true, status: () => status(devices) },
    net: { openedRuntime: () => ({ people: { personOf: () => ({ level: 'full' }) } }) }
  } as never).read('nod_pc' as NodeId)

let view: PeopleView
let links: RemoteDevicesView
let page: ReturnType<typeof daemon>
let activity: DeviceActivity | undefined
const lists = (devices: string) =>
  useComputerProjectsStore.setState({
    lists: Object.fromEntries(['nod_mac', 'nod_old', 'nod_ravi'].map((node) => [node, { node, kind: 'ready', revision: 1, live: true, ...(node === 'nod_old' ? {} : { devices }) }])) as never
  })
const thisOne = () => {
  const there = () => view
  page = daemon({ devices: COMPUTERS }, {
    'people.list': (params) => (params.node ? view : { ...people(), people: people().people.slice(0, 1), unplaced: [] }),
    'devices.read': () => links,
    'people.place': () => (view = { ...view, unplaced: [] }),
    'people.change': there,
    'people.remove': there,
    'people.let': there,
    'devices.way': () => ({ ok: true }),
    'people.activity': () => activity ?? Promise.reject(new Error('offline')),
    'people.clearRules': ({ ruleId }) => ({ removed: 1, rules: ruleId ? activity!.rules.filter(({ rule }) => rule.id !== ruleId) : [] }),
    'bridge.nodes': () => ({ nodes: COMPUTERS.map(({ node, name }) => ({ node, name, self: false, revoked: false, caps: ['read'], kind: 'computer', state: 'open', source: 'engine', computerStatus: ONLINE })) })
  })
  // What each computer's lists said: Old PC's don't name this page (older Mousse).
  lists('d1')
}

beforeEach(async () => {
  view = people()
  activity = undefined
  links = await told([device({ node: LAPTOP, name: 'Laptop' })])
  thisOne()
})
afterEach(unmount)

const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const openPicker = () => click(document.querySelector<HTMLElement>('[role="combobox"][aria-label="Computer"]'))
/** Shows the page, then picks Mac mini in it. */
const pick = async () => {
  await mount(createElement(DevicesSettings))
  await openPicker()
  await click(options().find((option) => option.textContent?.startsWith('Mac mini')))
}
const open = (node: string) => click(document.querySelector<HTMLElement>(`button[data-device-node="${node}"]`))
const sent = (method: string) => page.called(method)
/** The one press that says the tablet is mine. */
const mine = () => [...(remote()?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])].find((item) => text(item) === 'Mine')
const remote = () => document.querySelector('[data-remote-devices="nod_mac"]')
const popup = (label: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`)

describe('Settings → Devices of another computer', () => {
  it('is offered only where this computer has Full', async () => {
    await mount(createElement(DevicesSettings))
    await openPicker()
    const names = options().map((option) => text(option))
    expect(names.some((name) => name.startsWith('Mac mini'))).toBe(true)
    expect(names.find((name) => name.startsWith('Old PC'))).toContain('needs update')
    expect(names.some((name) => name.startsWith('Ravi’s desk'))).toBe(false)
  })

  it('places, changes and removes on that computer', async () => {
    await pick()
    await click(mine())
    expect(sent('people.place')).toEqual([{ node: 'nod_mac', device: 'nod_tab', whose: 'me' }])

    await click(document.querySelector<HTMLElement>('button[title^="Ravi: "]'))
    await click(tick('Site', remote()!))
    expect(sent('people.ends').at(-1)).toEqual({ node: 'nod_mac', change: { person: 'p-ravi', level: 'read', projects: ['app', 'site'] } })
    await click(button('Save'))
    expect(sent('people.change')).toEqual([{ node: 'nod_mac', person: 'p-ravi', level: 'read', projects: ['app', 'site'] }])

    await open(LAPTOP)
    await click(document.querySelector<HTMLElement>('button[title="Say whose Laptop is"]'))
    await whose({ name: 'Asha', level: 'Off' }, popup('Whose is Laptop?'))
    await click(button('Save'))
    expect(sent('people.place').at(-1)).toEqual({ node: 'nod_mac', device: LAPTOP, whose: { name: 'Asha', level: 'off' } })

    await click(document.querySelector<HTMLElement>('button[aria-label="Remove Laptop…"]'))
    expect(sent('people.ends').at(-1)).toEqual({ node: 'nod_mac', change: { device: LAPTOP, remove: true } })
    expect(text(popup('Remove Laptop'))).toContain('It disconnects now, on Mac mini and on it.')
    await click(button('Remove', popup('Remove Laptop')))
    expect(sent('people.remove')).toEqual([{ node: 'nod_mac', device: LAPTOP }])
    expect([...sent('netEngine.remove'), ...sent('bridge.revoke')]).toEqual([])
  })

  it('shows what a person did there in the words of that computer, and asks it again only when it opens', async () => {
    const rule = (id: string) => ({ threadId: 'nod_mac:t1', threadName: 'Release notes', rule: { id, permissionKey: 'bash', action: 'command' as const, summary: `npm run ${id}`, grantedUnder: 'full' as const, active: true, createdAt: '' } })
    // Its clock is an hour behind.
    const now = Date.now() - 3_600_000
    activity = {
      now, since: 0, uncertain: 0, refused: 0, counts: [{ method: 'people.change', count: 1 }],
      entries: [{ at: now - 120_000, device: 'Laptop', method: 'pty.first_open', kind: 'change', outcome: 'ok', thread: { id: 'nod_mac:t1', name: 'Release notes' } }],
      reads: { calls: 3, bytes: 2048, hours: [] }, rules: [rule('build'), rule('test')]
    }
    view.people[1]!.devices.push({ ...view.people[1]!.devices[0]!, device: 'nod_ipad', name: 'iPad' })
    await pick()
    const timers = vi.spyOn(globalThis, 'setInterval')
    await click(document.querySelector<HTMLElement>('button[title="Ravi: level, projects and what they did on Mac mini"]'))
    const panel = () => document.querySelector<HTMLElement>('.pp-panel')!
    expect(text(panel())).toContain('Last 7 days: Changed who may do what on Mac mini (2.0 KiB read)')
    await click(button('Show', panel()))
    expect(text(panel())).toContain('2m agoOpened its first terminal on Mac mini in Release notes · Laptop')
    expect(text(panel())).not.toMatch(/\bhere\b|this computer/)
    expect(timers.mock.calls.filter(([, ms]) => ms === 10_000)).toEqual([])
    timers.mockRestore()

    await click([...panel().querySelectorAll('button')].filter((item) => text(item) === 'Clear')[1])
    expect(sent('people.clearRules')).toEqual([{ node: 'nod_mac', person: 'p-ravi', threadId: 'nod_mac:t1', ruleId: 'test' }])
    expect(text(panel())).toContain('npm run build')
    expect(text(panel())).not.toContain('npm run test')
    await click(button('Clear all', panel()))
    expect(sent('people.clearRules').at(-1)).toEqual({ node: 'nod_mac', person: 'p-ravi' })
    expect(text(panel())).not.toContain('Runs without asking')
    expect(sent('people.activity')).toEqual([{ node: 'nod_mac', person: 'p-ravi' }])

    // Somebody else's computer: its owner's devices are read, and nothing is cleared.
    view = { ...view, mayChange: false }
    await act(async () => lists('d2'))
    await flush()
    await click(document.querySelector<HTMLElement>('button[title="What its owner’s devices did on Mac mini"]'))
    await click(button('Show', panel()))
    expect(text(panel())).toContain('npm run build')
    expect(['Clear', 'Clear all'].filter((label) => button(label, panel()))).toEqual([])
  })

  const OTHER = { device: 'nod_ipad', name: 'Studio', kind: 'computer', direction: 'both', online: true } as const
  it.each<[string, () => void, string, string]>([
    ['Read-only', () => void view.people[0]!.devices.push({ ...OTHER, direction: 'out' }), 'PC will lose Full on Mac mini', 'Only Mac mini itself can give it back.'],
    ['Full', () => void view.people[0]!.devices.push({ ...OTHER }), 'PC will no longer be yours on Mac mini', 'Only Mac mini itself or another of your computers can give it back.']
  ])('asks before it gives this computer itself to somebody else with %s', async (level, before, title, line) => {
    links = await told([device({ node: 'nod_pc', name: 'PC' }), device({ node: LAPTOP, name: 'Laptop' })])
    before()
    // The first of a few devices is open already.
    await pick()
    await click(document.querySelector<HTMLElement>('button[title="Say whose PC is"]'))
    await whose({ name: 'Asha', level }, popup('Whose is PC?'))
    await click(button('Save', popup('Whose is PC?')))
    const question = () => [...document.querySelectorAll('[role="dialog"]')].find((item) => text(item).includes(title))
    expect(text(question())).toContain(line)
    await click(button('Cancel', question()))
    expect(question()).toBeUndefined()
    expect(sent('people.place')).toEqual([])

    await click(button('Save', popup('Whose is PC?')))
    dismissToastByKey('devices-change')
    await click(button('Save', question()))
    expect(sent('people.place')).toEqual([{ node: 'nod_mac', device: 'nod_pc', whose: expect.objectContaining({ name: 'Asha' }), confirmed: true }])
    expect(isToastShown('devices-change')).toBe(true)
  })

  it('asks before it removes this computer itself', async () => {
    links = await told([device({ node: 'nod_pc', name: 'PC' })])
    await pick()
    const question = () => [...document.querySelectorAll('[role="dialog"]')].find((item) => text(item).includes('PC will lose Full on Mac mini'))
    for (const answer of ['Cancel', 'Remove']) {
      await click(document.querySelector<HTMLElement>('button[aria-label="Remove PC…"]'))
      await click(button('Remove', popup('Remove PC')))
      expect(sent('people.remove')).toEqual([])
      expect(text(question())).toContain('Only Mac mini itself can give it back.')
      await click(button(answer, question()))
    }
    expect(sent('people.remove')).toEqual([{ node: 'nod_mac', device: 'nod_pc', confirmed: true }])
  })

  it('lets in a device that computer only uses, where its owner may', async () => {
    links = await told([device({ node: LAPTOP, name: 'Laptop', direction: 'out', access: { there: { kind: 'level', level: 'full', isMe: true, raise: [], ask: { state: 'none' } }, here: { level: 'off', change: 'now' } } })])
    await pick()
    await open(LAPTOP)
    expect(text(document.querySelector('.dp-side.here'))).toContain('Doesn’t use it')
    await click(button('Let it'))
    expect(sent('people.let')).toEqual([{ node: 'nod_mac', device: LAPTOP }])
    expect(sent('netEngine.access.let')).toEqual([])
    view = { ...view, mayChange: false }
    await act(async () => lists('d2'))
    await flush()
    expect(button('Let it')).toBeUndefined()
  })

  it.each<[string, () => void, string, string]>([
    ['its owner alone changes it', () => { view = { ...view, mayChange: false }; lists('d2') }, 'Only its owner changes this.', 'Owner'],
    ['it is out of reach', () => takeComputerStatus({ node: 'nod_mac', status: { ...ONLINE, kind: 'offline', revision: 2 } } as never), 'Mac mini is offline.', 'Mine']
  ])('shows the people and changes nothing while %s', async (_what, before, line, owner) => {
    await pick()
    await act(async () => before())
    await flush()
    expect(text(remote())).toContain(`You’re looking at Mac mini, not this computer. ${line}`)
    expect(text(remote())).toContain('Ravi')
    // Whose the first row is: not mine on a computer that belongs to somebody else.
    expect(text(remote()!.querySelector('.pp-who'))).toBe(owner)
    expect(mine()).toBeUndefined()
    await click(document.querySelector<HTMLElement>('button[title^="Ravi: "]'))
    expect(tick('Site', remote()!)?.disabled).toBe(true)
    expect(button('Remove Ravi…')).toBeUndefined()
    await open(LAPTOP)
    expect(document.querySelector('button[title="Say whose Laptop is"]')).toBeNull()
    expect(text(document.querySelector('.dp-side.here'))).toContain('WhoseRavi')
    expect(document.querySelector('button[aria-label="Remove Laptop…"]')).toBeNull()
  })
})

describe('a device of another computer, as that computer shows it', () => {
  const RELAY = 'relay://r1.example:443'
  const level = (kind: 'level' | 'offline' = 'level'): AccessThere =>
    kind === 'offline' ? { kind, last: 'full', ask: { state: 'none' } } : { kind, level: 'read', isMe: false, raise: ['full'], ask: { state: 'none' } }
  const here = { level: 'full', change: 'now' } as const
  const pairing = (fields: Partial<NetEngineDevice>): NetEngineDevice => device({ node: LAPTOP, name: 'Laptop', access: { there: level(), here }, ...fields })

  /** `device` on the page of the computer that has it, then on this one's page of that computer. */
  const both = async (one: NetEngineDevice, row: Partial<PeerRow> = {}) => {
    const drawn = () => {
      const texts = (selector: string) => [...document.querySelectorAll(selector)].map((item) => (item.textContent ?? '').replace(/on Mac mini/g, 'here').replace(/Mac mini|[Tt]his computer/g, 'it'))
      return {
        needs: texts('.dp-issue p'),
        people: texts('.pp li'),
        between: [...texts('.dp-mid .dp-slot'), ...texts('.dp-lane'), ...texts('.dp-fix b, .dp-fix p')],
        there: texts('.dp-side.there .dp-who'),
        here: texts('.dp-side.here')
      }
    }
    const placed = { ...view, unplaced: [], people: [{ ...view.people[0]!, devices: [] }, view.people[1]!] }
    useUpdateStore.setState({ currentVersion: '0.1.5' })
    daemon(status([one]), { 'people.list': () => placed, 'bridge.nodes': () => ({ nodes: rowsOf([one], row) }) })
    ;(window.mousse as { platform: string }).platform = process.platform
    await mount(createElement(EngineDevicesSection))
    await flush()
    const near = drawn()
    unmount()

    view = placed
    links = { ...(await told([one], row)), about: { version: '0.1.5', platform: process.platform } }
    thisOne()
    await pick()
    return { near, far: drawn() }
  }

  const relayed: Partial<NetEngineDevice> = {
    route: 'relay', transport: 'relay', rttMs: 220, viaKind: 'own', viaDestination: RELAY, relay: { allowed: [RELAY], kinds: { [RELAY]: 'own' } },
    addresses: ['tcp://192.168.1.20:47100', 'tcp://100.101.7.2:47100'], directMisses: [{ kind: 'quic', why: 'timeout', at: Date.now() }],
    routeChoice: { checks: [{ key: 'tcp://192.168.1.20:47100', failed: true }, { key: 'tcp://100.101.7.2:47100', ms: 12 }] }
  }

  it.each<[string, NetEngineDevice, Partial<PeerRow>?]>([
    ['with several ways to it, one broken and one slow', pairing(relayed)],
    ['that it can’t reach', pairing({ state: 'connecting', unreachable: 'out', online: false, addresses: ['tcp://100.101.7.2:47100'], access: { there: level('offline'), here } })],
    ['that is away', pairing({ state: 'offline', online: false, access: { there: level('offline'), here } }), { lastSeenAt: Date.now() - 7_200_000 }],
    ['with every way off', pairing({ state: 'offline', online: false, direction: 'in', waysOff: ['lan', 'relay'] })],
    ['that was removed there', pairing({ state: 'offline', online: false, notAccepted: true })],
    ['that is older', pairing({}), { version: '0.1.4', olderThanThis: true }],
    ['that is a phone', pairing({ deviceKind: 'phone', direction: 'in', access: { here } }), { platform: 'ios' }]
  ])('%s: the same is said of it', async (_, one, row) => {
    const { near, far } = await both(one, row)
    expect(far).toEqual(near)
    expect(near.between.join()).not.toBe('')
    expect(near.here.join()).toContain('Ravi')
  })

  it('offers only what can be done from here, and opening a way asks nobody anything', async () => {
    await both(pairing(relayed))
    const asked = ['netEngine.status', 'people.list', 'devices.read'].map((method) => sent(method).length)
    await click(document.querySelector<HTMLElement>('[data-way="tailnet"] .dp-lane'))
    expect(text(popup('Tailscale'))).toBe('It runs through your Tailscale network.Use this oneTurn off')
    expect(['Add a way', 'Update', 'Add a device', 'Ask for Full'].filter((label) => button(label))).toEqual([])
    expect(['netEngine.status', 'people.list', 'devices.read'].map((method) => sent(method).length)).toEqual(asked)
  })

  const labels = (label: string) => [...(popup(label)?.querySelectorAll('button') ?? [])].map(text)
  const lane = (way: string) => click(document.querySelector<HTMLElement>(`[data-way="${way}"] .dp-lane`))
  /** Mac mini's page with `one` on it, as its owner or as somebody else sees it. */
  const shown = async (one: NetEngineDevice, change: (view: PeopleView) => PeopleView = (view) => view) => {
    unmount()
    view = change(people())
    links = await told([one])
    thisOne()
    await pick()
    // The first of a few devices is open already.
    if (!document.querySelector(`.dp-pill.selected[data-device-node="${one.node}"]`)) await open(one.node)
  }

  it('changes a way on that computer by its kind, and asks this computer nothing', async () => {
    await shown(pairing({ ...relayed, routeChoice: { ...relayed.routeChoice!, preferred: 'tcp://100.101.7.2:47100' } }))
    await lane('tailnet')
    await click(button('Use this one'))
    await click(button('Pick for me'))
    await lane('lan')
    await click(button('Try again'))
    await lane('tailnet')
    await click(button('Turn off'))
    const asked = { node: 'nod_mac', device: LAPTOP }
    expect(sent('devices.way')).toEqual([
      { ...asked, do: 'use', way: 'tailnet' },
      { ...asked, do: 'automatic' },
      { ...asked, do: 'retry' },
      { ...asked, do: 'off', way: 'tailnet' }
    ])
    expect(isToastShown('devices-change')).toBe(true)
    expect(['netEngine.way.set', 'netEngine.route.choose', 'netEngine.retry'].flatMap(sent)).toEqual([])
  })

  it('offers no way that computer can’t pick, and leaves a pairing to whoever sits there', async () => {
    await shown(pairing({ route: 'relay', viaDestination: RELAY, relay: { allowed: [RELAY] }, inbound: { ways: ['tailnet'] } }))
    await lane('tailnet')
    expect(labels('Tailscale')).toEqual(['Turn off'])
    await shown(pairing({ state: 'finishing', online: false, unfinished: true, linkValid: true } as Partial<NetEngineDevice>))
    expect(text(document.querySelector('.dp-fix'))).toContain('Pairing didn’t finish')
    expect(button('Try again')).toBeUndefined()
  })

  it('lists only what was turned off there to bring back', async () => {
    await shown(pairing({ route: 'relay', viaDestination: RELAY, relay: { allowed: [RELAY] }, waysOff: ['tailnet'] }))
    await click(button('Add a way'))
    expect([...popup('Add a way')!.querySelectorAll('.dp-option')].map(text)).toEqual(['TailscaleTurn back on'])
    await click(document.querySelector<HTMLElement>('.dp-option'))
    expect(sent('devices.way')).toEqual([{ node: 'nod_mac', device: LAPTOP, do: 'on', way: 'tailnet' }])
  })

  it('offers nothing that would cut a device off from afar, and nothing at all to somebody else', async () => {
    // The last way that works.
    await shown(pairing({ ...relayed, addresses: [], direction: 'in', inbound: { ways: ['relay'], route: 'relay' }, routeChoice: undefined }))
    await lane('relay')
    expect(labels('Your own relay')).toEqual([])
    // This computer itself: chosen from here, never turned off.
    const itself = (device: string) => (view: PeopleView): PeopleView => ({ ...view, people: [{ ...view.people[0]!, devices: [{ ...view.people[0]!.devices[0]!, device }] }] })
    await shown(pairing(relayed), itself(LAPTOP))
    await lane('tailnet')
    expect(labels('Tailscale')).toEqual(['Use this one'])
    await shown(pairing(relayed), (view) => ({ ...view, mayChange: false }))
    await lane('tailnet')
    expect(labels('Tailscale')).toEqual([])
    await shown(pairing({ state: 'offline', online: false, direction: 'in', waysOff: ['lan'] }), (view) => ({ ...view, mayChange: false }))
    expect(button('Add a way')).toBeUndefined()
  })
})
