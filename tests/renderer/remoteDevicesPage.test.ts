// @vitest-environment jsdom
/**
 * Settings → Devices of another computer, picked in the page's own "Applying settings for": the picker
 * lists the ones whose lists said that they have this page; every question and change goes to the picked computer, never
 * to this one; and a device is shown as on that computer's own page, less what can't be done from here. The page is
 * mounted as a person uses it, with only the daemon stubbed; both on real daemons is `modesOnServices.test.ts`.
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
import type { AccessRow, AccessView } from '../../src/shared/access'
import { button, choice, click, daemon, device, flush, mount, text, tick, unmount } from './devicesHarness'

const { DevicesSettings } = await import('../../src/renderer/components/netEngine/DevicesSettings')
const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { takeComputerStatus, useComputersStore } = await import('../../src/renderer/lib/computers')
const { useComputerProjectsStore } = await import('../../src/renderer/lib/computerProjects')
const { dismissToastByKey, isToastShown } = await import('../../src/renderer/components/ui/Toast')
const { useUpdateStore } = await import('../../src/renderer/stores/updateStore')

const ONLINE = { kind: 'online', since: 0, revision: 1, links: { out: 'ready', in: true }, facts: { calls: true, accepted: true } }
const COMPUTERS = [device({ node: 'nod_mac', name: 'Mac mini' }), device({ node: 'nod_old', name: 'Old PC' }), device({ node: 'nod_read', name: 'Reading room' })]
COMPUTERS[2]!.access.there = { kind: 'level', level: 'read', raise: ['full'], ask: { state: 'none' } }

const LAPTOP = 'nod_laptop' as NodeId
const row = (device: string, name: string, more: Partial<AccessRow> = {}): AccessRow => ({ device, name, kind: 'computer', direction: 'both', online: true, level: 'full', projects: null, ...more })
/** What the devices of Mac mini may do there. This computer has Full. */
const modes = (): AccessView => ({
  devices: [
    row('nod_pc', 'PC', { caller: true }),
    row(LAPTOP, 'Laptop', { level: 'read', projects: ['app'] }),
    row('nod_tab', 'Tablet', { kind: 'phone', direction: 'in', online: false, level: 'off', fresh: true })
  ],
  tickable: [{ id: 'app', name: 'App' }, { id: 'site', name: 'Site' }]
})

/** `devices` as Mac mini has them, and as it tells this computer of them. */
const status = (devices: NetEngineDevice[], waiting: Partial<NetEngineStatus> = {}): NetEngineStatus =>
  ({
    enabled: true, on: true, helper: { state: 'running' }, approvals: [], devices,
    reach: { lan: true, tailnet: true, public: [], tunnels: [], port: 47100 },
    relays: { available: true, list: [{ id: 'r', endpoint: 'r1.example:443', state: 'registered', callers: 1 }] },
    ...waiting
  }) as unknown as NetEngineStatus
const rowsOf = (devices: NetEngineDevice[], more: Partial<PeerRow>): PeerRow[] =>
  devices.map(({ node, name, deviceKind, online }) => ({
    node: node as NodeId, name, caps: [], kind: deviceKind ?? 'computer', self: false, keeper: false, connection: 'connected', routeHeld: false,
    revoked: false, state: online ? 'open' : 'closed', source: 'engine', version: '0.1.5', platform: 'linux', ...more
  }) as unknown as PeerRow)
const told = (devices: NetEngineDevice[], more: Partial<PeerRow> = {}, waiting: Partial<NetEngineStatus> = {}): Promise<RemoteDevicesView> =>
  new DevicesHost({
    peers: { nodes: async () => ({ nodes: rowsOf(devices, more) }) },
    netEngine: { on: () => true, status: () => status(devices, waiting), endpointOf: (node: string) => `key of ${node}`, isEngine: () => false },
    deviceAccess: { mayChange: () => true }
  } as never).read('nod_pc' as NodeId)

