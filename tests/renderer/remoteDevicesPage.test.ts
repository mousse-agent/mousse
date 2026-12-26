// @vitest-environment jsdom
/**
 * Settings → Devices of another computer, picked in the page's own "Applying settings for": the picker
 * lists the ones whose lists said that they have this page; every question and change goes to the picked computer, never
 * to this one; and a device is shown as on that computer's own page, less what can't be done from here. The page is
 * mounted as a person uses it, with only the daemon stubbed; both on real daemons is `modesOnServices.test.ts`.
 */
import { act, createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DevicesHost } from '../../src/mms/bridge/routed/devicesHost'
import type { PeerRow } from '../../src/mms/bridge/peers'
import type { NodeId } from '../../src/shared/net'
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
    net: { openedRuntime: () => ({ devices: { of: () => ({ level: 'full' }) } }) }
  } as never).read('nod_pc' as NodeId)

let view: AccessView
let links: RemoteDevicesView
let page: ReturnType<typeof daemon>
const lists = (devices: string) =>
  useComputerProjectsStore.setState({
    lists: Object.fromEntries(['nod_mac', 'nod_old', 'nod_read'].map((node) => [node, { node, kind: 'ready', revision: 1, live: true, ...(node === 'nod_old' ? {} : { devices }) }])) as never
  })
const thisOne = () => {
  const there = () => view
  page = daemon({ devices: COMPUTERS }, {
    'deviceAccess.list': (params) => (params.node ? view : { devices: [], tickable: [] }),
    'devices.read': () => links,
    'deviceAccess.set': there,
    'deviceAccess.remove': there,
    'bridge.nodes': () => ({ nodes: COMPUTERS.map(({ node, name }) => ({ node, name, self: false, revoked: false, caps: ['read'], kind: 'computer', state: 'open', source: 'engine', computerStatus: ONLINE })) })
  })
  // What each computer's lists said: Old PC's don't name this page (older Mousse).
  lists('d1')
}

beforeEach(async () => {
  view = modes()
  const mode = (level: 'off' | 'read') => ({ access: { here: { level, change: 'now' as const } } })
  links = await told([device({ node: LAPTOP, name: 'Laptop', ...mode('read') }), device({ node: 'nod_tab', name: 'Tablet', deviceKind: 'phone', online: false, ...mode('off') })])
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
    await click(button('Save', here()))
    expect(sent('deviceAccess.set')).toEqual([{ node: 'nod_mac', device: 'nod_tab', level: 'full' }])

    await open(LAPTOP)
    await click(tick('Site', here()))
    expect(sent('deviceAccess.ends').at(-1)).toEqual({ node: 'nod_mac', device: LAPTOP, level: 'read', projects: ['app', 'site'] })
    await click(button('Save', here()))
    expect(sent('deviceAccess.set').at(-1)).toEqual({ node: 'nod_mac', device: LAPTOP, level: 'read', projects: ['app', 'site'] })

    await click(document.querySelector<HTMLElement>('button[aria-label="Remove Laptop…"]'))
    expect(sent('deviceAccess.ends').at(-1)).toEqual({ node: 'nod_mac', device: LAPTOP, remove: true })
    expect(text(popup('Remove Laptop'))).toContain('It disconnects now, on Mac mini and on it.')
    await click(button('Remove', popup('Remove Laptop')))
    expect(sent('deviceAccess.remove')).toEqual([{ node: 'nod_mac', device: LAPTOP }])
    expect([...sent('netEngine.remove'), ...sent('bridge.revoke')]).toEqual([])
  })

  it.each<[string, () => void, string, string]>([
    ['Read-only', () => undefined, 'Read-only', 'Only Mac mini itself can give it back.'],
    ['Off, with another computer that has Full there', () => void view.devices.push(row('nod_pad', 'Studio')), 'Off', 'Only Mac mini itself or another computer with Full there can give it back.']
  ])('asks before it lowers this computer itself to %s, and offers no Undo for it', async (_what, before, mode, line) => {
    links = await told([device({ node: 'nod_pc', name: 'PC' }), device({ node: LAPTOP, name: 'Laptop' })])
    before()
    // The first of a few devices is open already.
    await pick()
    const press = async () => {
      await click(choice(mode, here()))
      if (mode !== 'Off') await click(button('Save', here()))
    }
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
    await click(button('Save', here()))
    expect(sent('deviceAccess.set')).toEqual([{ node: 'nod_mac', device: LAPTOP, level: 'full' }])
    expect(sent('netEngine.access.let')).toEqual([])
  })

  it('shows what was done there from the device that is open', async () => {
    await pick()
    await open(LAPTOP)
    await click(button('About Laptop'))
    expect(sent('deviceAccess.activity')).toEqual([{ node: 'nod_mac', device: LAPTOP }])
    expect(text(popup('About Laptop'))).toContain('on Mac mini')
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
    expect(text(popup('Tailscale'))).toBe('It runs through your Tailscale network.')
    expect(popup('Tailscale')!.querySelectorAll('button')).toHaveLength(0)
    expect(['Add a way', 'Update', 'Add a device', 'Ask for Full'].filter((label) => button(label))).toEqual([])
    expect(['netEngine.status', 'deviceAccess.list', 'devices.read'].map((method) => sent(method).length)).toEqual(asked)
  })
})
