// @vitest-environment jsdom
/**
 * Settings → Devices of another computer, picked in the page's own "Applying settings for": the picker lists the
 * other computers from what their lists already said (an older Mousse "needs update", one refusing this computer left
 * out until its lists come back) and asks them nothing; Full control there makes the page editable, anything else
 * view-only with one line saying why; a change holds its control (a spinner in place of its value) until that
 * computer's receipt; offline keeps the last values, disabled; lowering this computer's own access asks first; and a
 * device looks as it does on that computer's own page, less what can't be done from here. The page is mounted as a person uses it, with only the daemon stubbed; that computer's side is
 * `tests/net/bridge/routed/remoteDevices.test.ts`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteDevice, RemoteDevicesReceipt, RemoteDevicesView } from '../../src/shared/bridge/remoteDevices'
import { accessPreset } from '../../src/shared/net/accessPresets'
import type { NodeId } from '../../src/shared/net'
import type { DeviceAccess } from '../../src/shared/netEngine/deviceAccess'
import type { NetEngineDevice, NetEngineStatus } from '../../src/shared/netEngine/local'
import { DevicesHost, type DevicesHostPorts } from '../../src/mms/bridge/routed/devicesHost'
import type { PeerRow } from '../../src/mms/bridge/peers'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { DevicesSettings } = await import('../../src/renderer/components/netEngine/DevicesSettings')
const { EngineDevicesSection } = await import('../../src/renderer/components/netEngine/EngineDevicesSection')
const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
const { useUpdateStore } = await import('../../src/renderer/stores/updateStore')
const { useRemoteDevicesStore } = await import('../../src/renderer/lib/devicesComputer')
const { useComputerProjectsStore } = await import('../../src/renderer/lib/computerProjects')

let root: Root
let host: HTMLElement
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error('nothing to click')
  await act(async () => { (element as HTMLElement).click() })
  await flush()
}
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === label)
/** The select named `name`, and picking `label` in it. */
const select = (name: string) => document.querySelector<HTMLElement>(`[role="combobox"][aria-label="${name}"]`)
const choose = async (name: string, label: string) => {
  await click(select(name))
  await click(options().find((entry) => entry.textContent?.startsWith(label)))
}
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]

const ONLINE = { kind: 'online', since: 0, revision: 1, links: { out: 'ready', in: true }, facts: { calls: true, accepted: true } }
const computer = (node: string, name: string, extra: Record<string, unknown> = {}) =>
  ({ node, name, caps: ['read', 'chat', 'write', 'settings'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open', source: 'engine', computerStatus: ONLINE, ...extra })

const row = (device: string, name: string, policy: RemoteDevice['policy'], extra: Partial<RemoteDevice> = {}): RemoteDevice =>
  ({
    device, name, others: [], kind: 'computer', online: true, version: '0.1.5', platform: 'linux', policy, revision: `r-${JSON.stringify(policy)}`,
    link: { state: 'connected', online: true, access: { here: { level: 'full', change: 'now' } } },
    removable: true, ways: [], tried: 'lan', ...extra
  })
const full = { blocked: false, ...accessPreset('full').fields, bots: 'full' as const }
let view: RemoteDevicesView
/** The page's own computer, as its daemon answers it. */
let own: NetEngineStatus | undefined
let ownRows: PeerRow[] = []
let pendingWrite: { params: Record<string, unknown>; resolve: (receipt: RemoteDevicesReceipt) => void; reject: (error: unknown) => void } | undefined

const request = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
  switch (method) {
    case 'netEngine.status': return own ?? { enabled: false, on: false, helper: { state: 'off' }, devices: [], approvals: [] }
    case 'bridge.nodes': return { nodes: ownRows }
    case 'net.status': return { enabled: false, keystore: 'unlocked' }
    case 'net.transport.list': return { manifests: [], records: {}, settings: {} }
    case 'net.ssh.list': return { records: [] }
    case 'devices.read':
      return structuredClone(view)
    case 'devices.let':
    case 'devices.policy':
    case 'devices.bots':
      return await new Promise((resolve, reject) => { pendingWrite = { params: params!, resolve, reject } })
    default: return {}
  }
})

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  request.mockClear()
  pendingWrite = undefined
  own = undefined
  ownRows = []
  view = {
    v: 2,
    level: 'full',
    now: Date.now(),
    about: { version: '0.1.5', platform: 'linux' },
    devices: [row('nod_pc', 'PC', full, { caller: true }), row('nod_laptop', 'Laptop', full)],
    workOnThreads: { on: true, revision: 'w1' }
  }
  useRemoteDevicesStore.setState({ byNode: {} })
  // What each computer's lists said: Mac mini carries a Devices revision; Old PC's live lists carry none (older Mousse).
  setLists({ nod_mac: { node: 'nod_mac', kind: 'ready', revision: 1, live: true, devices: 'd1' }, nod_old: { node: 'nod_old', kind: 'ready', revision: 1, live: true } })
  useComputersStore.setState({
    ...NO_COMPUTERS,
    loaded: true,
    devices: [computer('nod_self', 'PC', { self: true }), computer('nod_mac', 'Mac mini'), computer('nod_old', 'Old PC')] as never,
    statuses: { nod_mac: ONLINE, nod_old: ONLINE } as never
  })
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request },
    app: { getInfo: async () => ({ deviceName: 'PC' }) },
    editorAsks: { list: async () => [], onChanged: () => () => undefined }
  }
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function setLists(lists: Record<string, unknown>) {
  useComputerProjectsStore.setState({ lists: lists as never })
}
const calls = (method: string) => request.mock.calls.filter(([name]) => name === method)
const openPicker = () => click(document.querySelector('[role="combobox"][aria-label="Computer"]'))
/** Shows the page, then picks `name` in "Applying settings for" and opens Laptop's detail. */
const pick = async (name: string) => {
  await act(async () => root.render(createElement(DevicesSettings)))
  await flush()
  await openPicker()
  await click(options().find((option) => option.textContent?.startsWith(name)))
  await click(document.querySelector('button[data-device-node="nod_laptop"]'))
}

