import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComputerGroupRoutes, type ComputerGroupPeer } from '../../../../src/mms/bridge/routed/computerGroups'
import { BotPrivacyStore } from '../../../../src/mms/bots/definitions/BotSwitchStore'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { COMPUTER_GROUP_METHODS, COMPUTER_RESPONDER_METHODS, COMPUTER_RESPONDER_VERSIONS } from '../../../../src/shared/bridge/computerGroups'
import { ROUTED_METHODS, routedNetMethod, routedVersions, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { GROUP_PERMISSION_METHODS } from '../../../../src/shared/groupPermissions'
import { newId, type NodeId } from '../../../../src/shared/net'
import { REACHABLE, READS } from '../../../../src/mms/access/reachable'
import { EngineAccount } from '../../../../src/mms/netEngine/account'
import { NetEngineService } from '../../../../src/mms/netEngine/NetEngineService'
import { ACCOUNT_PHONE, type EnginePeerRow } from '../../../../src/mms/netEngine/store'
import { admissionOps, livePersonal, phoneOps, type ComputerPeer, type PersonalOp } from '../../../../src/mms/groups/runtime/livePersonal'
import { computerAuthority, computerOutcome, type ComputerFlight } from '../../../../src/mms/groups/runtime/computerPersonal'
import { validComputerProposal, validPermissionInput } from '../../../../src/mms/groups/validation'
import { GroupService } from '../../../../src/mms/groups/GroupService'
import { ManagedHosted } from '../../../../src/mms/groups/hosted/ManagedHosted'
import { allow } from '../../../access/modes'
import { cleanup, fixture } from '../hub/fixture'
import { cleanupAll, linked } from './routerFixture'
import { peersOf } from '../../../netEngine/linkStateKit'

/**
 * Another computer of the owner's same Mousse ID lists or adds a personal bot living on this computer.
 * Verified ownership alone allows Use (`read`) and unshared (non-private) bots.
 * Inputs covered:
 * - Caller kind: verified same-account computer at Use (`read`) and Full, Off refused, wrong account / manual pairing,
 *   phone, ACCOUNT_PHONE grant, unlisted or blocked in account.devices, signed out, missing hello proof, proofRefused,
 *   leaving, notAccepted, startedFrom non-empty, pending unlink (held).
 * - Bot privacy: unshared bot (not in A's Devices list) allowed, explicitly private bot hidden and refused,
 *   bot made private mid-add (commit guard stops, late reply discarded).
 * - Group state: B not in Group / guest / wrong owner, stale snapshot, valid add.
 * - Lifecycle & races: taken off Mousse ID / revocation mid-add (late reply discarded), sign-out / account change,
 *   changed login epoch mid-confirm or during responder start, identical retry (journal + concurrent in-flight, one bot),
 *   changed intent under same opId (id_conflict), offline/uncertain confirm (unknown, never ended),
 *   responder startup failure after commit (still added).
 */
afterEach(cleanup)
afterEach(cleanupAll)

const LIST = 'groups.computer.personal.list'
const ADD = 'groups.computer.personal.add'
const NOT = { ok: false, error: { code: 'not_available', message: 'This request is unavailable.' } }

async function setup() {
  const f = await fixture()
  const peersMap = new Map<NodeId, { device: string; pairing: string }>([[f.callerNode, { device: 'comp-a', pairing: 'pairing-1' }]])
  const privateBots = new Set<string>(['secret'])
  const listeners = new Set<() => void>()
  const peers: ComputerGroupPeer[] = []
  f.access.isAccountComputer = (node) => peersMap.has(node)
  const groups = {
    computerAvailable: vi.fn(async () => true),
    computerRequest: vi.fn(async (method: string, _raw: unknown, peer: ComputerGroupPeer): Promise<unknown> => (peers.push(peer), { method }))
  }
  const responders = {
    available: vi.fn(() => true),
    request: vi.fn(async (method: string, _raw: unknown, peer: ComputerGroupPeer): Promise<unknown> => (peers.push(peer), { method }))
  }
  const setup: { on: boolean } = { on: false }
  const routes = new ComputerGroupRoutes({
    groups: () => groups,
    responders: () => (setup.on ? responders : undefined),
    rpc: f.targetRpc,
    access: f.access,
    devices: f.devices,
    computerPeer: (node) => peersMap.get(node),
    isBotPrivate: (botId) => privateBots.has(botId),
    computer: () => 'comp-b',
    name: () => 'AGIbook',
    onPairings: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    track: (work) => work
  })
  routes.register()
  const call = (method: string, params: Record<string, unknown> = { groupId: 'g' }) =>
    f.caller().rpc(routedNetMethod(method), params, { id: newId('rpc'), deadlineMs: 20_000 }) as Promise<RoutedReply>
  const caller = { source: 'engine', node: f.callerNode, user: f.targetIdentity.self()!.user, grant: 'grant-1', endpoint: 'e' } as never
  return { f, peersMap, privateBots, peers, groups, responders, setup, routes, call, caller, pairingsChanged: () => listeners.forEach((tell) => tell()) }
}

describe("a same-account computer's routed gate", () => {
  it('reaches GroupService with verified computer identity and ignores supplied identity fields', async () => {
    const t = await setup()
    expect(await t.call(ADD, { groupId: 'g', device: 'spoofed', computer: 'other', memberId: 'fake' })).toEqual({ ok: true, result: { method: ADD } })
    const [peer] = t.peers
    expect(peer).toMatchObject({ agent: false, computerName: 'AGIbook', caller: { node: t.f.callerNode, starter: t.f.callerNode, fullControl: true } })
    expect(peer!.evidence()).toEqual({ device: 'comp-a', pairing: 'pairing-1', computer: 'comp-b' })
    expect(peer!.isBotPrivate('pip')).toBe(false)
    expect(peer!.isBotPrivate('secret')).toBe(true)
    expect(peer!.lifetime.aborted).toBe(false)
  })

  it('offers both methods at version 1 at Use (read) and Full, refuses Off, and never joins ROUTED_METHODS', async () => {
    const t = await setup()
    const all = Object.fromEntries(COMPUTER_GROUP_METHODS.map((m) => [m, 1]))
    expect(await t.routes.versions(t.caller)).toEqual(all)
    allow(t.f.devices, t.f.callerNode, 'read')
    expect(await t.routes.versions(t.caller)).toEqual(all)
    expect(await t.call(LIST)).toEqual({ ok: true, result: { method: LIST } })
    expect(t.peers[0]!.caller.fullControl).toBe(false)
    t.groups.computerAvailable.mockResolvedValue(false)
    expect(await t.routes.versions(t.caller)).toEqual({})
    t.groups.computerAvailable.mockRejectedValueOnce(new Error('closed'))
    expect(await t.routes.versions(t.caller)).toEqual({})
    t.groups.computerAvailable.mockResolvedValue(true)
    allow(t.f.devices, t.f.callerNode, 'off')
    expect(await t.routes.versions(t.caller)).toEqual({})
    for (const method of COMPUTER_GROUP_METHODS) {
      expect(ROUTED_METHODS[method]).toBeUndefined()
      expect(routedVersions()[method]).toBeUndefined()
      expect(REACHABLE.engine.has(routedNetMethod(method))).toBe(true)
      expect(REACHABLE.net.has(routedNetMethod(method))).toBe(false)
      expect(READS.has(routedNetMethod(method))).toBe(true)
    }
    // Existing desktop window permission calls remain unreachable remotely.
    for (const method of GROUP_PERMISSION_METHODS) expect(REACHABLE.engine.has(routedNetMethod(method)), method).toBe(false)
  })

  it('refuses wrong account, phone, startedFrom caller, and unavailable GroupService without leaking', async () => {
    const t = await setup()
    t.peersMap.clear()
    for (const method of COMPUTER_GROUP_METHODS) expect(await t.call(method)).toEqual(NOT)
    t.peersMap.set(t.f.callerNode, { device: 'comp-a', pairing: 'pairing-1' })
    expect(await t.routes.versions({ ...(t.caller as object), startedFrom: [newId('node')] } as never)).toEqual({})
    t.groups.computerAvailable.mockResolvedValue(false)
    expect(await t.call(LIST)).toEqual(NOT)
    expect(t.groups.computerRequest).not.toHaveBeenCalled()
  })

  it('refuses at the gate when bot access is explicitly Off', async () => {
    const t = await setup()
    allow(t.f.devices, t.f.callerNode, 'off')
    expect(t.f.devices.has(t.f.callerNode)).toBe(true)
    for (const method of COMPUTER_GROUP_METHODS) await expect(t.call(method)).rejects.toMatchObject({ code: 'forbidden' })
    expect(t.groups.computerRequest).not.toHaveBeenCalled()
  })

  it('allows no access row for a verified same-account computer only, keeps other methods refused, and aborts on explicit Off', async () => {
    const t = await setup()
    t.f.devices.forget([t.f.callerNode])
    expect(t.f.devices.has(t.f.callerNode)).toBe(false)
    const all = Object.fromEntries(COMPUTER_GROUP_METHODS.map((m) => [m, 1]))
    expect(await t.routes.versions(t.caller)).toEqual(all)
    expect(await t.call(LIST)).toEqual({ ok: true, result: { method: LIST } })
    expect(await t.call(ADD)).toEqual({ ok: true, result: { method: ADD } })
    expect(t.peers[0]!.caller.fullControl).toBe(false)
    // Every other method stays refused when no access row exists.
    await expect(t.f.caller().rpc('routed.threads.list', {}, { id: newId('rpc'), deadlineMs: 20_000 })).rejects.toMatchObject({ code: 'forbidden' })
    // Explicit Off mid-session aborts the binding.
    allow(t.f.devices, t.f.callerNode, 'off')
    expect(t.peers[0]!.lifetime.aborted).toBe(true)
    expect(await t.routes.versions(t.caller)).toEqual({})
    // No access row + other account (unverified) is refused by the gate.
    t.f.devices.forget([t.f.callerNode])
    t.peersMap.clear()
    t.groups.computerRequest.mockClear()
    for (const method of COMPUTER_GROUP_METHODS) await expect(t.call(method)).rejects.toMatchObject({ code: 'forbidden' })
    expect(t.groups.computerRequest).not.toHaveBeenCalled()
  })

  it('suspends during pending unlink without revoking a refused removal, and aborts on permanent removal', async () => {
    const t = await setup()
    await t.call(ADD)
    const peer = t.peers[0]!
    const binding = peer.evidence()
    t.f.access.held = (node) => node === t.f.callerNode
    t.pairingsChanged()
    expect(await t.routes.versions(t.caller)).toEqual({})
    expect(peer.evidence()).toBeUndefined()
    expect(peer.lifetime.aborted).toBe(false)
    t.f.access.held = () => false
    t.pairingsChanged()
    expect(peer.evidence()).toEqual(binding)
    t.peersMap.delete(t.f.callerNode)
    t.pairingsChanged()
    expect(peer.lifetime.aborted).toBe(true)
    expect(peer.isBotPrivate('pip')).toBe(true)
  })

  it('keeps the binding across Use/Full changes, aborts permanently on Off, pairing change, or close', async () => {
    const t = await setup()
    await t.call(ADD)
    const [first] = t.peers
    allow(t.f.devices, t.f.callerNode, 'read')
    expect(first!.lifetime.aborted).toBe(false)
    allow(t.f.devices, t.f.callerNode, 'off')
    expect([first!.lifetime.aborted, first!.evidence()]).toEqual([true, undefined])
    allow(t.f.devices, t.f.callerNode, 'read')
    expect([first!.lifetime.aborted, first!.evidence()]).toEqual([true, undefined])
    await t.call(ADD)
    const [, second] = t.peers
    expect(second!.lifetime.aborted).toBe(false)
    t.peersMap.set(t.f.callerNode, { device: 'comp-a', pairing: 'pairing-2' })
    expect(second!.evidence()).toBeUndefined()
    t.pairingsChanged()
    expect(second!.lifetime.aborted).toBe(true)
    t.routes.close()
    expect(await t.call(LIST)).toEqual(NOT)
  })

  it('discards a late reply after revocation mid-add', async () => {
    const t = await setup()
    const { promise, resolve } = Promise.withResolvers<unknown>()
    t.groups.computerRequest.mockImplementationOnce(() => promise)
    const answer = t.call(ADD)
    await vi.waitFor(() => expect(t.groups.computerRequest).toHaveBeenCalled())
    t.peersMap.delete(t.f.callerNode)
    t.pairingsChanged()
    resolve({ state: 'added', botId: 'a'.repeat(32) })
    expect(await answer).toEqual(NOT)
  })

  it('keeps no answer in the general ledger across repeated add calls', async () => {
    const t = await setup()
    const rows = () => (t.f.targetDb.database.prepare('SELECT count(*) AS n FROM net_executions').get() as { n: number }).n
    const before = rows()
    await t.call(ADD, { groupId: 'g', opId: 'one' })
    await t.call(ADD, { groupId: 'g', opId: 'one' })
    expect(t.groups.computerRequest).toHaveBeenCalledTimes(2)
    expect(rows()).toBe(before)
  })

  it('maps only safe refusal codes and hides internal details', async () => {
    const t = await setup()
    const say = async (method: string, error: unknown) => {
      t.groups.computerRequest.mockRejectedValueOnce(error)
      const reply = await t.call(method)
      return reply.ok ? 'ok' : reply.error.code
    }
    expect(await say(ADD, new DomainRpcError('id_conflict', 'private'))).toBe('id_conflict')
    expect(await say(ADD, new DomainRpcError('stale_revision', 'private'))).toBe('stale_revision')
    expect(await say(ADD, new DomainRpcError('limit', 'private'))).toBe('limit')
    expect(await say(ADD, new DomainRpcError('not_in_group', 'private'))).toBe('not_in_group')
    expect(await say(LIST, new DomainRpcError('not_in_group', 'private'))).toBe('not_in_group')
    expect(await say(ADD, new DomainRpcError('earlier_access', 'private'))).toBe('earlier_access')
    expect(await say(LIST, new DomainRpcError('earlier_access', 'private'))).toBe('not_available')
    expect(await say(ADD, new DomainRpcError('access_denied', 'private'))).toBe('not_available')
    expect(await say(ADD, new Error('C:\\secret'))).toBe('not_available')
  })

  it('never leaks not_in_group if caller authority drops before delivery', async () => {
    const t = await setup()
    t.groups.computerRequest.mockImplementationOnce(async () => {
      t.peersMap.delete(t.f.callerNode)
      t.pairingsChanged()
      throw new DomainRpcError('not_in_group', 'private')
    })
    expect(await t.call(LIST)).toEqual(NOT)
  })
})

describe('setting up a Group bot that this computer runs', () => {
  const [CHOICES, SAVE, READ, CHANGE, PAUSE] = COMPUTER_RESPONDER_METHODS
  const start = async () => {
    const t = await setup()
    t.setup.on = true
    return t
  }

  it('is offered and answered only with Full, and apart from adding a personal bot', async () => {
    const t = await start()
    expect(await t.routes.versions(t.caller)).toMatchObject(COMPUTER_RESPONDER_VERSIONS)
    t.groups.computerAvailable.mockResolvedValue(false)
    expect(await t.routes.versions(t.caller)).toEqual(COMPUTER_RESPONDER_VERSIONS)
    expect(await t.call(SAVE)).toEqual({ ok: true, result: { method: SAVE } })
    expect(t.groups.computerRequest).not.toHaveBeenCalled()
    t.responders.available.mockReturnValue(false)
    expect(await t.routes.versions(t.caller)).toEqual({})
    expect(await t.call(SAVE)).toEqual(NOT)
    t.responders.available.mockReturnValue(true)
    for (const level of ['read', 'off'] as const) {
      allow(t.f.devices, t.f.callerNode, level)
      expect(await t.routes.versions(t.caller)).not.toHaveProperty([SAVE])
      for (const method of COMPUTER_RESPONDER_METHODS) await expect(t.call(method)).rejects.toMatchObject({ code: 'forbidden' })
    }
    t.f.devices.forget([t.f.callerNode])
    await expect(t.call(SAVE)).rejects.toMatchObject({ code: 'forbidden' })
    expect(t.responders.request).toHaveBeenCalledTimes(1)
  })

  it('refuses another account even with Full', async () => {
    const t = await start()
    t.peersMap.clear()
    for (const method of COMPUTER_RESPONDER_METHODS) expect(await t.call(method)).toEqual(NOT)
    expect(t.responders.request).not.toHaveBeenCalled()
  })

  it('stops what is on its way once Full or the pairing ends, and says that a change may have happened', async () => {
    const t = await start()
    for (const [method, said] of [
      [CHOICES, 'not_available'], [READ, 'not_available'], [SAVE, 'outcome_uncertain'], [CHANGE, 'outcome_uncertain'], [PAUSE, 'outcome_uncertain']
    ] as const) {
      allow(t.f.devices, t.f.callerNode, 'full')
      t.responders.request.mockImplementationOnce(async (_method, _raw, peer) => {
        expect(peer.evidence()).toBeDefined()
        allow(t.f.devices, t.f.callerNode, 'read')
        expect(peer.evidence()).toBeUndefined()
        return { botId: 'a'.repeat(32) }
      })
      // The connection itself refuses the answer then. The asking computer reads that as uncertain for a change.
      await expect(t.call(method)).rejects.toMatchObject({ code: 'forbidden' })
      allow(t.f.devices, t.f.callerNode, 'full')
      t.responders.request.mockImplementationOnce(async () => {
        t.peersMap.delete(t.f.callerNode)
        t.pairingsChanged()
        return { botId: 'a'.repeat(32) }
      })
      expect(await t.call(method)).toMatchObject({ ok: false, error: { code: said } })
      t.peersMap.set(t.f.callerNode, { device: 'comp-a', pairing: 'pairing-1' })
    }
  })

  it('names a refusal, and calls every other failure of a save uncertain without its words', async () => {
    const t = await start()
    const say = async (method: string, error: unknown) => {
      t.responders.request.mockRejectedValueOnce(error)
      const reply = await t.call(method)
      expect(JSON.stringify(reply)).not.toContain('private')
      return reply.ok ? 'ok' : reply.error.code
    }
    for (const code of ['unsupported', 'access_denied', 'stale_revision', 'unprotected', 'not_in_group', 'not_available'])
      expect(await say(SAVE, new DomainRpcError(code, 'private'))).toBe(code)
    for (const error of [new DomainRpcError('unavailable', 'private'), new DomainRpcError('timeout', 'private'), new Error('private')])
      expect(await say(SAVE, error)).toBe('outcome_uncertain')
    expect(await say(CHANGE, new DomainRpcError('not_found', 'private'))).toBe('not_found')
    expect(await say(READ, new DomainRpcError('access_denied', 'private'))).toBe('not_available')
    expect(await say(CHOICES, new DomainRpcError('unavailable', 'private'))).toBe('not_available')
  })
})

describe('same-account computer proof check', () => {
  const node = newId('node') as NodeId
  const endpoint = 'a'.repeat(64)
  const computerId = 'c'.repeat(32)

  function makeService(overrides: Partial<EnginePeerRow> = {}, opts: {
    computerColumn?: string
    accountState?: string
    members?: Array<Record<string, unknown>>
  } = {}) {
    const accountChanged = vi.fn()
    const account = new EngineAccount(() => undefined)
    account.onChange(accountChanged)
    const row: EnginePeerRow = {
      localId: node,
      ownEnrollment: 'enroll-1',
      endpoint,
      fingerprint: 'fp',
      grant: 'grant-1',
      name: 'AGIbook',
      state: 'connected',
      pairedAt: 1,
      source: 'account',
      computerBinding: 'b'.repeat(64),
      ...overrides
    }
    const helper = {
      features: () => ['account-access'],
      onEvent: () => () => undefined,
      request: vi.fn(async (op: string) => {
        if (op === 'account.status') return { state: opts.accountState ?? 'active' }
        if (op === 'account.devices') return { members: opts.members ?? [{ identity: endpoint, endpoint, kind: 'computer', platform: 'win32' }] }
        if (op === 'account.pending') return { pending: [] }
        return {}
      })
    }
    account.attach(helper as never)
    const service = Object.create(NetEngineService.prototype) as NetEngineService & {
      storedPairings: () => unknown
      plus: { account: EngineAccount }
    }
    service.plus = { account }
    service.storedPairings = () => ({
      get: (id: NodeId) => (id === node ? row : undefined),
      computerColumn: (id: NodeId) => (id === node ? opts.computerColumn : undefined)
    })
    return { service, account, accountChanged, helper, row }
  }

  it.each([
    ['wrong account / manual pairing with no account grant', { source: undefined, computerBinding: undefined, accountGrant: undefined }, { computerColumn: computerId }],
    ['phone deviceKind', { deviceKind: 'phone' as const }, { computerColumn: computerId }],
    ['ACCOUNT_PHONE grant only', { source: undefined, computerBinding: undefined, accountGrant: ACCOUNT_PHONE }, { computerColumn: computerId }],
    ['missing hello computer proof', {}, { computerColumn: undefined }],
    ['proofRefused set', { proofRefused: { reason: 'computer_changed', at: 1 } }, { computerColumn: computerId }],
    ['leaving pairing', { leaving: 'asking' as const }, { computerColumn: computerId }],
    ['notAccepted pairing', { notAccepted: true }, { computerColumn: computerId }],
    ['non-serving state', { state: 'removed' as const }, { computerColumn: computerId }],
    ['not listed in account.devices', {}, { computerColumn: computerId, members: [] }],
    ['blocked in account.devices', {}, { computerColumn: computerId, members: [{ identity: endpoint, endpoint, kind: 'computer', platform: 'win32', blocked: true }] }],
    ['signed out', {}, { computerColumn: computerId, accountState: 'signed_out' }]
  ])('rejects %s', async (_label, rowPatch, opts) => {
    const t = makeService(rowPatch, opts)
    await t.account.refresh()
    expect(t.service.accountComputerPairing(node)).toBeUndefined()
  })

  it('accepts a verified same-account computer, changes pairing on rebind, and fires onAccountChange on sign-out', async () => {
    const t = makeService({}, { computerColumn: computerId })
    await t.account.refresh()
    const first = t.service.accountComputerPairing(node)
    expect(first?.device).toBe(computerId)
    expect(first?.pairing).toBeTruthy()
    t.row.computerBinding = 'd'.repeat(64)
    expect(t.service.accountComputerPairing(node)?.pairing).not.toBe(first!.pairing)
    t.helper.request.mockImplementation(async (op: string) => {
      if (op === 'account.status') return { state: 'signed_out' }
      return { members: [], pending: [] }
    })
    const callsBefore = t.accountChanged.mock.calls.length
    await t.account.refresh()
    expect(t.accountChanged.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(t.service.accountComputerPairing(node)).toBeUndefined()
  })
})

describe('computer personal bot authority and journal execution', () => {
  const groupId = 'a'.repeat(32)
  const spaceId = '5'.repeat(32)
  const memberId = 'b'.repeat(32)
  const botId = 'c'.repeat(32)
  const channelId = 'e'.repeat(32)
  const nativeSnapshot = 'd'.repeat(64)
  const baseInput = { spaceId, channelId, mousseBotId: 'pip', about: 'Hello', opId: 'op-1', skills: ['plan'], abilities: [] }
  const localInput = { groupId, channelId, mousseBotId: 'pip', about: 'Hello', opId: 'op-1', skills: ['plan'], abilities: [] }

  async function personalFixture(opts: {
    guest?: boolean
    owner?: string
    current?: boolean
    reserve?: () => Record<string, unknown>
    confirm?: () => Promise<Record<string, unknown>>
    end?: (reason: string) => Record<string, unknown>
    runner?: Record<string, unknown>
  } = {}) {
    const node = newId('node') as NodeId
    const period = new AbortController()
    const privateBots = new Set<string>(['secret'])
    const peer: ComputerPeer = {
      caller: { node, user: 'owner', starter: node, fullControl: false },
      agent: false,
      computerName: 'AGIbook',
      lifetime: period.signal,
      evidence: () => ({ device: 'comp-a', computer: 'comp-b', pairing: 'pair-1' }),
      isBotPrivate: (id) => privateBots.has(id)
    }
    const identity = {
      profileId: '2'.repeat(32),
      ownerId: '3'.repeat(64),
      epoch: '4'.repeat(64),
      groupId,
      actor: { memberId, stay: memberId }
    }
    const skill = { id: 'plan', name: 'Plan', version: '1', text: 'Private skill instructions' }
    const roster = {
      groupId,
      owner: opts.owner ?? memberId,
      groupOwner: botId,
      roles: [],
      rolesVersion: 4,
      current: opts.current ?? true,
      members: [
        { memberId, stay: memberId, ...(opts.guest ? { guest: true } : {}) },
        { memberId: botId, stay: botId }
      ],
      joined: [] as string[],
      snapshotId: nativeSnapshot
    }
    const inFlight = new Map<string, ComputerFlight>()
    const send = vi.fn(async (op: PersonalOp, params: Record<string, unknown>, _signal?: AbortSignal, _guard?: () => boolean): Promise<Record<string, unknown>> => {
      switch (op) {
        case 'groups.owner.session': return structuredClone(identity)
        case 'groups.personal.list': return roster
        case 'groups.personal.phone.reserve':
          return opts.reserve ? opts.reserve() : { state: 'confirm_on_computer', expires: Date.now() + 600_000 }
        case 'groups.personal.phone.confirm':
          return opts.confirm ? await opts.confirm() : { state: 'added', botId }
        case 'groups.personal.phone.end':
          return opts.end ? opts.end(String(params.reason)) : { state: 'refused', reason: params.reason }
        case 'groups.rights.read':
          return {
            groupId, botId, personal: true, canEdit: true, groupOwner: 'f'.repeat(32),
            set: true, version: 2, rolesVersion: 4, about: 'Hello', agreements: [],
            skills: [{ id: 'plan', on: true }],
            abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to: [] }],
            ...(params.includeRunner && opts.runner ? { runner: opts.runner } : {})
          }
        default:
          throw Error(op)
      }
    })
    const admitted = vi.fn(async () => {})
    const live = await livePersonal(
      {
        profileId: 'p',
        groupId,
        methods: [...admissionOps, ...phoneOps, 'groups.rights.read', 'groups.rights.save'],
        lifetime: new AbortController().signal,
        send,
        current: () => true
      },
      {
        admitted,
        chat: { list: () => ({ bots: [
          { id: 'pip', name: 'Pip', look: { colour: 'teal', accessory: 'glasses' } },
          { id: 'secret', name: 'Secret' }
        ] }) },
        choices: async () => ({
          skills: [skill],
          calendars: [{ id: '1'.repeat(64), name: 'Work', tools: { free_busy: { name: 'Cal', account: 'PRIVATE', digest: '9'.repeat(64) } } }],
          enabled: ['answer', 'free_busy']
        })
      }
    )
    const list = () => live.computer(peer, spaceId, LIST, { spaceId }, inFlight)
    const add = (input: Record<string, unknown>) => live.computer(peer, spaceId, ADD, input, inFlight)
    return { live, peer, period, privateBots, identity, send, admitted, inFlight, list, add, roster }
  }

  it('validates shapes strictly with spaceId on the wire and keeps desktop groups.personal.* input rules unchanged', () => {
    expect(validComputerProposal(LIST, { spaceId })).toBe(true)
    expect(validComputerProposal(LIST, { groupId })).toBe(false)
    expect(validComputerProposal(LIST, { spaceId, groupId })).toBe(false)
    expect(validComputerProposal(LIST, { spaceId, memberId })).toBe(false)
    expect(validComputerProposal(ADD, { ...baseInput, snapshotId: '0'.repeat(64) })).toBe(true)
    expect(validComputerProposal(ADD, { ...localInput, snapshotId: '0'.repeat(64) })).toBe(false)
    expect(validComputerProposal(ADD, { ...baseInput, groupId, snapshotId: '0'.repeat(64) })).toBe(false)
    expect(validComputerProposal(ADD, { ...baseInput, snapshotId: '0'.repeat(64), memberId })).toBe(false)
    expect(validPermissionInput('groups.personal.list', { groupId })).toBe(true)
    expect(validPermissionInput('groups.personal.add', { ...localInput, snapshotId: '0'.repeat(64) })).toBe(true)
  })

  it('lists public choices without B local template.groupId, private skill text or calendar account labels', async () => {
    const t = await personalFixture()
    const reply = (await t.list()) as { template: Record<string, unknown> }
    expect(reply).toMatchObject({ rolesVersion: 4, bots: [{ mousseBotId: 'pip', name: 'Pip', joined: false }] })
    expect(reply.template).not.toHaveProperty('groupId')
    expect(reply).not.toHaveProperty('joinedElsewhere')
    expect(JSON.stringify(reply)).not.toContain('secret')
    expect(JSON.stringify(reply)).not.toContain('Secret')
    expect(JSON.stringify(reply)).not.toContain('Private skill instructions')
    expect(JSON.stringify(reply)).not.toContain('PRIVATE')
  })

  it('allows a Use (read) caller to list and add a bot never shared with it, while hiding and refusing private bots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-computer-privacy-'))
    try {
      const privacy = new BotPrivacyStore(dir)
      // Shared with another computer only — NOT with comp-a — yet NOT private.
      privacy.setDeviceChoice('pip', { mode: 'chosen', nodes: ['other-computer'] })
      privacy.set('secret', true)
      expect(privacy.allows('pip', 'comp-a')).toBe(false)
      expect(privacy.private('pip')).toBe(false)
      expect(privacy.private('secret')).toBe(true)

      const t = await personalFixture()
      t.peer.isBotPrivate = (id) => privacy.private(id)
      const choices = (await t.list()) as { snapshotId: string; bots: Array<{ mousseBotId: string }> }
      expect(choices.bots.map((bot) => bot.mousseBotId)).toEqual(['pip'])
      await expect(t.add({ ...baseInput, mousseBotId: 'secret', snapshotId: choices.snapshotId })).rejects.toMatchObject({ code: 'not_available' })
      expect(t.send.mock.calls.some(([op]) => op.startsWith('groups.personal.phone.'))).toBe(false)
      expect(await t.add({ ...baseInput, snapshotId: choices.snapshotId })).toEqual({ state: 'added', botId })
      expect(t.admitted).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('cancels the commit guard and discards the late reply when a bot is made private mid-add', async () => {
    const t = await personalFixture()
    const choices = (await t.list()) as { snapshotId: string }
    const req = { ...baseInput, snapshotId: choices.snapshotId }
    const gate = Promise.withResolvers<Record<string, unknown>>()
    let confirmGuard: (() => boolean) | undefined
    const base = t.send.getMockImplementation()!
    t.send.mockImplementation(async (op, params, signal, guard) => {
      if (op === 'groups.personal.phone.confirm') {
        confirmGuard = guard
        return gate.promise
      }
      return base(op, params, signal, guard)
    })
    const pending = t.add(req)
    const waiter = t.add(req)
    await vi.waitFor(() => expect(confirmGuard).toBeTypeOf('function'))
    expect(confirmGuard!()).toBe(true)
    t.privateBots.add('pip')
    expect(confirmGuard!()).toBe(false)
    gate.resolve({ state: 'added', botId })
    await expect(pending).rejects.toMatchObject({ code: 'not_available' })
    await expect(waiter).rejects.toMatchObject({ code: 'not_available' })
    await expect(t.add(req)).rejects.toMatchObject({ code: 'not_available' })
    expect(t.admitted).not.toHaveBeenCalled()
  })

  it('adds without prompting on B and starts the responder on B, even if responder startup fails', async () => {
    const t = await personalFixture()
    const choices = (await t.list()) as { snapshotId: string }
    t.admitted.mockRejectedValueOnce(new Error('No model'))
    expect(await t.add({ ...baseInput, snapshotId: choices.snapshotId })).toEqual({ state: 'added', botId })
    expect(t.admitted).toHaveBeenCalledTimes(1)
    expect(t.send.mock.calls.filter(([op]) => op === 'groups.personal.phone.confirm')).toHaveLength(1)
  })

  it('refuses when B is not a current non-guest owner in the Group', async () => {
    for (const bad of [{ guest: true }, { owner: botId }, { current: false }]) {
      const t = await personalFixture(bad)
      await expect(t.list()).rejects.toMatchObject({ code: 'not_available' })
      expect(t.send.mock.calls.some(([op]) => op === 'groups.personal.phone.confirm')).toBe(false)
    }
  })

  it('returns the added bot on an identical retry without adding twice, restores responder, and rejects changed intent', async () => {
    const runner = {
      channelId, mousseBotId: 'pip', opId: baseInput.opId,
      admission: { name: 'Pip', owner: memberId, about: baseInput.about, skills: [{ id: 'plan', text: 'Private skill instructions' }], grants: [] }
    }
    let reservedDigest: string | undefined
    let added = false
    const t = await personalFixture({
      runner,
      reserve: () => {
        if (added) return { state: 'added', botId }
        return { state: 'confirm_on_computer', expires: Date.now() + 600_000 }
      },
      confirm: async () => {
        added = true
        return { state: 'added', botId }
      }
    })
    const base = t.send.getMockImplementation()!
    t.send.mockImplementation(async (op, params) => {
      if (op === 'groups.personal.phone.reserve') {
        if (reservedDigest && reservedDigest !== params.digest) throw new DomainRpcError('id_conflict', 'mismatch')
        reservedDigest = String(params.digest)
      }
      return base(op, params)
    })
    const choices = (await t.list()) as { snapshotId: string }
    const req = { ...baseInput, snapshotId: choices.snapshotId }
    expect(await t.add(req)).toEqual({ state: 'added', botId })
    expect(await t.add(req)).toEqual({ state: 'added', botId })
    expect(t.send.mock.calls.filter(([op]) => op === 'groups.personal.phone.confirm')).toHaveLength(1)
    expect(t.admitted).toHaveBeenCalledTimes(2)
    await expect(t.add({ ...req, about: 'Changed' })).rejects.toMatchObject({ code: 'id_conflict' })
  })

  it('coalesces concurrent identical adds and rejects concurrent changed intent with id_conflict', async () => {
    const gate = Promise.withResolvers<Record<string, unknown>>()
    const t = await personalFixture({ confirm: () => gate.promise })
    const choices = (await t.list()) as { snapshotId: string }
    const req = { ...baseInput, snapshotId: choices.snapshotId }
    const first = t.add(req)
    const second = t.add(req)
    await vi.waitFor(() => expect(t.send.mock.calls.filter(([op]) => op === 'groups.personal.phone.confirm')).toHaveLength(1))
    await expect(t.add({ ...req, about: 'Changed' })).rejects.toMatchObject({ code: 'id_conflict' })
    gate.resolve({ state: 'added', botId })
    expect(await Promise.all([first, second])).toEqual([{ state: 'added', botId }, { state: 'added', botId }])
    expect(t.send.mock.calls.filter(([op]) => op === 'groups.personal.phone.confirm')).toHaveLength(1)
  })

  it('returns unknown when confirm fails or is uncertain without calling end()', async () => {
    const t = await personalFixture({ confirm: async () => { throw new Error('offline') } })
    const choices = (await t.list()) as { snapshotId: string }
    expect(await t.add({ ...baseInput, snapshotId: choices.snapshotId })).toEqual({ state: 'unknown' })
    expect(t.send.mock.calls.some(([op]) => op === 'groups.personal.phone.end')).toBe(false)
  })

  it('ends a stale snapshot as refused with stale_revision without confirming', async () => {
    const t = await personalFixture()
    const choices = (await t.list()) as { snapshotId: string }
    t.roster.rolesVersion = 5
    expect(await t.add({ ...baseInput, snapshotId: choices.snapshotId })).toEqual({ state: 'refused', reason: 'stale_revision' })
    expect(t.send.mock.calls.some(([op]) => op === 'groups.personal.phone.confirm')).toBe(false)
    expect(t.send.mock.calls.filter(([op]) => op === 'groups.personal.phone.end')).toHaveLength(1)
  })

  function serviceOnB(
    discovered: string[],
    entries: Array<{ groupId: string; spaceId: string }> = [{ groupId, spaceId }],
    opts: { told?: string[]; unjoined?: string[] } = {}
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-hosted-lookup-'))
    const permissionSession = vi.fn()
    const privateSession = vi.fn()
    const liveOwner = vi.fn()
    const call = vi.fn(async () => { throw new Error('unexpected native call') })
    const service = Object.create(GroupService.prototype) as GroupService & {
      watches: Map<string, unknown>
      discoveredIds: Set<string>
      setPassBroker: GroupService['setPassBroker']
      setListFilter: GroupService['setListFilter']
      setJoinedGroupLookup: GroupService['setJoinedGroupLookup']
      setGate: GroupService['setGate']
      call: typeof call
      permissionSession: typeof permissionSession
      privateSession: typeof privateSession
      liveOwner: typeof liveOwner
      computerRequest: GroupService['computerRequest']
    }
    // No window on B has the Group open.
    service.watches = new Map()
    service.discoveredIds = new Set(discovered)
    ;(service as unknown as { computerAdds: Map<string, unknown> }).computerAdds = new Map()
    service.setPassBroker = vi.fn()
    service.setListFilter = vi.fn()
    service.setGate = vi.fn()
    service.setJoinedGroupLookup = GroupService.prototype.setJoinedGroupLookup.bind(service)
    service.call = call
    service.permissionSession = permissionSession
    service.privateSession = privateSession
    service.liveOwner = liveOwner
    const hosted = new ManagedHosted(
      join(dir, 'managed.json'),
      {
        available: async () => true,
        linked: () => true,
        account: () => '1'.repeat(32),
        post: async () => ({ status: 200, body: new Uint8Array() })
      },
      service as never
    )
    const internal = hosted as unknown as {
      spaces: Map<string, string>
      told?: Set<string>
      unjoined: Map<string, string>
    }
    for (const entry of entries) internal.spaces.set(entry.groupId, entry.spaceId)
    if (opts.told) internal.told = new Set(opts.told)
    if (opts.unjoined) for (const s of opts.unjoined) internal.unjoined.set(s, '0'.repeat(32))
    const node = newId('node') as NodeId
    const period = new AbortController()
    const peer: ComputerPeer = {
      caller: { node, user: 'owner', starter: node, fullControl: false },
      agent: false,
      computerName: 'AGIbook',
      lifetime: period.signal,
      evidence: () => ({ device: 'comp-a', pairing: 'pair-1', computer: 'comp-b' }),
      isBotPrivate: () => false
    }
    return {
      service, hosted, peer, period, call, permissionSession, privateSession, liveOwner,
      cleanup: () => rmSync(dir, { recursive: true, force: true })
    }
  }

  it('returns not_in_group with joining: true without opening, joining, or binding a Group B only discovered', async () => {
    const t = serviceOnB([groupId], [{ groupId, spaceId }])
    try {
      await expect(t.service.computerRequest(LIST, { spaceId }, t.peer)).rejects.toMatchObject({
        code: 'not_in_group',
        details: { joining: true }
      })
      expect(t.call).not.toHaveBeenCalled()
      expect(t.permissionSession).not.toHaveBeenCalled()
      expect(t.privateSession).not.toHaveBeenCalled()
      expect(t.liveOwner).not.toHaveBeenCalled()
    } finally {
      t.cleanup()
    }
  })

  it('returns not_in_group with joining: true on a fresh start before ManagedHosted map is filled', async () => {
    const t = serviceOnB([], [])
    try {
      await expect(t.service.computerRequest(LIST, { spaceId }, t.peer)).rejects.toMatchObject({
        code: 'not_in_group',
        details: { joining: true }
      })
      expect(t.call).not.toHaveBeenCalled()
      expect(t.permissionSession).not.toHaveBeenCalled()
    } finally {
      t.cleanup()
    }
  })

  it('returns not_in_group without joining: true when populated map has no match for spaceId', async () => {
    const t = serviceOnB([], [{ groupId: '9'.repeat(32), spaceId: '8'.repeat(32) }], { told: ['8'.repeat(32)] })
    try {
      let caught: unknown
      try {
        await t.service.computerRequest(LIST, { spaceId }, t.peer)
      } catch (error) {
        caught = error
      }
      expect(caught).toMatchObject({ code: 'not_in_group' })
      expect((caught as DomainRpcError).details).toBeUndefined()
      expect(t.call).not.toHaveBeenCalled()
      expect(t.permissionSession).not.toHaveBeenCalled()
    } finally {
      t.cleanup()
    }
  })

  it('resolves cross-device spaceId past 16 joined Groups with zero native groups.list calls', async () => {
    const entries = Array.from({ length: 17 }, (_, i) => ({
      groupId: (i + 1).toString(16).padStart(32, '0'),
      spaceId: (i + 100).toString(16).padStart(32, '0')
    }))
    const target = entries[16]!
    const t = serviceOnB([], entries)
    try {
      const computer = vi.fn(async () => ({ bots: [] }))
      t.permissionSession.mockResolvedValue({ still: () => true, rights: true })
      t.privateSession.mockResolvedValue({ lifetime: new AbortController().signal })
      t.liveOwner.mockResolvedValue({ computer })
      await expect(t.service.computerRequest(LIST, { spaceId: target.spaceId }, t.peer)).resolves.toEqual({ bots: [] })
      const addWire = { ...baseInput, spaceId: target.spaceId, snapshotId: '0'.repeat(64) }
      await expect(t.service.computerRequest(ADD, addWire, t.peer)).resolves.toEqual({ bots: [] })
      expect(t.call).not.toHaveBeenCalled()
      expect(t.permissionSession).toHaveBeenCalledWith(target.groupId, t.peer.lifetime)
      expect(t.liveOwner).toHaveBeenCalledWith(target.groupId, expect.anything(), expect.anything())
      expect(computer).toHaveBeenCalledWith(t.peer, target.spaceId, LIST, { spaceId: target.spaceId }, expect.anything())
      expect(computer).toHaveBeenCalledWith(t.peer, target.spaceId, ADD, addWire, expect.anything())
    } finally {
      t.cleanup()
    }
  })

  it('drops the result on cancel during permissionSession without stopping the shared client or another watch', async () => {
    const t = serviceOnB([], [{ groupId, spaceId }])
    try {
      const stop = vi.fn()
      const gate = Promise.withResolvers<Record<string, unknown>>()
      const otherOp = Promise.withResolvers<Record<string, unknown>>()
      const activeWatch = { session: { stop }, windows: new Map() }
      t.service.watches.set('other-group', activeWatch)
      // Run real GroupService.permissionSession against a fake shared session so cancel cannot invoke stop().
      const fakeService = t.service as unknown as {
        disposed: boolean
        era: number
        session: unknown
        slots: { active: number }
        connect: () => unknown
        clientRequest: (op: string, params: unknown, opts: { still(): boolean }) => Promise<unknown>
      }
      const clientRequest = vi.fn(() => gate.promise)
      const sharedSession = { stop, over: false, listed: async () => ['groups.features', 'groups.roles', 'groups.rights.answer', 'groups.bots.reply.checked'] }
      fakeService.disposed = false
      fakeService.era = 1
      fakeService.session = sharedSession
      fakeService.slots = { active: 0 }
      fakeService.connect = () => sharedSession
      fakeService.clientRequest = clientRequest
      fakeService.permissionSession = GroupService.prototype.permissionSession.bind(t.service)

      const pendingComputer = t.service.computerRequest(LIST, { spaceId }, t.peer)
      const inFlightOther = otherOp.promise
      await vi.waitFor(() => expect(clientRequest).toHaveBeenCalledTimes(1))
      t.period.abort()
      gate.resolve({ methods: ['groups.roles.list', 'groups.rights.read'] })
      otherOp.resolve({ ok: true })
      await expect(pendingComputer).rejects.toMatchObject({ code: 'not_available' })
      await expect(inFlightOther).resolves.toEqual({ ok: true })
      expect(t.call).not.toHaveBeenCalled()
      expect(stop).not.toHaveBeenCalled()
      expect(t.service.watches.get('other-group')).toBe(activeWatch)
    } finally {
      t.cleanup()
    }
  })

  it('invalidates joinedGroupFor on leave even when the journal fails to load, and on remote prune', async () => {
    const otherGroupId = '6'.repeat(32)
    const otherSpaceId = '4'.repeat(32)
    const t = serviceOnB([], [
      { groupId, spaceId },
      { groupId: otherGroupId, spaceId: otherSpaceId }
    ], { told: [spaceId, otherSpaceId] })
    try {
      const internal = t.hosted as unknown as {
        load: () => unknown
        tell: (active: string[], pruned: number, complete: boolean, listed?: boolean) => void
        relist?: () => void
      }
      // 1. Journal load fails during leave: mapping is still dropped and no longer resolves or claims joining.
      const origLoad = internal.load.bind(t.hosted)
      internal.load = () => { throw new Error('unreadable journal') }
      t.hosted.left(groupId)
      internal.load = origLoad
      expect(t.hosted.joinedGroupFor(spaceId, new Set())).toEqual({ joining: false })
      await expect(t.service.computerRequest(LIST, { spaceId }, t.peer)).rejects.toMatchObject({ code: 'not_in_group' })

      ;(t.service as unknown as { relist: () => void }).relist = vi.fn()
      // 2. Group sync off: Plus lists nothing (no key 3), and this computer's joined Groups keep their mapping.
      internal.tell([], 0, true, false)
      expect(t.hosted.joinedGroupFor(otherSpaceId, new Set())).toEqual({ groupId: otherGroupId, joining: false })
      // 3. Plus lists the account's Groups and this one is gone: mapping is dropped.
      internal.tell([], 1, true, true)
      expect(t.hosted.joinedGroupFor(otherSpaceId, new Set())).toEqual({ joining: false })
      await expect(t.service.computerRequest(LIST, { spaceId: otherSpaceId }, t.peer)).rejects.toMatchObject({ code: 'not_in_group' })
    } finally {
      t.cleanup()
    }
  })

  it('forwards joining detail on not_in_group without leaking when caller authority drops', async () => {
    const t = await setup()
    t.groups.computerRequest.mockRejectedValueOnce(new DomainRpcError('not_in_group', 'joining', { joining: true }))
    expect(await t.call(LIST)).toMatchObject({ ok: false, error: { code: 'not_in_group', details: { joining: true } } })
    t.groups.computerRequest.mockRejectedValueOnce(new DomainRpcError('not_in_group', 'nope'))
    expect(await t.call(LIST)).toMatchObject({ ok: false, error: { code: 'not_in_group', details: { joining: false } } })
    t.groups.computerRequest.mockImplementationOnce(async () => {
      t.peersMap.delete(t.f.callerNode)
      t.pairingsChanged()
      throw new DomainRpcError('not_in_group', 'joining', { joining: true })
    })
    expect(await t.call(LIST)).toEqual(NOT)
  })

  it('serves a Group B joined, though no window on B has it open', async () => {
    const t = serviceOnB([])
    const computer = vi.fn(async () => ({ bots: [] }))
    t.permissionSession.mockResolvedValue({ still: () => true, rights: true })
    t.privateSession.mockResolvedValue({ lifetime: new AbortController().signal })
    t.liveOwner.mockResolvedValue({ computer })
    await expect(t.service.computerRequest(LIST, { spaceId }, t.peer)).resolves.toEqual({ bots: [] })
    expect(computer).toHaveBeenCalledTimes(1)
  })

  it('says not_in_group when B is not a member there, and passes other failures on as they are', async () => {
    const t = serviceOnB([])
    t.permissionSession.mockRejectedValueOnce(new DomainRpcError('access_denied', 'no'))
    await expect(t.service.computerRequest(LIST, { spaceId }, t.peer)).rejects.toMatchObject({ code: 'not_in_group' })
    t.permissionSession.mockRejectedValueOnce(new DomainRpcError('unavailable', 'later'))
    await expect(t.service.computerRequest(LIST, { spaceId }, t.peer)).rejects.toMatchObject({ code: 'unavailable' })
    expect(t.privateSession).not.toHaveBeenCalled()
  })

  it('discards the reply if B signs out / changes login during confirm or responder start', async () => {
    const t = await personalFixture()
    const choices = (await t.list()) as { snapshotId: string }
    t.admitted.mockImplementationOnce(async () => { t.identity.epoch = '9'.repeat(64) })
    expect(await t.add({ ...baseInput, snapshotId: choices.snapshotId })).toEqual({ state: 'unknown' })
  })

  it('refuses revocation mid-add and keeps domain separation from phone authority', async () => {
    const t = await personalFixture()
    const choices = (await t.list()) as { snapshotId: string }
    const gate = Promise.withResolvers<Record<string, unknown>>()
    const base = t.send.getMockImplementation()!
    t.send.mockImplementation(async (op, params) => op === 'groups.personal.phone.confirm' ? gate.promise : base(op, params))
    const pending = t.add({ ...baseInput, snapshotId: choices.snapshotId })
    await vi.waitFor(() => expect(t.send.mock.calls.some(([op]) => op === 'groups.personal.phone.confirm')).toBe(true))
    t.period.abort()
    gate.resolve({ state: 'added', botId })
    await expect(pending).rejects.toMatchObject({ code: 'not_available' })

    const node = newId('node') as NodeId
    expect(() => computerAuthority({ node, user: 'owner', starter: node, fullControl: false }, () => ({
      node, user: 'owner', kind: 'phone', device: 'd', pairing: 'p',
      computer: 'c', profileId: 'pf', login: 'l', spaceId, groupId, memberId, stay: memberId, signer: 's'
    }), false)).toThrow()
    expect(computerOutcome({ state: 'absent' })).toEqual({ state: 'unknown' })
    expect(computerOutcome({ state: 'refused', reason: 'stale' })).toEqual({ state: 'refused', reason: 'stale_revision' })
  })
})

describe('two linked daemons', () => {
  it('does not offer computer calls to an unproven computer or a phone', async () => {
    const t = await linked()
    const peers: ComputerGroupPeer[] = []
    Object.assign(t.owner.groups, {
      computerAvailable: async () => true,
      computerRequest: async (_method: string, _raw: unknown, peer: ComputerGroupPeer) => (peers.push(peer), { state: 'unknown' })
    })
    const info = async () => ((await t.session().rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 15_000 })) as { routed: Record<string, number> }).routed
    const ask = () => t.session().rpc(routedNetMethod(ADD), {}, { id: newId('rpc'), deadlineMs: 15_000 })
    // Without account grant + account.devices + hello computer proof, nothing is offered.
    expect((await info())[ADD]).toBeUndefined()
    expect(await ask()).toEqual(NOT)
    // A phone is never offered the computer calls.
    peersOf(t.ownerComputer).update(t.callerNode, { deviceKind: 'phone' })
    expect((await info())[ADD]).toBeUndefined()
    expect(await ask()).toEqual(NOT)
    expect(peers).toHaveLength(0)
  }, 60_000)
})