let view: AccessView
let links: RemoteDevicesView
let page: ReturnType<typeof daemon>
let activity: DeviceActivity | undefined
/** What a change there would stop. */
let stops: object
/** What Mac mini refuses. */
let failing: Partial<Record<'devices.read' | 'devices.answer' | 'devices.updateStatus', () => Promise<unknown>>>
const refusal = (code: string, message = code) => () => Promise.reject(Object.assign(new Error(message), { code }))
const lists = (devices: string) =>
  useComputerProjectsStore.setState({
    lists: Object.fromEntries(['nod_mac', 'nod_old', 'nod_read'].map((node) => [node, { node, kind: 'ready', revision: 1, live: true, ...(node === 'nod_old' ? {} : { devices }) }])) as never
  })
const thisOne = () => {
  const there = () => view
  page = daemon({ devices: COMPUTERS }, {
    'deviceAccess.list': (params) => (params.node ? view : { devices: [], tickable: [] }),
    'devices.read': () => failing['devices.read']?.() ?? links,
    'deviceAccess.set': there,
    'deviceAccess.ends': () => stops,
    'deviceAccess.remove': there,
    'deviceAccess.activity': () => activity ?? Promise.reject(new Error('offline')),
    'deviceAccess.clearRules': ({ ruleId }) => ({ removed: 1, rules: ruleId ? activity!.rules.filter(({ rule }) => rule.id !== ruleId) : [] }),
    'devices.way': () => ({ ok: true }),
    'devices.answer': () => failing['devices.answer']?.() ?? { ok: true },
    'devices.ask': () => ({ ok: true }),
    'devices.update': (params) => ({ job: 'job-1', runningTurns: 2, phase: params.do === 'install' ? 'countdown' : params.do === 'cancel' ? 'cancelled' : 'preparing' }),
    'devices.updateStatus': ({ job }) => failing['devices.updateStatus']?.() ?? (job ? { job, runningTurns: 2, phase: 'ready' } : { ok: true }),
    'bridge.nodes': () => ({ nodes: COMPUTERS.map(({ node, name }) => ({ node, name, self: false, revoked: false, caps: ['read'], kind: 'computer', state: 'open', source: 'engine', computerStatus: ONLINE })) })
  })
  // What each computer's lists said: Old PC's don't name this page (older Mousse).
  lists('d1')
}