describe('Settings → Devices of another computer', () => {
  it('checks a lost answer with the same request, and shows what is stored there now, not the old receipt', async () => {
    await pick('Mac mini')
    await choose('Access', 'Work on threads')
    const first = pendingWrite!
    await act(async () => first.reject(Object.assign(new Error('lost'), { code: 'outcome_uncertain' })))
    await flush()
    expect(document.body.textContent).toContain('May have happened')
    // Meanwhile Mac mini's own page set View and chat; the check replays the first receipt, which said Work on threads.
    view = { ...view, devices: [view.devices[0]!, { ...view.devices[1]!, policy: { ...full, ...accessPreset('view').fields }, revision: 'r-newer' }] }
    await click(button('Check'))
    expect(pendingWrite!.params.clientRequestId).toBe(first.params.clientRequestId)
    const replayed = { ...view.devices[1]!, policy: { ...full, ...accessPreset('work').fields }, revision: 'r-old' }
    await act(async () => pendingWrite!.resolve({ applied: true, device: replayed }))
    await flush()
    expect(document.body.textContent).not.toContain('May have happened')
    expect(select('Access')?.textContent).toBe('View and chat')
  })

  it('lets in a device that computer only used, at the access last chosen for it there', async () => {
    view = { ...view, devices: [view.devices[0]!, row('nod_laptop', 'Laptop', { ...full, ...accessPreset('view').fields }, {
      link: { state: 'connected', online: true, direction: 'out', access: { here: { level: 'none', change: 'now' } } }
    })] }
    await pick('Mac mini')
    await click(document.querySelector('[role="switch"][aria-label="Laptop can use Mac mini"]'))
    expect(calls('devices.policy')).toEqual([])
    expect(pendingWrite?.params).toMatchObject({ node: 'nod_mac', device: 'nod_laptop', access: accessPreset('view').fields, revision: view.devices[1]!.revision })
  })

  it('gives a device a bot of that computer, and only shows the ones this computer has there', async () => {
    const [ada, max] = ['Ada', 'Max'].map((name, i) => ({ botId: `bot_${i}`, name, look: { colour: 'teal', accessory: 'cap' } })) as [never, never]
    const [pc, laptop] = view.devices as [RemoteDevice, RemoteDevice]
    view = {
      ...view,
      bots: [ada, max],
      devices: [{ ...pc, bots: { on: ['bot_0', 'bot_1'], revision: 'b1' } }, { ...laptop, bots: { on: ['bot_0'], revision: 'b2' } }]
    }
    await pick('Mac mini')
    await click(document.querySelector('[aria-label="Bots Laptop can use: 1 of 2"]'))
    await click(document.querySelector('[role="switch"][aria-label="Laptop can use Max"]'))
    expect(pendingWrite?.params).toMatchObject({ node: 'nod_mac', device: 'nod_laptop', botIds: ['bot_0', 'bot_1'], revision: 'b2' })
    expect(calls('devices.bots')).toHaveLength(1)
    await act(async () => pendingWrite!.resolve({ applied: true }))
    await flush()

    await click(document.querySelector('button[data-device-node="nod_pc"]'))
    await click(document.querySelector('[aria-label="Bots PC can use: 2 of 2"]'))
    const own = [...document.querySelectorAll<HTMLButtonElement>('.dp-bots [role="switch"]'), button('All off')!]
    expect(own.map((item) => item.disabled)).toEqual([true, true, true])
    expect(calls('bots.forDevice.get')).toEqual([])
  })

  it("asks before lowering this computer's own access there, and sends nothing on Cancel", async () => {
    await pick('Mac mini')
    await click(document.querySelector('button[data-device-node="nod_pc"]'))
    await choose('Access', 'Work on threads')
    expect(document.body.textContent).toContain('PC will lose Full control on Mac mini')
    expect(document.body.textContent).toContain('Only Mac mini itself can give it back.')
    await click(button('Cancel'))
    expect(calls('devices.policy')).toHaveLength(0)

    await choose('Access', 'Work on threads')
    await click(button('Lower access'))
    expect(pendingWrite?.params).toMatchObject({ device: 'nod_pc', confirmed: true, change: accessPreset('work').fields })

    // Its threads still run there: that is asked next, and the answer goes with the yes already given.
    await act(async () => pendingWrite!.reject(Object.assign(new Error('running'), { code: 'work_running', details: { count: 2, runs: 'a b' } })))
    await flush()
    expect(document.body.textContent).toContain('PC is working on Mac mini')
    expect(document.body.textContent).toContain('2 threads from PC are still running with the access it had.')
    await click(button('Let them finish'))
    expect(pendingWrite?.params).toMatchObject({ device: 'nod_pc', confirmed: true, running: { then: 'finish', runs: 'a b' }, change: accessPreset('work').fields })
  })
})

