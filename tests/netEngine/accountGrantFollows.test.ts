import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import { NetDatabase } from '../../src/mms/net/store/database'
import { EnginePairing } from '../../src/mms/netEngine/pairing'
import { EnginePeerStore } from '../../src/mms/netEngine/store'
import type { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import { Fabric, eventually, rowFor, type Computer } from './checks/harness'

let made = 0

describe('access under a Plus account grant', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)

  function computer(name: string, devices = fabric): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    devices.network.routes.set(identity, [`tcp://192.168.66.${++made}:47100`])
    devices.network.ports.set(identity, 47100)
    return devices.computer(name)
  }

  it('opt-out disconnects every automatic computer even when saving bot access fails', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    fabric.network.minor = 2
    fabric.network.features.push('account-computers')
    const owner = await computer('opt-out', fabric)
    const peers = [await computer('studio', fabric), await computer('laptop', fabric)]
    const engine = owner.mms.netEngine
    const helper = owner.fake!
    for (const [i, peer] of peers.entries()) {
      const grant = 9310 + i
      fabric.network.accountGrants.add(String(grant))
      fabric.network.computerBindings.set(String(grant), String(i + 1).repeat(64))
      fabric.network.grant(owner.endpoint, peer.endpoint, grant, 'work')
      helper.emit({ ev: 'account' })
      await eventually(() => expect(rowFor(owner, peer)?.grant).toBe(String(grant)))
    }
    const forget = vi.spyOn(owner.mms.botDeviceAccess, 'forgetDevice').mockImplementationOnce(() => {
      throw new Error('bot write failed')
    })
    await expect(engine.setAutomaticComputers(false)).rejects.toThrow('bot write failed')
    expect(peers.filter((peer) => rowFor(owner, peer)).map((peer) => peer.endpoint)).toEqual([])
    await eventually(() => expect(owner.fake).not.toBe(helper))
    expect(engine.helperEnvironment().MOUSSE_NET_ACCOUNT_COMPUTERS).toBe('0')
    expect(forget).toHaveBeenCalledTimes(2)
    await engine.setAutomaticComputers(false)
    expect(forget).toHaveBeenCalledTimes(3)
    expect(forget.mock.calls[2]).toEqual(forget.mock.calls[0])
  }, 120_000)

  it('an automatic computer gets both directions, limited runs and no bots until locally allowed', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    fabric.network.minor = 2
    fabric.network.features.push('account-computers')
    const owner = await computer('auto-owner', fabric)
    const caller = await computer('auto-caller', fabric)
    for (const endpoint of [owner.endpoint, caller.endpoint])
      fabric.network.relayed.set(endpoint, 'relay://relay-eu1.mousse.work:443')
    function allow(host: Computer, peer: Computer, grant: number, binding: string) {
      fabric.network.accountGrants.add(String(grant))
      fabric.network.computerBindings.set(String(grant), binding.repeat(64))
      fabric.network.grant(host.endpoint, peer.endpoint, grant, 'work')
      host.fake!.emit({ ev: 'account' })
    }
    allow(owner, caller, 9305, 'a')
    allow(caller, owner, 9306, 'b')
    await eventually(() => expect(rowFor(owner, caller)?.grant).toBe('9305'))
    await eventually(() => expect(rowFor(caller, owner)?.grant).toBe('9306'))
    const node = rowFor(owner, caller)!.localId
    const host = rowFor(caller, owner)!.localId
    const policy = (id = node) => owner.mms.net.runtime().policy.get(id)
    expect(policy()).toMatchObject({ maxPermissionMode: 'accept_edits', bots: 'off' })
    expect(rowFor(owner, caller)?.ways).toBeUndefined()
    expect(rowFor(caller, owner)?.ways).toBeUndefined()
    // The helper's keeper reports both paths without a desktop pairing or dial.
    fabric.network.dial(caller.fake!, owner.endpoint)
    fabric.network.dial(owner.fake!, caller.endpoint)
    await eventually(() => expect(caller.mms.netEngine.online(host)).toBe(true))
    await eventually(() => expect(owner.mms.netEngine.online(node)).toBe(true))
    expect(owner.mms.netEngine.status().devices.find((d) => d.node === node)?.route).toBe('relay')
    const client = caller.mms.netEngine.client(host)
    // Account access cannot be turned into a permanent outgoing peer by sending pairback.
    await expect(client.pairback({ routes: [] }, 5_000)).rejects.toMatchObject({ code: 'bad_request' })
    await expect(client.rpc('bridge.bots.open', {}, { id: newId('rpc'), deadlineMs: 10_000 }))
      .rejects.toMatchObject({ details: { reason: 'bots_off' } })
    const job = owner.mms.scheduled.createJob({
      name: 'Full access', prompt: 'test', schedule: { kind: 'manual' }, permissionMode: 'full', permissionCeiling: 'full'
    })
    await expect(caller.dispatch('scheduled.run', { id: `${host}:${job.id}` }))
      .rejects.toMatchObject({ code: 'permission_mode_above_ceiling' })
    const elevated = { maxPermissionMode: 'full', bots: 'use' } as const
    await expect(owner.mms.netEngine.setPolicy(node, elevated, () => {})).rejects.toMatchObject({ code: 'forbidden' })
    await owner.dispatch('bridge.policy', { node, ...elevated }, true)
    expect(policy()).toMatchObject(elevated)
    allow(owner, caller, 9307, 'c')
    await eventually(() => expect(rowFor(owner, caller)?.grant).toBe('9307'))
    const next = rowFor(owner, caller)!.localId
    expect(next).not.toBe(node)
    expect(rowFor(owner, caller)?.computerBinding).toBe('c'.repeat(64))
    expect(policy(next)).toMatchObject({ maxPermissionMode: 'accept_edits', bots: 'off' })
    const engine = owner.mms.netEngine
    expect(engine.status().devices.find((d) => d.node === next)).toMatchObject({ automaticComputer: true })
    expect(engine.helperEnvironment().MOUSSE_NET_ACCOUNT_COMPUTERS).toBe('1')
    await owner.dispatch('bridge.policy', { node: next, blocked: true }, true)
    expect(policy(next).blocked).toBe(true)
    await owner.dispatch('netEngine.account.automaticComputers', { on: false }, true)
    expect(engine.helperEnvironment().MOUSSE_NET_ACCOUNT_COMPUTERS).toBe('0')
    expect(rowFor(owner, caller)).toBeUndefined()
    expect(engine.online(next)).toBe(false)
    await eventually(() => expect(engine.status().automaticComputers).toBe(false))
    await owner.dispatch('netEngine.account.automaticComputers', { on: true }, true)
    await eventually(() => expect(engine.status().automaticComputers).toBe(true))
    // The restarted helper verifies the list and issues a fresh grant for the same membership.
    allow(owner, caller, 9308, 'c')
    await eventually(() => expect(rowFor(owner, caller)?.computerBinding).toBe('c'.repeat(64)))
    const returning = rowFor(owner, caller)!.localId
    expect(returning).not.toBe(next)
    expect(policy(returning)).toMatchObject({ blocked: true, bots: 'off', maxPermissionMode: 'accept_edits' })
    await owner.dispatch('bridge.policy', { node: returning, blocked: false }, true)
    expect(policy(returning).blocked).toBe(false)
  }, 120_000)

  /**
   * The owner and a phone whose grant there the account holds; then the helper lets it in again as `grant`, at the
   * role it held (a role edit would close its connections, which is not what this checks).
   */
  async function letInAgain(name: string, grant: number) {
    const owner = await computer(`${name}-owner`),
      phone = await computer(`${name}-phone`)
    const { ownerOnCaller } = await fabric.pair(owner, phone)
    const held = fabric.network.grantsAt(owner.endpoint).find((item) => item.caller === phone.endpoint)!
    fabric.network.accountGrants.add(String(held.grant))
    fabric.network.accountGrants.add(String(grant))
    fabric.network.grant(owner.endpoint, phone.endpoint, grant, held.role)
    return { owner, phone, ownerOnCaller }
  }

  it('serves a connection after the account projects its explicit grant', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('next-conn', 9301)
    const release = owner.fake!.hold('grants.list')
    owner.fake!.emit({ ev: 'account' })
    try {
      await fabric.restartHelper(phone)
      await eventually(() => expect(owner.fake!.requests.some((request) => request.op === 'grants.list')).toBe(true))
      expect(rowFor(owner, phone)!.grant).not.toBe('9301')
    } finally {
      release()
    }
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9301'))
    await fabric.connect(phone, ownerOnCaller)
    const project = await eventually(() => phone.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() }))
    expect((project.project ?? project).id).toBeTruthy()
  }, 120_000)

  it('reached only through the Mousse relay, it is served and keeps getting answers past ten seconds', async () => {
    const { owner, phone, ownerOnCaller } = await letInAgain('relay', 9304)
    // From here the phone reaches the computer only through the Mousse relay, as an account phone does.
    fabric.network.relayed.set(owner.endpoint, 'relay://relay-eu1.mousse.work:443')
    owner.fake!.emit({ ev: 'account' })
    await fabric.restartHelper(phone)
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9304'))
    await eventually(() => expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true), 30_000)
    const node = rowFor(owner, phone)!.localId
    expect(owner.mms.netEngine.status().devices.find((row) => row.node === node)?.route).toBe('relay')
    // Answers keep coming for more than ten seconds: nothing refuses or closes the session after its hello.
    const path = fabric.folder()
    const until = Date.now() + 12_000
    while (Date.now() < until) {
      const project = await phone.dispatch('projects.open', { node: ownerOnCaller, path })
      expect((project.project ?? project).id).toBeTruthy()
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
    expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true)
  }, 120_000)

  it('a connection whose wait ends with its row replaced is attached again under the new row', async () => {
    const owner = await computer('replaced-owner'),
      phone = await computer('replaced-phone')
    const { ownerOnCaller } = await fabric.pair(owner, phone)
    const old = rowFor(owner, phone)!
    const held = fabric.network.grantsAt(owner.endpoint).find((item) => item.caller === phone.endpoint)!
    // The pairing event publishes the replacement before its connection is served.
    fabric.network.grant(owner.endpoint, phone.endpoint, 9303, held.role)
    owner.fake!.emit({ ev: 'enrolled', identity: phone.endpoint, grant: 9303, name: 'Phone' })
    await fabric.restartHelper(phone)
    await eventually(() => expect(rowFor(owner, phone)).toMatchObject({ grant: '9303' }))
    expect(rowFor(owner, phone)!.localId).not.toBe(old.localId)
    // On the connection its restarted helper brought up, not a new dial.
    await eventually(() => expect(phone.mms.netEngine.online(ownerOnCaller)).toBe(true), 30_000)
    const project = await eventually(() => phone.dispatch('projects.open', { node: ownerOnCaller, path: fabric.folder() }))
    expect((project.project ?? project).id).toBeTruthy()
  }, 120_000)

  it('takes the new grant when the account list arrives, before the phone connects again', async () => {
    const { owner, phone } = await letInAgain('list', 9302)
    owner.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(owner, phone)!.grant).toBe('9302'))
  }, 120_000)
})

