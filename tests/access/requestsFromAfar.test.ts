/**
 * The devices that wait for a yes on a computer, seen and answered from another computer with Full there
 * (`devices.read`, `devices.answer`), and that computer asking for more itself (`devices.ask`): through both routers
 * and over a real pairing. Which device may, what it is told, that one request is answered once and for that computer
 * alone, and that nobody answers their own.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DevicesHost } from '../../src/mms/bridge/routed/devicesHost'
import { GRANT_ROLE } from '../../src/mms/netEngine/roles'
import type { RemoteAsk, RemoteDevicesView } from '../../src/shared/bridge/remoteDevices'
import type { NodeId } from '../../src/shared/net'
import { codeOf, eventually, rowFor, type Computer } from '../netEngine/checks/harness'
import { computer, device as linkOf, fabricOf, peersOf } from '../netEngine/linkStateKit'
import { give, modeHere } from './modes'

// One request after another from the same device is shown at once.
vi.hoisted(() => void (process.env.MOUSSE_NET_ENGINE_ACCESS_PROMPT_GAP_MS = '1'))

const fabric = fabricOf()
let mac: Computer, pc: Computer, desk: Computer
/** What `pc` and `desk` are on `mac`, and what `mac` is on each of them. */
let pcThere: NodeId, deskThere: NodeId, macHere: NodeId, macOnDesk: NodeId

beforeAll(async () => {
  mac = await computer(fabric, 'asks-mac')
  pc = await computer(fabric, 'asks-pc')
  desk = await computer(fabric, 'asks-desk')
  ;({ callerOnOwner: pcThere, ownerOnCaller: macHere } = await fabric.pair(mac, pc))
  ;({ callerOnOwner: deskThere, ownerOnCaller: macOnDesk } = await fabric.pair(mac, desk))
  await fabric.connect(pc, macHere)
  await fabric.connect(desk, macOnDesk)
}, 60_000)
afterAll(() => fabric.close(), 60_000)
beforeEach(() => give(mac, pcThere, 'full'))
afterEach(() => void vi.restoreAllMocks())

const FULL = { level: 'full' } as const
const host = () => new DevicesHost(mac.mms)
const send = (method: 'devices.answer' | 'devices.ask', params: Record<string, unknown>) => pc.dispatch(method, { node: macHere, ...params }, true)
const outcome = (work: Promise<unknown>) =>
  work.then(() => 'done', (error: { details?: { reason?: string } }) => error.details?.reason ?? codeOf(error))
const answer = (params: Record<string, unknown>) => outcome(send('devices.answer', params))
const asks = async () => ((await pc.dispatch('devices.read', { node: macHere }, true)) as RemoteDevicesView).asks
const theAsk = (kind: RemoteAsk['kind']) =>
  eventually(async () => {
    const found = (await asks()).filter((ask) => ask.kind === kind)
    expect(found).toHaveLength(1)
    return found[0]!
  })

/** A new computer uses an invitation of `mac` and waits. */
async function newcomer(name: string) {
  const from = await computer(fabric, name)
  const { uri } = await mac.dispatch('netEngine.invite', { way: 'lan' }, true)
  const joined = from.dispatch('netEngine.join', { ticket: uri }, true).then(() => 'in', () => 'out')
  return { from, joined, ask: await theAsk('invite'), approval: mac.mms.netEngine.status().approvals[0]! }
}