describe('a device of another computer, as that computer shows it', () => {
  const HOUR = 3_600_000
  const RELAY = 'relay://r1.example:443'
  const there = (level: 'work' | 'none', kind: 'level' | 'offline' = 'level') =>
    (kind === 'offline' ? { kind, last: level, ask: { state: 'none' } } : { kind, level, lower: ['none'], raise: ['full'], ask: { state: 'none' } }) as DeviceAccess['there']
  const here = { level: 'work', change: 'now' } as const
  const pairing = (fields: Partial<NetEngineDevice>): NetEngineDevice => ({
    node: 'nod_laptop', name: 'Laptop', shortId: 'a1b2c3d4', state: 'connected', online: true, access: { there: there('work'), here }, ...fields
  })
  const work = { blocked: false, ...accessPreset('work').fields, bots: 'use' as const }

  /** `device` on the page of the computer that has it, then on this one's page of that computer. */
  const both = async (device: NetEngineDevice, row: Partial<PeerRow> = {}, caller = full) => {
    own = {
      enabled: true, on: true, helper: { state: 'running' }, approvals: [], workOnThreads: true, devices: [device],
      reach: { lan: true, tailnet: true, public: [], tunnels: [], port: 47100 },
      relays: { available: true, list: [{ id: 'r', endpoint: 'r1.example:443', state: 'registered', callers: 1 }] }
    } as NetEngineStatus
    ownRows = [{
      node: device.node as NodeId, name: device.name, caps: [], kind: device.deviceKind ?? 'computer', policy: work, self: false, keeper: false,
      connection: 'connected', routeHeld: false, revoked: false, state: device.online ? 'open' : 'closed', source: 'engine', version: '0.1.4', platform: 'linux', ...row
    }]
    const drawn = () => {
      const texts = (selector: string) => [...document.querySelectorAll(selector)].map((item) => (item.textContent ?? '').replace(/on Mac mini/g, 'here').replace(/Mac mini|[Tt]his computer/g, 'it'))
      return {
        needs: texts('.dp-issue p'),
        pills: texts('.dp-pill'),
        between: [...texts('.dp-mid .dp-slot'), ...texts('.dp-lane'), ...texts('.dp-fix b, .dp-fix p')],
        there: texts('.dp-side.there .dp-who'),
        here: texts('.dp-side.here')
      }
    }
    const others = useComputersStore.getState()
    useComputersStore.setState({ ...NO_COMPUTERS, loaded: true, devices: ownRows as never })
    useUpdateStore.setState({ currentVersion: '0.1.5' })
    ;(window.mousse as { platform: string }).platform = 'linux'
    await act(async () => root.render(createElement(EngineDevicesSection)))
    await flush()
    const near = drawn()
    useComputersStore.setState(others)
    act(() => root.unmount())
    root = createRoot(host)

    const status = own
    const ports = {
      policy: { get: (node: string) => (node === 'nod_pc' ? caller : work), list: () => [] },
      workOnThreads: () => true,
      rows: async () => ownRows,
      engine: () => status,
      about: () => ({ version: '0.1.5', platform: 'linux' }),
      isComputer: () => true,
      bots: () => undefined
    } as unknown as DevicesHostPorts
    view = await new DevicesHost(ports).read('nod_pc' as NodeId)
    own = undefined
    ownRows = []
    await pick('Mac mini')
    return { near, far: drawn() }
  }

  const relayed: Partial<NetEngineDevice> = {
    route: 'relay', transport: 'relay', rttMs: 220, viaKind: 'own', viaDestination: RELAY, relay: { allowed: [RELAY], kinds: { [RELAY]: 'own' } },
    addresses: ['tcp://192.168.1.20:47100', 'tcp://100.101.7.2:47100'], directMisses: [{ kind: 'quic', why: 'timeout', at: Date.now() }],
    routeChoice: { checks: [{ key: 'tcp://192.168.1.20:47100', failed: true }, { key: 'tcp://100.101.7.2:47100', ms: 12 }] }
  }

  it.each<[string, NetEngineDevice, Partial<PeerRow>?]>([
    ['with several ways to it, one broken and one slow', pairing(relayed)],
    ['that it can’t reach', pairing({ state: 'connecting', unreachable: 'out', online: false, addresses: ['tcp://100.101.7.2:47100'], access: { there: there('work', 'offline'), here } })],
    ['that is away', pairing({ state: 'offline', online: false, access: { there: there('work', 'offline'), here } }), { lastSeenAt: Date.now() - 2 * HOUR }],
    ['with every way off', pairing({ state: 'offline', online: false, direction: 'in', waysOff: ['lan', 'relay'] })],
    ['that was removed there', pairing({ state: 'offline', online: false, notAccepted: true })],
    ['that is older', pairing({}), { version: '0.1.4', olderThanThis: true }],
    ['that can do less than before', pairing({ hadAccess: accessPreset('full').fields })],
    ['that is a phone', pairing({ name: 'Laptop', deviceKind: 'phone', direction: 'in', access: { here } }), { platform: 'ios' }]
  ])('%s: the same is said of it', async (_, device, row) => {
    const { near, far } = await both(device, row)
    expect(far).toEqual(near)
    expect(near.between.join()).not.toBe('')
  })

  it('offers only what can be done from here, and opening a way asks nobody anything', async () => {
    await both(pairing(relayed))
    request.mockClear()
    await click(document.querySelector('[data-way="tailnet"] .dp-lane'))
    const popup = document.querySelector('[role="dialog"][aria-label="Tailscale"]')!
    expect(popup.textContent).toBe('It runs through your Tailscale network.')
    expect(popup.querySelectorAll('button')).toHaveLength(0)
    expect(['Add a way', 'Update', 'Add a device'].filter((label) => button(label))).toEqual([])
    expect(select('Your access to Laptop')).toBeNull()
    expect(request).not.toHaveBeenCalled()
  })

  it('shows someone who may only look whether it is connected, with nothing to press', async () => {
    await both(pairing({ ...relayed, hadAccess: accessPreset('full').fields }), {}, work)
    expect(document.querySelector('.dp-mid')!.textContent).toBe('Connected')
    expect(document.querySelectorAll('.dp-issue, .dp-lane, .dp-manage button, .dp-mid button')).toHaveLength(0)
    expect(document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Laptop can use Mac mini"]')!.disabled).toBe(true)
  })

  it('removes it from there after the one question that computer asks itself', async () => {
    await both(pairing({}))
    await click(document.querySelector('button[aria-label="Remove Laptop…"]'))
    expect(document.querySelector('[role="dialog"][aria-label="Remove Laptop"]')!.textContent).toContain('It disconnects now, on Mac mini and on it.')
    expect(calls('devices.remove')).toEqual([])
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) => item.textContent === 'Remove'))
    expect(calls('devices.remove').map(([, params]) => params)).toEqual([expect.objectContaining({ node: 'nod_mac', device: 'nod_laptop', revision: view.devices[0]!.revision })])
  })
})
