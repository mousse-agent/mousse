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
const radio = (group: string, label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(`[role="radiogroup"][aria-label="${group}"] [role="radio"]`)].find((entry) => entry.textContent === label)
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]

const ONLINE = { kind: 'online', since: 0, revision: 1, links: { out: 'ready', in: true }, facts: { calls: true, accepted: true } }
const computer = (node: string, name: string, extra: Record<string, unknown> = {}) =>
  ({ node, name, caps: ['read', 'chat', 'write', 'settings'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open', source: 'engine', computerStatus: ONLINE, ...extra })

const row = (device: string, name: string, policy: RemoteDevice['policy'], extra: Partial<RemoteDevice> = {}): RemoteDevice =>
  ({ device, name, kind: 'computer', direction: 'both', online: true, version: '0.1.5', platform: 'linux', policy, revision: `r-${JSON.stringify(policy).length}-${policy.bots}`, ...extra })
const full = { blocked: false, ...accessPreset('full').fields }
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
    devices: [row('nod_pc', 'PC', full, { caller: true }), row('nod_laptop', 'Laptop', { ...full, bots: 'full' })],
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
  await click(document.querySelector('[data-device-node="nod_laptop"] button[aria-label="Laptop"]'))
}

describe('Settings → Devices of another computer', () => {
  it('lists the other computers from their lists, asks them nothing, and marks one that needs an update until it has one', async () => {
    await act(async () => root.render(createElement(DevicesSettings)))
    await flush()
    await openPicker()
    expect(options().map((option) => option.textContent)).toEqual(['This device', 'Mac mini', 'Old PC (needs update)'])
    expect(options()[2]!.getAttribute('aria-disabled')).toBe('true')
    expect(calls('devices.read')).toHaveLength(0)
    // Old PC updated: its lists now carry a Devices revision, and it can be picked.
    await act(async () => setLists({ ...useComputerProjectsStore.getState().lists, nod_old: { node: 'nod_old', kind: 'ready', revision: 2, live: true, devices: 'd1' } }))
    await flush()
    expect(options()[2]!.textContent).toBe('Old PC')
    expect(options()[2]!.getAttribute('aria-disabled')).not.toBe('true')
    expect(calls('devices.read')).toHaveLength(0)
  })

  it('drops its values at once when its lists say it refuses this computer, and offers it again when they come back', async () => {
    await pick('Mac mini')
    expect(document.body.textContent).toContain('Access on Mac mini')
    await act(async () => setLists({ nod_mac: { node: 'nod_mac', kind: 'failed', revision: 2, failure: 'denied' } }))
    await flush()
    expect(document.body.textContent).not.toContain('Access on Mac mini')
    expect(document.querySelector('[data-remote-devices]')).toBeNull()
    await openPicker()
    expect(options().map((option) => option.textContent)).not.toContain('Mac mini')
    await click(document.querySelector('[role="combobox"][aria-label="Computer"]'))
    await act(async () => setLists({ nod_mac: { node: 'nod_mac', kind: 'ready', revision: 3, live: true, devices: 'd2' } }))
    await flush()
    await openPicker()
    expect(options().map((option) => option.textContent)).toContain('Mac mini')
  })

  it('is view-only below Full control: every control disabled, one line saying where Full control is set', async () => {
    view = { ...view, level: 'read' }
    await pick('Mac mini')
    expect(document.body.textContent).toContain('Mac mini lets PC view its devices. Full control is set on Mac mini.')
    expect(document.body.textContent).toContain('Access on Mac mini')
    const controls = [...document.querySelectorAll<HTMLButtonElement>('.remote-devices [role="radio"], [role="switch"], .remote-devices .settings-btn')]
    expect(controls.length).toBeGreaterThan(5)
    for (const control of controls) expect(control.disabled, control.textContent ?? '').toBe(true)
    expect(document.querySelector('.remote-devices .engine-dot')).toBeNull()
  })

  it('holds a change on a spinner in place of its value until that computer answers', async () => {
    await pick('Mac mini')
    await click(radio('Bots on Mac mini for Laptop', 'Use'))
    expect(pendingWrite?.params).toMatchObject({ node: 'nod_mac', device: 'nod_laptop', change: { bots: 'use' } })
    expect(typeof pendingWrite?.params.clientRequestId).toBe('string')
    // Saving: the value is the spinner, the control waits, and nothing shows as changed yet.
    expect(document.body.textContent).toContain('Saving on Mac mini…')
    expect(radio('Bots on Mac mini for Laptop', 'Use')!.disabled).toBe(true)
    expect(radio('Bots on Mac mini for Laptop', 'Full')!.getAttribute('aria-checked')).toBe('true')

    const stored = { ...view.devices[1]!, policy: { ...view.devices[1]!.policy, bots: 'use' as const }, revision: 'r-after' }
    view = { ...view, devices: [view.devices[0]!, stored] }
    await act(async () => pendingWrite!.resolve({ applied: true, device: stored }))
    await flush()
    expect(document.body.textContent).not.toContain('Saving on Mac mini…')
    expect(radio('Bots on Mac mini for Laptop', 'Use')!.getAttribute('aria-checked')).toBe('true')
    expect(radio('Bots on Mac mini for Laptop', 'Off')!.disabled).toBe(false)
  })

  it('checks a lost answer with the same request, and shows what is stored there now, not the old receipt', async () => {
    await pick('Mac mini')
    await click(radio('Bots on Mac mini for Laptop', 'Use'))
    const first = pendingWrite!
    await act(async () => first.reject(Object.assign(new Error('lost'), { code: 'outcome_uncertain' })))
    await flush()
    expect(document.body.textContent).toContain('May have happened')
    // Meanwhile Mac mini's own page set Off; the check replays the first receipt, which said Use.
    view = { ...view, devices: [view.devices[0]!, { ...view.devices[1]!, policy: { ...view.devices[1]!.policy, bots: 'off' }, revision: 'r-newer' }] }
    await click(button('Check'))
    expect(pendingWrite!.params.clientRequestId).toBe(first.params.clientRequestId)
    const replayed = { ...view.devices[1]!, policy: { ...view.devices[1]!.policy, bots: 'use' as const }, revision: 'r-old' }
    await act(async () => pendingWrite!.resolve({ applied: true, device: replayed }))
    await flush()
    expect(document.body.textContent).not.toContain('May have happened')
    expect(radio('Bots on Mac mini for Laptop', 'Off')!.getAttribute('aria-checked')).toBe('true')
  })

  it('shows a level saved there but not applied yet until that computer says it is', async () => {
    view = { ...view, devices: [view.devices[0]!, { ...view.devices[1]!, pending: true }] }
    await pick('Mac mini')
    expect(document.body.textContent).toContain('Saved on Mac mini, not applied yet')
  })

  it('offers no access controls for a device that computer only uses, and Remove again for a removal not finished', async () => {
    view = {
      ...view,
      devices: [view.devices[0]!, { ...view.devices[1]!, direction: 'out' }, row('nod_tab', 'Tablet', full, { removing: true })]
    }
    await pick('Mac mini')
    expect(document.body.textContent).not.toContain('Access on Mac mini')
    expect(button('Remove…')).toBeTruthy()
    await click(document.querySelector('[data-device-node="nod_tab"] button[aria-label="Tablet"]'))
    expect(document.body.textContent).toContain('Removing from Mac mini')
    expect(button('Remove again')).toBeTruthy()
    expect(radio('Bots on Mac mini for Tablet', 'Full')).toBeUndefined()
  })

  it('shows under each of its devices what it runs, and "Version unknown" for one that does not say', async () => {
    view = { ...view, devices: [...view.devices, row('nod_phone', 'Pixel', full, { kind: 'phone', version: '0.4.8', platform: 'android' }), row('nod_nas', 'NAS', full, { version: undefined, platform: undefined })] }
    await pick('Mac mini')
    const about = (node: string) => document.querySelector(`[data-device-node="${node}"] [data-device-about]`)?.textContent
    expect(about('nod_laptop')).toBe('Mousse 0.1.5 · Linux')
    expect(about('nod_phone')).toBe('Phone app 0.4.8 · Android')
    expect(about('nod_nas')).toBe('Version unknown')
  })

  it('keeps the last values, disabled, while that computer is offline', async () => {
    await pick('Mac mini')
    const since = new Date(2026, 10, 30, 10, 42).getTime()
    await act(async () => useComputersStore.setState({ statuses: { nod_mac: { ...ONLINE, kind: 'offline', since } } as never }))
    await flush()
    expect(document.body.textContent).toMatch(/Mac mini is offline \(since .*42.*\)\. Showing its last settings\./)
    expect(radio('Bots on Mac mini for Laptop', 'Full')!.getAttribute('aria-checked')).toBe('true')
    for (const control of document.querySelectorAll<HTMLButtonElement>('.remote-devices [role="radio"], .remote-devices .settings-btn'))
      expect(control.disabled).toBe(true)
  })

  it("asks before lowering this computer's own access there, and sends nothing on Cancel", async () => {
    await pick('Mac mini')
    await click(document.querySelector('[data-device-node="nod_pc"] button[aria-label="PC"]'))
    await click(button('Work on threads'))
    expect(document.body.textContent).toContain('PC will lose Full control on Mac mini')
    expect(document.body.textContent).toContain('Only Mac mini itself can give it back.')
    await click(button('Cancel'))
    expect(calls('devices.policy')).toHaveLength(0)

    await click(button('Work on threads'))
    await click(button('Lower access'))
    expect(pendingWrite?.params).toMatchObject({ device: 'nod_pc', confirmed: true, change: accessPreset('work').fields })
  })
})