beforeEach(async () => {
  view = modes()
  stops = {}
  const mode = (level: 'off' | 'read') => ({ access: { here: { level, change: 'now' as const } } })
  links = await told([device({ node: LAPTOP, name: 'Laptop', ...mode('read') }), device({ node: 'nod_tab', name: 'Tablet', deviceKind: 'phone', online: false, ...mode('off') })])
  activity = undefined
  failing = {}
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
const remote = () => document.querySelector('[data-remote-devices="nod_mac"]')
const here = () => document.querySelector<HTMLElement>('.dp-side.here')!
const popup = (label: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`)

describe('Settings → Devices of another computer', () => {
  it('is offered only where this computer has Full', async () => {
    await mount(createElement(DevicesSettings))
    await openPicker()
    const names = options().map((option) => text(option))
    expect(names.some((name) => name.startsWith('Mac mini'))).toBe(true)
    expect(names.find((name) => name.startsWith('Old PC'))).toContain('needs update')
    expect(names.some((name) => name.startsWith('Reading room'))).toBe(false)
  })

  it('picks, changes and removes on that computer', async () => {
    await pick()
    await open('nod_tab')
    expect([...here().querySelectorAll('[aria-checked="true"]')]).toEqual([])
    await click(choice('Full', here()))
    expect(sent('deviceAccess.set')).toEqual([{ node: 'nod_mac', device: 'nod_tab', level: 'full' }])

    await open(LAPTOP)
    await click(tick('Site', here()))
    expect(sent('deviceAccess.ends').at(-1)).toEqual({ node: 'nod_mac', device: LAPTOP, level: 'read', projects: ['app', 'site'] })
    expect(sent('deviceAccess.set').at(-1)).toEqual({ node: 'nod_mac', device: LAPTOP, level: 'read', projects: ['app', 'site'] })

    await click(document.querySelector<HTMLElement>('button[aria-label="Remove Laptop…"]'))
    expect(sent('deviceAccess.ends').at(-1)).toEqual({ node: 'nod_mac', device: LAPTOP, remove: true })
    expect(text(popup('Remove Laptop'))).toContain('It disconnects now, on Mac mini and on it.')
    await click(button('Remove', popup('Remove Laptop')))
    expect(sent('deviceAccess.remove')).toEqual([{ node: 'nod_mac', device: LAPTOP }])
    expect([...sent('netEngine.remove'), ...sent('bridge.revoke')]).toEqual([])
  })

  it.each<[string, Partial<NetEngineDevice>, string[]]>([
    ['is paired there by hand', {}, ['Remove Laptop…']],
    ['its Mousse ID brought', { fromAccount: true }, []],
    ['is on its Mousse ID and paired by hand', { onAccount: true }, []]
  ])('offers Remove for a device that %s only when it may take it off', async (_what, fields, offered) => {
    links = await told([device({ node: LAPTOP, name: 'Laptop', ...fields })])
    await pick()
    await open(LAPTOP)
    expect([...document.querySelectorAll('button')].map((item) => item.getAttribute('aria-label') ?? '').filter((label) => /^(Remove|Unlink) /.test(label))).toEqual(offered)
  })

  it('shows what was done there from a device in the words of that computer, and asks it again only when it opens', async () => {
    const rule = (id: string) => ({ threadId: 'nod_mac:t1', threadName: 'Release notes', rule: { id, permissionKey: 'bash', action: 'command' as const, summary: `npm run ${id}`, grantedUnder: 'full' as const, active: true, createdAt: '' } })
    // Its clock is an hour behind.
    const now = Date.now() - 3_600_000
    activity = {
      now, since: 0, uncertain: 0, refused: 0, counts: [{ method: 'deviceAccess.set', count: 1 }],
      entries: [{ at: now - 120_000, method: 'pty.first_open', kind: 'change', outcome: 'ok', thread: { id: 'nod_mac:t1', name: 'Release notes' } }],
      reads: { calls: 3, bytes: 2048, hours: [] }, rules: [rule('build'), rule('test')]
    }
    await pick()
    await open(LAPTOP)
    const timers = vi.spyOn(globalThis, 'setInterval')
    await click(button('About Laptop'))
    const panel = () => popup('About Laptop')!
    expect(text(panel())).toContain('Last 7 days: Changed what a device may do on Mac mini (2.0 KiB read)')
    await click(button('Show', panel()))
    expect(text(panel())).toContain('2m agoOpened its first terminal on Mac mini in Release notes')
    expect(text(panel())).not.toMatch(/\bhere\b|this computer/)
    expect(timers.mock.calls.filter(([, ms]) => ms === 10_000)).toEqual([])
    timers.mockRestore()

    await click([...panel().querySelectorAll('button')].filter((item) => text(item) === 'Clear')[1])
    const asked = { node: 'nod_mac', device: LAPTOP }
    expect(sent('deviceAccess.clearRules')).toEqual([{ ...asked, threadId: 'nod_mac:t1', ruleId: 'test' }])
    expect(text(panel())).toContain('npm run build')
    expect(text(panel())).not.toContain('npm run test')
    await click(button('Clear all', panel()))
    expect(sent('deviceAccess.clearRules').at(-1)).toEqual(asked)
    expect(text(panel())).not.toContain('Runs without asking')
    expect(sent('deviceAccess.activity')).toEqual([asked])
  })

  it.each<[string, () => void, string, string]>([
    ['Read-only', () => undefined, 'Read-only', 'Only Mac mini itself can give it back.'],
    ['Off, with another computer that has Full there', () => void view.devices.push(row('nod_pad', 'Studio')), 'Off', 'Only Mac mini itself or another computer with Full there can give it back.']
  ])('asks before it lowers this computer itself to %s, and offers no Undo for it', async (_what, before, mode, line) => {
    links = await told([device({ node: 'nod_pc', name: 'PC' }), device({ node: LAPTOP, name: 'Laptop' })])
    before()
    // The first of a few devices is open already.
    await pick()
    const press = () => click(choice(mode, here()))
    const question = () => [...document.querySelectorAll('[role="dialog"]')].find((item) => text(item).includes('PC will lose Full on Mac mini'))
    await press()
    expect(text(question())).toContain(line)
    await click(button('Cancel', question()))
    expect(question()).toBeUndefined()
    expect(sent('deviceAccess.set')).toEqual([])

    await press()
    dismissToastByKey('devices-change')
    await click(button('Save', question()))
    expect(sent('deviceAccess.set')).toEqual([{ node: 'nod_mac', device: 'nod_pc', level: mode === 'Off' ? 'off' : 'read', ...(mode === 'Off' ? {} : { projects: null }), confirmed: true }])
    expect(isToastShown('devices-change')).toBe(true)
    expect(button('Undo')).toBeUndefined()
  })

  it('asks once when lowering this computer itself also stops work, and says both', async () => {
    links = await told([device({ node: 'nod_pc', name: 'PC' }), device({ node: LAPTOP, name: 'Laptop' })])
    stops = { turns: 2 }
    await pick()
    await click(choice('Off', here()))
    expect(button('Save', here())).toBeUndefined()
    expect(text(document.querySelector('[role="dialog"]'))).toContain('Stops 2 turns. Only Mac mini itself can give it back.')
  })

  it('asks before it removes this computer itself', async () => {
    links = await told([device({ node: 'nod_pc', name: 'PC' })])
    await pick()
    const question = () => [...document.querySelectorAll('[role="dialog"]')].find((item) => text(item).includes('PC will lose Full on Mac mini'))
    for (const answer of ['Cancel', 'Remove']) {
      await click(document.querySelector<HTMLElement>('button[aria-label="Remove PC…"]'))
      await click(button('Remove', popup('Remove PC')))
      expect(sent('deviceAccess.remove')).toEqual([])
      expect(text(question())).toContain('Only Mac mini itself can give it back.')
      await click(button(answer, question()))
    }
    expect(sent('deviceAccess.remove')).toEqual([{ node: 'nod_mac', device: 'nod_pc', confirmed: true }])
  })

  it('lets in a device that computer only uses, with the mode that is picked for it', async () => {
    links = await told([device({ node: LAPTOP, name: 'Laptop', direction: 'out', access: { there: { kind: 'level', level: 'full', raise: [], ask: { state: 'none' } }, here: { level: 'off', change: 'now', fresh: true } } })])
    view.devices[1] = row(LAPTOP, 'Laptop', { direction: 'out', level: 'off', fresh: true })
    await pick()
    await open(LAPTOP)
    expect(text(here())).toContain('Off until you pick one.')
    await click(choice('Full', here()))
    expect(sent('deviceAccess.set')).toEqual([{ node: 'nod_mac', device: LAPTOP, level: 'full' }])
    expect(sent('netEngine.access.let')).toEqual([])
  })

  it('goes back to this computer once this one no longer has Full there', async () => {
    await pick()
    expect(remote()).toBeTruthy()
    const lowered: NetEngineDevice = { ...COMPUTERS[0]!, access: { ...COMPUTERS[0]!.access, there: { kind: 'level', level: 'read', raise: ['full'], ask: { state: 'none' } } } }
    await page.change({ devices: [lowered, ...COMPUTERS.slice(1)] })
    await act(async () => useComputersStore.setState({ devices: useComputersStore.getState().devices.map((one) => (one.node === 'nod_mac' ? { ...one, there: lowered.access.there } : one)) }))
    await flush()
    expect(remote()).toBeNull()
  })

  it('shows the modes and changes nothing while it is out of reach', async () => {
    await pick()
    await open(LAPTOP)
    await act(async () => takeComputerStatus({ node: 'nod_mac', status: { ...ONLINE, kind: 'offline', revision: 2 } } as never))
    await flush()
    expect(text(remote())).toContain('You’re looking at Mac mini, not this computer. Mac mini is offline.')
    expect(choice('Read-only', here())!.getAttribute('aria-checked')).toBe('true')
    expect([...here().querySelectorAll<HTMLButtonElement>('[role="radio"]')].every((item) => item.disabled)).toBe(true)
    expect(tick('Site', here())!.disabled).toBe(true)
    expect(document.querySelector('button[aria-label="Remove Laptop…"]')).toBeNull()
  })
})

describe('a device of another computer, as that computer shows it', () => {
  const RELAY = 'relay://r1.example:443'
  const level = (kind: 'level' | 'offline' = 'level'): AccessThere =>
    kind === 'offline' ? { kind, last: 'full', ask: { state: 'none' } } : { kind, level: 'read', raise: ['full'], ask: { state: 'none' } }
  const reads = { level: 'read', change: 'now' } as const
  const pairing = (fields: Partial<NetEngineDevice>): NetEngineDevice => device({ node: LAPTOP, name: 'Laptop', access: { there: level(), here: reads }, ...fields })

  /** `device` on the page of the computer that has it, then on this one's page of that computer. */
  const both = async (one: NetEngineDevice, row: Partial<PeerRow> = {}) => {
    const drawn = () => {
      const texts = (selector: string) => [...document.querySelectorAll(selector)].map((item) => (item.textContent ?? '').replace(/on Mac mini/g, 'here').replace(/Mac mini|[Tt]his computer/g, 'it'))
      return {
        needs: texts('.dp-issue p'),
        rows: texts('.dp-row'),
        between: [...texts('.dp-mid .dp-slot'), ...texts('.dp-lane'), ...texts('.dp-fix b, .dp-fix p')],
        there: texts('.dp-side.there .dp-who'),
        marks: document.querySelectorAll('.dp-side.there [aria-label="On the Mousse ID"]').length,
        here: texts('.dp-side.here')
      }
    }
    // The one device of that page. It may read there, as `here` of the pairing says too.
    const only = { ...view, devices: [{ ...view.devices[1]!, kind: one.deviceKind ?? ('computer' as const), projects: null }] }
    useUpdateStore.setState({ currentVersion: '0.1.5' })
    daemon(status([one]), { 'deviceAccess.list': () => only, 'bridge.nodes': () => ({ nodes: rowsOf([one], row) }) })
    ;(window.mousse as { platform: string }).platform = process.platform
    await mount(createElement(EngineDevicesSection))
    await flush()
    const near = drawn()
    unmount()

    view = only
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
    ['that it can’t reach', pairing({ state: 'connecting', unreachable: 'out', online: false, addresses: ['tcp://100.101.7.2:47100'], access: { there: level('offline'), here: reads } })],
    ['that is away', pairing({ state: 'offline', online: false, access: { there: level('offline'), here: reads } }), { lastSeenAt: Date.now() - 7_200_000 }],
    ['with every way off', pairing({ state: 'offline', online: false, direction: 'in', waysOff: ['lan', 'relay'] })],
    ['that was removed there', pairing({ state: 'offline', online: false, notAccepted: true })],
    ['that is on the Mousse ID, paired by hand too', pairing({ onAccount: true })],
    ['that is older', pairing({}), { version: '0.1.4', olderThanThis: true }],
    ['that is a phone', pairing({ deviceKind: 'phone', direction: 'in', access: { here: reads } }), { platform: 'ios' }]
  ])('%s: the same is said of it', async (_, one, row) => {
    const { near, far } = await both(one, row)
    expect(far).toEqual(near)
    expect(near.between.join()).not.toBe('')
    expect(near.rows).toEqual(['Laptop'])
    expect(near.here.join()).toContain('Read-only')
  })

  it('offers only what can be done from here, and opening a way asks nobody anything', async () => {
    await both(pairing(relayed))
    const asked = ['netEngine.status', 'deviceAccess.list', 'devices.read'].map((method) => sent(method).length)
    await click(document.querySelector<HTMLElement>('[data-way="tailnet"] .dp-lane'))
    expect(text(popup('Tailscale'))).toBe('It runs through your Tailscale network.Use this oneTurn off')
    expect(['Add a way', 'Update', 'Add a device'].filter((label) => button(label))).toEqual([])
    expect(['netEngine.status', 'deviceAccess.list', 'devices.read'].map((method) => sent(method).length)).toEqual(asked)
  })

  const labels = (label: string) => [...(popup(label)?.querySelectorAll('button') ?? [])].map(text)
  const lane = (way: string) => click(document.querySelector<HTMLElement>(`[data-way="${way}"] .dp-lane`))
  /** Mac mini's page with `one` on it, where the devices of `callers` are this computer itself. */
  const shown = async (one: NetEngineDevice, ...callers: string[]) => {
    unmount()
    view = modes()
    for (const item of view.devices) if (callers.includes(item.device)) item.caller = true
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

  it('offers nothing that would cut a device off from afar, and no change while that computer is away', async () => {
    // The last way that works.
    await shown(pairing({ ...relayed, addresses: [], direction: 'in', inbound: { ways: ['relay'], route: 'relay' }, routeChoice: undefined }))
    await lane('relay')
    expect(labels('Your own relay')).toEqual([])
    // This computer itself: chosen from here, never turned off.
    await shown(pairing(relayed), LAPTOP)
    await lane('tailnet')
    expect(labels('Tailscale')).toEqual(['Use this one'])
    const away = async () => {
      await act(async () => takeComputerStatus({ node: 'nod_mac', status: { ...ONLINE, kind: 'offline', revision: 2 } } as never))
      await flush()
    }
    await shown(pairing(relayed))
    await away()
    await lane('tailnet')
    expect(labels('Tailscale').filter((label) => label !== 'Close')).toEqual([])
    await shown(pairing({ state: 'offline', online: false, direction: 'in', waysOff: ['lan'] }))
    await away()
    expect(button('Add a way')).toBeUndefined()
  })
})

describe('the requests that wait on another computer', () => {
  const PHONE = 'aa'.repeat(32)
  const laptop = device({ node: LAPTOP, name: 'Laptop', access: { there: { kind: 'level', level: 'read', raise: ['full'], ask: { state: 'none' } }, here: { level: 'read', change: 'now' } } })
  const waiting = {
    approvals: [
      { request: 'req_1', invitation: 'inv_1', name: 'Studio (Work)', device: 'a1b2c3d4', identity: 'bb'.repeat(32) },
      { kind: 'account', request: `account-${PHONE}-e1`, identity: PHONE, device: 'e5f6a7b8', name: 'Pixel', platform: 'android', endpoint: 'e1', since: 1 }
    ],
    // The other computers of its Mousse ID, which only its own page can let the phone in on too.
    account: { state: 'active', phones: [], computers: [{ endpoint: 'e2', name: 'Attic', device: 'c3' }] },
    accessAsks: [{ node: LAPTOP, request: 'run.1', name: 'Laptop', level: 'full' }]
  } as unknown as Partial<NetEngineStatus>
  const boxes = () => [...document.querySelectorAll<HTMLElement>('.dp-ask')]
  const box = (name: string) => boxes().find((item) => item.getAttribute('aria-label') === name)!
  const shown = async (asking: Partial<NetEngineStatus> = waiting) => {
    links = await told([laptop], {}, asking)
    await pick()
  }
  const idOf = (name: string) => links.asks.find((ask) => ask.name === name)!.request

  it('are shown with the question and the buttons of that computer’s own page', async () => {
    const words = () => boxes().map((item) => text(item).replace(/on Mac mini/g, 'here').replace(/Mac mini/g, 'this computer').replace('On the Mousse ID', 'On your Mousse ID'))
    daemon(status([laptop], waiting), { 'deviceAccess.list': () => view, 'bridge.nodes': () => ({ nodes: rowsOf([laptop], {}) }) })
    await mount(createElement(EngineDevicesSection))
    await flush()
    const near = words()
    unmount()
    thisOne()
    await shown()
    expect(near).toHaveLength(3)
    // Which other computers the phone may use is not answered from here.
    expect(near[1]).toContain('Also pair it withAttic')
    expect(words()).toEqual(near.map((item) => item.replace('Also pair it withAttic', '')))
    expect(text(box('Studio'))).toContain('Let Studio use Mac mini?Profile Work · ID a1b2 c3d4')
    expect(text(box('Pixel'))).toContain('ID e5f6 a7b8')
    expect(boxes().map(text).join()).not.toMatch(/this computer|\bhere\b/)
    expect(document.querySelector(`.dp-pill[data-device-node="${LAPTOP}"] [title="Needs an answer"]`)).toBeTruthy()
  })

  it('are answered there, by the request and the mode picked, and this computer is asked nothing', async () => {
    await shown()
    expect(button('Allow', box('Pixel'))!.disabled).toBe(true)
    await click(choice('Full', box('Pixel')))
    await click(button('Allow', box('Pixel')))
    await click(choice('Read-only', box('Studio')))
    await click(button('Allow', box('Studio')))
    await click(button('Don’t allow', box('Laptop')))
    expect(sent('devices.answer')).toEqual([
      { node: 'nod_mac', request: idOf('Pixel'), access: { level: 'full' } },
      { node: 'nod_mac', request: idOf('Studio'), access: { level: 'read', projects: null } },
      { node: 'nod_mac', request: idOf('Laptop') }
    ])
    expect(['netEngine.approve', 'netEngine.account.answer', 'netEngine.access.answer'].flatMap(sent)).toEqual([])
    expect(isToastShown('devices-change')).toBe(true)
  })

  it('say on the page why an answer came too late, as its box is gone by then', async () => {
    await shown()
    failing = { 'devices.answer': refusal('bad_request', 'That request has ended.') }
    links = { ...links, asks: links.asks.filter(({ name }) => name !== 'Studio') }
    await click(choice('Full', box('Studio')))
    await click(button('Allow', box('Studio')))
    expect(box('Studio')).toBeUndefined()
    expect([...document.querySelectorAll('[role="alert"]')].map(text)).toEqual(['That request has ended.'])
    failing = {}
    await click(button('Don’t allow', box('Laptop')))
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('go once that computer says this one may not see them, not when it can’t be asked', async () => {
    await shown()
    const readAgain = async (code: string) => {
      failing = { 'devices.read': refusal(code) }
      await act(async () => void window.dispatchEvent(new Event('focus')))
      await flush()
    }
    await readAgain('computer_offline')
    expect(boxes()).toHaveLength(3)
    await readAgain('computer_forbidden')
    expect(boxes()).toEqual([])
  })

  it('say which one is being let in, and take that back', async () => {
    const [invite] = waiting.approvals!
    await shown({ approvals: [{ ...invite!, kind: 'direct', state: 'away', decision: 'allowed' } as never] })
    expect(boxes()).toEqual([])
    expect(text(remote())).toContain('You let Studio in. It shows up as soon as it’s connected.')
    await click(button('Cancel'))
    expect(sent('devices.answer')).toEqual([{ node: 'nod_mac', request: idOf('Studio') }])
  })

  it('are not shown while that computer can’t be reached', async () => {
    await shown()
    await act(async () => takeComputerStatus({ node: 'nod_mac', status: { ...ONLINE, kind: 'offline', revision: 2 } } as never))
    await flush()
    expect(boxes()).toEqual([])
    expect(button('Ask for Full')).toBeUndefined()
  })

  it('are made there too: that computer asks its device for more, and takes it back', async () => {
    await shown({})
    await click(button('Ask for Full'))
    const asked = { node: 'nod_mac', device: LAPTOP }
    expect(sent('devices.ask')).toEqual([{ ...asked, level: 'full' }])
    unmount()
    links = await told([{ ...laptop, access: { ...laptop.access, there: { kind: 'level', level: 'read', raise: ['full'], ask: { state: 'waiting', level: 'full' } } } }])
    await pick()
    expect(text(remote())).toContain('Asked for Full. Someone has to say yes on Laptop.')
    await click(button('Cancel'))
    expect(sent('devices.ask').at(-1)).toEqual(asked)
    expect(['netEngine.access.ask', 'netEngine.access.cancel'].flatMap(sent)).toEqual([])
  })
})

describe('updating a device of another computer', () => {
  const BEHIND: Partial<PeerRow> = { version: '0.1.4', olderThanThis: true, update: { channel: 'stable', self: true, requests: true, rollback: '0.1.2' } }
  const laptop = (level: 'read' | 'full' = 'full') =>
    device({ node: LAPTOP, name: 'Laptop', access: { there: { kind: 'level', level, raise: [], ask: { state: 'none' } }, here: { level: 'read', change: 'now' } } })
  const shown = async (row: Partial<PeerRow> = BEHIND, more: Partial<RemoteDevicesView['devices'][number]> = {}, one = laptop()) => {
    const answer = await told([one], row)
    links = { ...answer, about: { version: '0.1.5', platform: 'linux' }, devices: answer.devices.map((item) => ({ ...item, ...more })) }
    await pick()
    await open(LAPTOP)
    await click(button('About Laptop'))
  }
  const about = () => popup('About Laptop')
  const offered = () => [...(about()?.querySelectorAll('button') ?? [])].map(text).filter((label) => /^(Update|Go back|Check again)/.test(label))
  const dialog = () => [...document.querySelectorAll('[role="dialog"]')].find((item) => /^(Update|Roll back) Laptop/.test(text(item)))
  const asked = { node: 'nod_mac', device: LAPTOP }
  /** The dialog asks how far it is about once a second. */
  const nextStatus = async () => {
    const before = sent('devices.updateStatus').length
    await vi.waitFor(() => expect(sent('devices.updateStatus').length).toBeGreaterThan(before), { timeout: 3_000 })
    await flush()
  }

  it('is asked of that computer without a version, and installed with the turns that were shown', async () => {
    await shown()
    expect(offered()).toEqual(['Update to 0.1.5'])
    await click(button('Update'))
    expect(text(dialog())).toContain('Update Laptop to 0.1.5?')
    expect(sent('devices.update')).toEqual([{ ...asked, do: 'update' }])
    await nextStatus()
    expect(text(dialog())).toContain('2 running turns on Laptop will stop.')
    expect(sent('devices.updateStatus')).toEqual([{ ...asked, job: 'job-1' }])
    await click(button('Install', dialog()))
    expect(sent('devices.update').at(-1)).toEqual({ ...asked, do: 'install', job: 'job-1', runningTurns: 2 })
    expect(sent('net.update.there')).toEqual([])
  })

  it('goes back to the version it kept, and closing before Install takes that back', async () => {
    await shown({ ...BEHIND, version: '0.1.5', olderThanThis: false })
    expect(offered()).toEqual(['Go back to 0.1.2'])
    await click(button('Go back to 0.1.2', about()))
    expect(text(dialog())).toContain('Roll back Laptop to 0.1.2?')
    await click(dialog()!.querySelector<HTMLElement>('button[aria-label="Close"]'))
    expect(sent('devices.update')).toEqual([{ ...asked, do: 'back' }, { ...asked, do: 'cancel', job: 'job-1' }])
  })

  it('says that it was cancelled there, also after an answer was missed', async () => {
    await shown()
    await click(button('Update'))
    await nextStatus()
    await click(button('Install', dialog()))
    failing = { 'devices.updateStatus': refusal('computer_offline') }
    await nextStatus()
    failing = { 'devices.updateStatus': async () => ({ job: 'job-1', runningTurns: 0, phase: 'cancelled', error: 'cancelled' }) }
    await vi.waitFor(() => expect(text(dialog())).toContain('Cancelled on Laptop.'), { timeout: 8_000 })
  }, 20_000)

  it('closes once this computer lost Full there', async () => {
    await shown()
    await click(button('Update'))
    expect(dialog()).toBeTruthy()
    failing = { 'devices.read': refusal('computer_forbidden') }
    await act(async () => void window.dispatchEvent(new Event('focus')))
    await flush()
    expect(dialog()).toBeUndefined()
  })

  it.each<[string, () => Promise<void>]>([
    ['this computer itself', () => shown(BEHIND, { caller: true })],
    ['one of the older network, which it may update over SSH', () => shown(BEHIND, { link: undefined, ways: undefined })],
    ['one it has only Read-only on', () => shown(BEHIND, {}, laptop('read'))],
    ['one that is offline', () => shown(BEHIND, {}, { ...laptop(), online: false, state: 'offline' })]
  ])('is not offered for %s', async (_what, open) => {
    await open()
    expect(about()).toBeTruthy()
    expect(offered()).toEqual([])
    expect(button('Update')).toBeUndefined()
    expect([...sent('devices.update'), ...sent('devices.updateStatus')]).toEqual([])
  })

  it('asks a device that takes no updates once by itself, and again by Check again', async () => {
    await shown({ ...BEHIND, update: { channel: 'stable', self: true } })
    expect(offered()).toEqual(['Check again'])
    expect(button('Update')).toBeUndefined()
    expect(sent('devices.updateStatus')).toEqual([asked])
    await click(button('Check again'))
    expect(sent('devices.updateStatus')).toEqual([asked, asked])
    expect(sent('net.update.there')).toEqual([])
  })
})