describe('a device that used an invitation of that computer', () => {
  it('is let in from there with the mode picked, once, and told without its keys', async () => {
    const { from, joined, ask, approval } = await newcomer('asks-new')
    expect(ask).toMatchObject({ kind: 'invite', phone: false, shortId: expect.stringMatching(/\w{4} /) })
    const secrets = [approval.request, (approval as { invitation?: string }).invitation, from.endpoint].filter((item): item is string => !!item)
    expect(secrets.length).toBeGreaterThan(1)
    for (const secret of secrets) expect(JSON.stringify(ask)).not.toContain(secret)
    expect(await answer({ request: ask.request, access: { level: 'read' } })).toBe('done')
    expect(await joined).toBe('in')
    const there = await eventually(() => {
      const row = rowFor(mac, from)
      expect(row?.state).toBe('connected')
      return row!.localId
    })
    expect(modeHere(mac, there).level).toBe('read')
    expect(mac.mms.net.runtime().audit.has(pcThere, 'devices.answer')).toBe(true)
    // Answered: a later yes changes nothing.
    expect(await answer({ request: ask.request, access: FULL })).toBe('no_request')
    expect(modeHere(mac, there).level).toBe('read')
  }, 60_000)

  it('is turned away with a no', async () => {
    const { from, joined, ask } = await newcomer('asks-no')
    expect(await answer({ request: ask.request })).toBe('done')
    expect(await joined).toBe('out')
    expect(rowFor(mac, from)).toBeUndefined()
    expect(await asks()).toEqual([])
  }, 60_000)

  it('is answered by a computer with Full alone, asked again right before', async () => {
    const { joined, ask } = await newcomer('asks-gate')
    const approve = vi.spyOn(mac.mms.netEngine.pairing(), 'approve')
    const answers = vi.spyOn(DevicesHost.prototype, 'answer')
    for (const level of ['read', 'off'] as const) {
      give(mac, pcThere, level)
      expect(await answer({ request: ask.request, access: FULL }), level).not.toBe('done')
      expect((await host().read(pcThere)).asks, level).toEqual([])
    }
    expect(answers).not.toHaveBeenCalled()
    await expect(host().answer(pcThere, { request: ask.request, access: FULL })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    // It loses Full while the answer is on its way.
    give(mac, pcThere, 'full')
    const tellName = vi.spyOn(mac.mms.netEngine, 'tellName').mockImplementation(async () => give(mac, pcThere, 'read'))
    await expect(host().answer(pcThere, { request: ask.request, access: FULL })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    expect(tellName).toHaveBeenCalled()
    expect(approve).not.toHaveBeenCalled()
    vi.restoreAllMocks()
    give(mac, pcThere, 'full')
    // Nothing but a request and a mode; an unknown request is none.
    for (const params of [{ request: ask.request, access: { level: 'owner' } }, { request: ask.request, access: { level: 'full', projects: ['app'] } }, { request: 7 }])
      expect(await answer(params), JSON.stringify(params)).not.toBe('done')
    expect(await answer({ request: mac.mms.netEngine.status().approvals[0]!.request, access: FULL })).toBe('no_request')
    expect(await asks()).toHaveLength(1)
    expect(await answer({ request: ask.request })).toBe('done')
    await joined
  }, 60_000)

  it('that has its yes gets no second one, and a no then ends its invitation', async () => {
    const { approval } = await newcomer('asks-letting')
    const status = mac.mms.netEngine.status()
    vi.spyOn(mac.mms.netEngine, 'status').mockReturnValue({ ...status, approvals: [{ ...approval, kind: 'direct', state: 'away', decision: 'allowed' } as typeof approval] })
    const approve = vi.spyOn(mac.mms.netEngine.pairing(), 'approve')
    const { request, letting } = await theAsk('invite')
    expect(letting).toBe('away')
    expect(await answer({ request, access: FULL })).toBe('no_request')
    expect(await answer({ request })).toBe('done')
    expect(approve).not.toHaveBeenCalled()
    vi.restoreAllMocks()
    expect(mac.mms.netEngine.status().approvals).toEqual([])
    expect(mac.fake!.requests.at(-1)).toMatchObject({ op: 'invite.cancel', invitation: (approval as { invitation?: string }).invitation })
  }, 60_000)

  it('is no request the device that asks can answer itself', async () => {
    const { joined, ask, approval } = await newcomer('asks-self')
    // The same device pairs anew from the computer that has Full.
    const status = mac.mms.netEngine.status()
    vi.spyOn(mac.mms.netEngine, 'status').mockReturnValue({ ...status, approvals: [{ ...approval, identity: pc.endpoint } as typeof approval] })
    expect(await asks()).toEqual([])
    expect(await answer({ request: ask.request, access: FULL })).toBe('no_request')
    vi.restoreAllMocks()
    expect(await answer({ request: ask.request })).toBe('done')
    await joined
  }, 60_000)
})

describe('a phone of the Mousse ID', () => {
  const PHONE = 'aa'.repeat(32)
  const ENDPOINT = 'bb'.repeat(16)
  const REQUEST = `account-${PHONE}-${ENDPOINT}`
  const OTHER = 'dd'.repeat(16)
  const CARD = { kind: 'account', request: REQUEST, identity: PHONE, endpoint: ENDPOINT, device: 'a1b2c3d4e5f6', name: 'Pixel', platform: 'android', since: 1 }
  /** It asks on `mac`, whose Mousse ID has another computer that could be ticked there; answers what the helper is told. */
  async function asking() {
    const account = mac.mms.netEngine.plus.account as unknown as { helper: { request(op: string, fields?: unknown): Promise<unknown> }; shares(): boolean; computers: unknown[] }
    const before = account.helper.request.bind(account.helper)
    const told: unknown[] = []
    vi.spyOn(account, 'shares').mockReturnValue(true)
    vi.spyOn(account.helper, 'request').mockImplementation(async (op, fields) => {
      if (op === 'approval.answer') {
        told.push(fields)
        return { shared: 0 }
      }
      if (op === 'account.devices') return { members: [{ identity: 'cc'.repeat(32), kind: 'computer', platform: 'linux', endpoint: OTHER, label: 'Studio' }, { identity: PHONE, kind: 'client', platform: 'android', endpoint: ENDPOINT }] }
      // Until it was answered the helper lists it as waiting.
      if (op === 'account.pending') {
        await new Promise((resolve) => setTimeout(resolve, 100))
        return { pending: told.length ? [] : [CARD] }
      }
      if (op === 'account.status') return { state: 'active' }
      return before(op, fields as never)
    })
    const status = mac.mms.netEngine.status.bind(mac.mms.netEngine)
    vi.spyOn(mac.mms.netEngine, 'status').mockImplementation(() => ({ ...status(), plus: { state: 'connected' } as never }))
    mac.fake!.emit({ ev: 'approval', ...CARD })
    await mac.mms.netEngine.plus.account.refresh()
    return { ask: await theAsk('account'), told }
  }

  it('is allowed on that computer alone, and told without its keys', async () => {
    const { ask, told } = await asking()
    expect(ask).toEqual({ kind: 'account', node: `ask-${ask.request}`, request: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'Pixel', phone: true, platform: 'Android', shortId: 'a1b2 c3d4 e5f6' })
    expect(await answer({ request: ask.request, access: FULL, computers: [OTHER] })).not.toBe('done')
    await expect(host().answer(pcThere, { request: ask.request, access: FULL, computers: [OTHER] })).rejects.toMatchObject({ details: { reason: 'bad_answer' } })
    give(mac, pcThere, 'read')
    await expect(host().answer(pcThere, { request: ask.request, access: FULL })).rejects.toMatchObject({ details: { reason: 'read_only' } })
    give(mac, pcThere, 'full')
    expect(told).toEqual([])
    expect(await answer({ request: ask.request, access: FULL })).toBe('done')
    expect(told).toEqual([{ request: REQUEST, yes: true, role: GRANT_ROLE }])
    expect(await asks()).toEqual([])
    expect(await answer({ request: ask.request, access: FULL })).toBe('no_request')
  }, 60_000)

  it('is blocked by a no, as on that computer’s own page', async () => {
    const { ask, told } = await asking()
    expect(await answer({ request: ask.request })).toBe('done')
    expect(told).toEqual([{ request: REQUEST, yes: false, deny: true }])
  }, 60_000)
})

describe('a paired device that asks for more', () => {
  const askFull = async () => {
    await eventually(() => expect(linkOf(desk, macOnDesk)?.access.there).toMatchObject({ kind: 'level', raise: ['full'] }))
    await desk.dispatch('netEngine.access.ask', { node: macOnDesk, level: 'full' }, true)
  }

  it('is given it from there, and a request that was answered or taken back is refused', async () => {
    give(mac, deskThere, 'read')
    await askFull()
    const ask = await theAsk('access')
    expect(ask).toMatchObject({ node: deskThere, wants: 'full' })
    await desk.dispatch('netEngine.access.cancel', { node: macOnDesk }, true)
    await eventually(async () => expect(await asks()).toEqual([]))
    expect(await answer({ request: ask.request, access: FULL })).toBe('no_request')
    expect(modeHere(mac, deskThere).level).toBe('read')

    await askFull()
    const next = await theAsk('access')
    expect(next.request).not.toBe(ask.request)
    expect(await answer({ request: next.request, access: FULL })).toBe('done')
    expect(modeHere(mac, deskThere).level).toBe('full')
    expect(await answer({ request: next.request, access: { level: 'off' } })).toBe('no_request')
    expect(modeHere(mac, deskThere).level).toBe('full')
  }, 60_000)

  it('gets nothing once the computer that answers lost Full while its turn came', async () => {
    give(mac, deskThere, 'read')
    await askFull()
    const ask = await theAsk('access')
    const access = mac.mms.netEngine.access() as unknown as { granting: Map<NodeId, Promise<void>> }
    const first = Promise.withResolvers<void>()
    access.granting.set(deskThere, first.promise)
    const waiting = outcome(host().answer(pcThere, { request: ask.request, access: FULL }))
    give(mac, pcThere, 'read')
    access.granting.delete(deskThere)
    first.resolve()
    expect(await waiting).toBe('read_only')
    expect(modeHere(mac, deskThere).level).toBe('read')
    give(mac, pcThere, 'full')
    expect(await answer({ request: ask.request })).toBe('done')
  }, 60_000)

  it('can’t answer its own', async () => {
    give(mac, deskThere, 'read')
    await askFull()
    const { request } = await theAsk('access')
    expect(await outcome(desk.dispatch('devices.answer', { node: macOnDesk, request, access: FULL }, true))).toBe('read_only')
    // Not even as one with Full.
    vi.spyOn(mac.mms.deviceAccess, 'requireFull').mockReturnValue(undefined as never)
    await expect(host().answer(deskThere, { request, access: FULL })).rejects.toMatchObject({ details: { reason: 'no_request' } })
    vi.restoreAllMocks()
    expect(modeHere(mac, deskThere).level).toBe('read')
    expect(await answer({ request })).toBe('done')
  }, 60_000)
})

describe('that computer asking one of its devices for more', () => {
  const asked = () => desk.mms.netEngine.status().accessAsks ?? []

  it('asks and takes it back, and the device itself decides', async () => {
    give(desk, macOnDesk, 'read')
    await eventually(() => expect(linkOf(mac, deskThere)?.access.there).toMatchObject({ kind: 'level', raise: ['full'] }))
    expect(await outcome(send('devices.ask', { device: deskThere, level: 'full' }))).toBe('done')
    await eventually(() => expect(asked()).toMatchObject([{ node: macOnDesk, level: 'full' }]))
    expect(modeHere(desk, macOnDesk).level).toBe('read')
    expect(await outcome(send('devices.ask', { device: deskThere }))).toBe('done')
    await eventually(() => expect(asked()).toEqual([]))
    expect(modeHere(desk, macOnDesk).level).toBe('read')
  }, 60_000)

  it('is for a computer with Full alone, and names a device and a level', async () => {
    const request = vi.spyOn(mac.mms.netEngine.access(), 'request')
    for (const params of [{ device: deskThere, level: 'off' }, { device: deskThere, level: 'full', yes: true }, { device: 7 }])
      expect(await outcome(send('devices.ask', params)), JSON.stringify(params)).not.toBe('done')
    give(mac, pcThere, 'read')
    expect(await outcome(send('devices.ask', { device: deskThere, level: 'full' }))).toBe('read_only')
    expect(() => host().ask(pcThere, { device: deskThere, level: 'full' })).toThrow(expect.objectContaining({ details: { reason: 'read_only' } }))
    expect(request).not.toHaveBeenCalled()
  }, 60_000)
})

// The last one: a phone stays one.
it('no phone sees or answers a request, whatever it may do there', async () => {
  give(mac, deskThere, 'read')
  await desk.dispatch('netEngine.access.ask', { node: macOnDesk, level: 'full' }, true)
  const { request } = await theAsk('access')
  peersOf(mac).update(pcThere, { deviceKind: 'phone' })
  expect(await outcome(asks())).not.toBe('done')
  expect(await answer({ request, access: FULL })).not.toBe('done')
  await expect(host().answer(pcThere, { request, access: FULL })).rejects.toMatchObject({ details: { reason: 'read_only' } })
  expect(modeHere(mac, deskThere).level).toBe('read')
}, 60_000)