describe('account-computer row stability across reconcileGrants', () => {
  const ENDPOINT = '04'.padEnd(130, 'ab')
  const BINDING_A = 'a'.repeat(64)
  const BINDING_B = 'b'.repeat(64)

  // Inputs: reconcile trigger (startup, account event, sign-out), account.status (absent, off, error,
  // signed_out, active), grants.list (empty, same binding with new grant id, new binding), account.devices
  // (includes endpoint, excludes endpoint).
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-acct-stable-'))
    const db = new NetDatabase({ profileDir: dir })
    const peers = new EnginePeerStore(db)
    const policies = new Map<NodeId, Record<string, unknown>>()
    const tornDown: NodeId[] = []
    const row = peers.add({
      endpoint: ENDPOINT,
      fingerprint: 'fp',
      grant: '10',
      name: 'Mac mini',
      state: 'connected',
      source: 'account',
      computerBinding: BINDING_A,
      pairedAt: 1
    })
    policies.set(row.localId, { maxPermissionMode: 'full', bots: 'use' })
    let currentHelper: EngineHelper | undefined
    const pairing = new EnginePairing({
      peers,
      helper: () => currentHelper,
      sessions: {} as never,
      teardown: (node) => tornDown.push(node),
      changed: () => {},
      automaticComputers: () => true,
      levelSaved: (node) => policies.has(node),
      applyAccess: (node, access) => {
        policies.set(node, { ...access })
      },
      resetPolicy: (r) => {
        policies.delete(r.localId)
      }
    } as never)
    const makeHelper = (replies: {
      grants: Array<Record<string, unknown>>
      status?: Record<string, unknown> | (() => Record<string, unknown>)
      members?: Array<Record<string, unknown>>
    }): EngineHelper =>
      ({
        has: (feature: string) => feature === 'account-computers',
        claim: () => {},
        reattach: () => {},
        request: async (op: string) => {
          if (op === 'grants.list') return { grants: replies.grants }
          if (op === 'account.status')
            return (typeof replies.status === 'function' ? replies.status() : replies.status) ?? {}
          if (op === 'account.devices') return replies.members ? { members: replies.members } : {}
          return {}
        }
      }) as unknown as EngineHelper
    const use = (h: EngineHelper) => {
      currentHelper = h
      return h
    }
    const close = () => {
      pairing.stop()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
    return { row, peers, policies, tornDown, pairing, makeHelper, use, close }
  }

  it('keeps the row and policy when grants are empty before Plus answers', async ({ onTestFinished }) => {
    const s = setup()
    onTestFinished(s.close)
    const helper = s.use(s.makeHelper({ grants: [] }))
    await s.pairing.reconcileGrants(helper, false, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected',
      computerBinding: BINDING_A,
      grant: '10'
    })
    expect(s.policies.get(s.row.localId)).toEqual({ maxPermissionMode: 'full', bots: 'use' })
    expect(s.tornDown).toEqual([])
    // Transient off / error states on account event also keep the row.
    for (const state of ['off', 'error']) {
      const h = s.use(s.makeHelper({ grants: [], status: { state } }))
      await s.pairing.reconcileGrants(h, true, false)
      expect(s.peers.get(s.row.localId)).toMatchObject({ localId: s.row.localId, state: 'connected' })
      expect(s.policies.get(s.row.localId)).toEqual({ maxPermissionMode: 'full', bots: 'use' })
    }
  })

  it('reuses the same node id when the grant returns with a new grant id and the same binding', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    await s.pairing.reconcileGrants(s.use(s.makeHelper({ grants: [] })), false, false)
    const returned = s.use(
      s.makeHelper({
        grants: [
          {
            grant: 99,
            identity: ENDPOINT,
            source: 'account',
            computer_binding: BINDING_A,
            role: 'work',
            expires_at: null
          }
        ],
        status: { state: 'active' },
        members: [{ identity: ENDPOINT, kind: 'computer' }]
      })
    )
    await s.pairing.reconcileGrants(returned, true, false)
    expect(s.peers.byEndpoint(ENDPOINT)).toMatchObject({
      localId: s.row.localId,
      grant: '99',
      computerBinding: BINDING_A
    })
    expect(s.policies.get(s.row.localId)).toEqual({ maxPermissionMode: 'full', bots: 'use' })
  })

  it.each([
    ['signedOut flag', true, true, undefined, undefined],
    ['account.status signed_out', true, false, { state: 'signed_out' }, undefined],
    ['startup recovery with account.status signed_out', false, false, { state: 'signed_out' }, undefined]
  ])('prunes the account-only row on authoritative removal (%s)', async (_, accountsOnly, signedOut, status, members) => {
    const s = setup()
    try {
      const helper = s.use(s.makeHelper({ grants: [], status, members }))
      await s.pairing.reconcileGrants(helper, accountsOnly, signedOut)
      expect(s.peers.byEndpoint(ENDPOINT)).toBeUndefined()
      expect(s.policies.has(s.row.localId)).toBe(false)
      expect(s.tornDown).toEqual([s.row.localId])
    } finally {
      s.close()
    }
  })

  it('ends the row of a computer the account lists no more, and keeps its access for its return', async ({ onTestFinished }) => {
    const s = setup()
    onTestFinished(s.close)
    const members = [{ identity: 'other', kind: 'computer' }]
    await s.pairing.reconcileGrants(s.use(s.makeHelper({ grants: [], status: { state: 'active' }, members })), true, false)
    await eventually(() => expect(s.peers.get(s.row.localId)?.state).toBe('ended'))
    expect(s.peers.get(s.row.localId)?.ended?.why).toBe('signed_out_there')
    expect(s.peers.byEndpoint(ENDPOINT)).toBeUndefined()
    expect(s.policies.get(s.row.localId)).toEqual({ maxPermissionMode: 'full', bots: 'use' })
    expect(s.tornDown).toEqual([s.row.localId])
  })

  it('replaces the row with a fresh node id and default policy when the binding changes', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    const helper = s.use(
      s.makeHelper({
        grants: [
          {
            grant: 42,
            identity: ENDPOINT,
            source: 'account',
            computer_binding: BINDING_B,
            role: 'work',
            expires_at: null
          }
        ],
        status: { state: 'active' },
        members: [{ identity: ENDPOINT, kind: 'computer' }]
      })
    )
    await s.pairing.reconcileGrants(helper, true, false)
    const next = s.peers.byEndpoint(ENDPOINT)!
    expect(next).toMatchObject({
      grant: '42',
      computerBinding: BINDING_B
    })
    expect(next.localId).not.toBe(s.row.localId)
    expect(s.policies.has(s.row.localId)).toBe(false)
    expect(s.policies.get(next.localId)).toMatchObject({ maxPermissionMode: 'accept_edits', bots: 'off' })
    expect(s.tornDown).toEqual([s.row.localId])
  })

  it('keeps the row when the device list expires between status read and list replies', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    let statusCalls = 0
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () =>
          ++statusCalls === 1
            ? { state: 'active', account: 'ab', epoch: 1, sequence: 5 }
            : { state: 'error', why: 'expired' },
        members: []
      })
    )
    await s.pairing.reconcileGrants(helper, true, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected',
      computerBinding: BINDING_A
    })
    expect(s.policies.get(s.row.localId)).toEqual({ maxPermissionMode: 'full', bots: 'use' })
    expect(s.tornDown).toEqual([])
    expect(statusCalls).toBe(2)
  })

  it('keeps the row when a renewal restores the same sequence with a later notAfter after empty reads', async ({
    onTestFinished
  }) => {
    const s = setup()
    onTestFinished(s.close)
    let statusCalls = 0
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () =>
          ++statusCalls === 1
            ? { state: 'active', account: 'ab', epoch: 1, sequence: 5, notAfter: 1000 }
            : { state: 'active', account: 'ab', epoch: 1, sequence: 5, notAfter: 2000 },
        members: []
      })
    )
    await s.pairing.reconcileGrants(helper, true, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected',
      computerBinding: BINDING_A
    })
    expect(s.policies.get(s.row.localId)).toEqual({ maxPermissionMode: 'full', bots: 'use' })
    expect(s.tornDown).toEqual([])
    expect(statusCalls).toBe(2)
  })

  it('retries startup recovery when account status starts off and settles signed_out with no event', async ({
    onTestFinished
  }) => {
    vi.useFakeTimers()
    const s = setup()
    onTestFinished(() => {
      s.close()
      vi.useRealTimers()
    })
    let state = 'off'
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () => ({ state })
      })
    )
    await s.pairing.reconcileGrants(helper, false, false)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected'
    })
    // Helper task settles signed_out without publishing an event.
    state = 'signed_out'
    await vi.advanceTimersByTimeAsync(1_000)
    expect(s.peers.byEndpoint(ENDPOINT)).toBeUndefined()
    expect(s.policies.has(s.row.localId)).toBe(false)
    expect(s.tornDown).toEqual([s.row.localId])
  })

  it('stops startup off retries after 15 attempts when status never settles', async ({
    onTestFinished
  }) => {
    vi.useFakeTimers()
    const s = setup()
    onTestFinished(() => {
      s.close()
      vi.useRealTimers()
    })
    let statusCalls = 0
    const helper = s.use(
      s.makeHelper({
        grants: [],
        status: () => {
          statusCalls += 1
          return { state: 'off' }
        }
      })
    )
    await s.pairing.reconcileGrants(helper, false, false)
    await vi.advanceTimersByTimeAsync(20_000)
    // Initial startup check + 15 bounded retries.
    expect(statusCalls).toBe(16)
    expect(s.peers.get(s.row.localId)).toMatchObject({
      localId: s.row.localId,
      state: 'connected'
    })
  })
})
