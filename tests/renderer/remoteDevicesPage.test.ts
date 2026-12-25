// @vitest-environment jsdom
/**
 * Settings → Devices of another computer, picked in the page's own "Applying settings for": the picker lists the
 * other computers from what their lists already said (an older Mousse "needs update", one refusing this computer left
 * out until its lists come back) and asks them nothing; Full control there makes the page editable, anything else
 * view-only with one line saying why; a change holds its control (a spinner in place of its value) until that
 * computer's receipt; offline keeps the last values, disabled; lowering this computer's own access asks first. The page
 * is mounted as a person uses it, with only the daemon stubbed; that computer's side is
 * `tests/net/bridge/routed/remoteDevices.test.ts`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteDevice, RemoteDevicesReceipt, RemoteDevicesView } from '../../src/shared/bridge/remoteDevices'
import { accessPreset } from '../../src/shared/net/accessPresets'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { DevicesSettings } = await import('../../src/renderer/components/netEngine/DevicesSettings')
const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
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
  ({ device, name, kind: 'computer', direction: 'both', online: true, version: '0.1.5', platform: 'linux', policy, revision: `r-${JSON.stringify(policy)}`, ...extra })
const full = { blocked: false, ...accessPreset('full').fields, bots: 'full' as const }
let view: RemoteDevicesView
let pendingWrite: { params: Record<string, unknown>; resolve: (receipt: RemoteDevicesReceipt) => void; reject: (error: unknown) => void } | undefined

const request = vi.fn(async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
  switch (method) {
    case 'netEngine.status': return { enabled: false, on: false, helper: { state: 'off' }, devices: [], approvals: [] }
    case 'net.status': return { enabled: false, keystore: 'unlocked' }
    case 'net.transport.list': return { manifests: [], records: {}, settings: {} }
    case 'net.ssh.list': return { records: [] }
    case 'devices.read':
      return structuredClone(view)
    case 'devices.let':
    case 'devices.policy':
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
  view = {
    v: 1,
    level: 'full',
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
    view = { ...view, devices: [view.devices[0]!, row('nod_laptop', 'Laptop', { ...full, ...accessPreset('view').fields }, { direction: 'out' })] }
    await pick('Mac mini')
    await click(document.querySelector('[role="switch"][aria-label="Laptop can use Mac mini"]'))
    expect(calls('devices.policy')).toEqual([])
    expect(pendingWrite?.params).toMatchObject({ node: 'nod_mac', device: 'nod_laptop', access: accessPreset('view').fields, revision: view.devices[1]!.revision })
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
