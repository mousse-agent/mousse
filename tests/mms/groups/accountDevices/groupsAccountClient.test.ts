import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { GroupService } from '../../../../src/mms/groups/GroupService'
import { chatMethods } from '../../../../src/mms/groups/validation'
import {
  GROUPS_FEATURES_ACCOUNT_DEVICES_OPT_IN,
  GroupsAccountClient,
  createGroupsAccountClientPort,
  readGroupAccountDevicesFeatures
} from '../../../../src/mms/groups/accountDevices'
import { jsonFrame } from '../../../../src/mms/netEngine/helper/appChannel'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'

const frame = (value: unknown) => Buffer.from(jsonFrame(value))

class FakeChild extends EventEmitter {
  requests: Array<{ id: number; op: string; input: Record<string, unknown> }> = []
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      this.requests.push(JSON.parse(bytes.subarray(5).toString()) as { id: number; op: string; input: Record<string, unknown> })
      done()
    }
  })
  stdout = new PassThrough()
  kill = vi.fn((_signal?: NodeJS.Signals) => this.emit('close'))
  receive(value: unknown) {
    this.stdout.emit('data', frame(value))
  }
}

function startService(capabilities: readonly string[] = ['groups.list', 'groups.account']) {
  const child = new FakeChild()
  const groups = new GroupService('p1', 'profile-root', vi.fn(), () => child)
  let nextId = 2
  const handshake = async () => {
    const first = groups.call('groups.list', {})
    child.receive({ re: 1, result: { version: 2, capabilities } })
    await vi.waitFor(() => expect(child.requests).toHaveLength(2))
    child.receive({ re: nextId++, result: { groups: [] } })
    await first
  }
  const replyNext = async (expectedOp: string, response: { result: unknown } | { error: string }) => {
    const id = nextId++
    await vi.waitFor(() => expect(child.requests.at(-1)).toMatchObject({ id, op: expectedOp }))
    const sent = child.requests.at(-1)!
    child.receive({ re: id, ...response })
    return sent
  }
  return { child, groups, handshake, replyNext }
}

const HANDLE = 'local-group-1'
const GROUP = '1'.repeat(32)
const MEMBER = '2'.repeat(32)
const DEVICE = '3'.repeat(32)
const TAG = '4'.repeat(32)
const TAG_KEY_ID = '5'.repeat(32)
const TICKET_ID = '6'.repeat(32)
const SECRET = '7'.repeat(64)
const SERVER_FP = '8'.repeat(64)
const CHALLENGE = 'c'.repeat(64)
const OP_ID = 'op-redeem-1'
const LIST_B64 = 'AQID'
const CHAIN_B64 = ['BAUG', 'BwgJ']
const BINDING_B64 = 'CgsM'
const ENVELOPE_B64 = 'DQ4P'
const DEVICE_KEY_B64 = 'EAIR'
const FRESH_UNTIL = 1_800_086_500_000

describe('GroupsAccountClient over GroupService groups.account', () => {
  it('never exposes groups.account as a window capability', async () => {
    const { groups, handshake } = startService()
    await handshake()
    const visible = await groups.capabilities()
    expect(visible).not.toContain('groups.account')
    await groups.close()
  })

  it('sends and parses the exact request and reply shapes for all 8 actions', async () => {
    const { groups, handshake, replyNext } = startService()
    await handshake()
    const client = new GroupsAccountClient(groups)

    // 1. register
    const registerCall = client.register({
      groupId: HANDLE,
      tag: TAG,
      tagKeyId: TAG_KEY_ID,
      binding: BINDING_B64,
      list: LIST_B64,
      chain: CHAIN_B64
    })
    const regSent = await replyNext('groups.account', {
      result: { groupId: HANDLE, group: GROUP, member: MEMBER, device: DEVICE, freshUntil: FRESH_UNTIL }
    })
    expect(regSent.input).toEqual({
      action: 'register',
      groupId: HANDLE,
      tag: TAG,
      tagKeyId: TAG_KEY_ID,
      binding: BINDING_B64,
      list: LIST_B64,
      chain: CHAIN_B64
    })
    expect(await registerCall).toEqual({
      groupId: HANDLE,
      group: GROUP,
      member: MEMBER,
      device: DEVICE,
      freshUntil: FRESH_UNTIL
    })

    // 2. refresh
    const refreshCall = client.refresh({ groupId: HANDLE, list: LIST_B64, chain: CHAIN_B64 })
    const refSent = await replyNext('groups.account', {
      result: { groupId: HANDLE, group: GROUP, freshUntil: FRESH_UNTIL }
    })
    expect(refSent.input).toEqual({ action: 'refresh', groupId: HANDLE, list: LIST_B64, chain: CHAIN_B64 })
    expect(await refreshCall).toEqual({ groupId: HANDLE, group: GROUP, freshUntil: FRESH_UNTIL })

    // 3. issue
    const issueCall = client.issue({ groupId: HANDLE, tag: TAG, ticketId: TICKET_ID, secret: SECRET })
    const issueSent = await replyNext('groups.account', {
      result: { groupId: HANDLE, group: GROUP, ticketId: TICKET_ID }
    })
    expect(issueSent.input).toEqual({ action: 'issue', groupId: HANDLE, tag: TAG, ticketId: TICKET_ID, secret: SECRET })
    expect(await issueCall).toEqual({ groupId: HANDLE, group: GROUP, ticketId: TICKET_ID })

    // 4. challenge
    const challengeCall = client.challenge({
      operationId: OP_ID,
      group: GROUP,
      member: MEMBER,
      server: SERVER_FP,
      ticketId: TICKET_ID
    })
    const chalSent = await replyNext('groups.account', {
      result: { operationId: OP_ID, group: GROUP, challenge: CHALLENGE, expires: 1_800_000_700_000, deviceKey: DEVICE_KEY_B64 }
    })
    expect(chalSent.input).toEqual({
      action: 'challenge',
      operationId: OP_ID,
      group: GROUP,
      member: MEMBER,
      server: SERVER_FP,
      ticketId: TICKET_ID
    })
    expect(await challengeCall).toEqual({
      operationId: OP_ID,
      group: GROUP,
      challenge: CHALLENGE,
      expires: 1_800_000_700_000,
      deviceKey: DEVICE_KEY_B64
    })

    // 5. redeem (active)
    const redeemCall = client.redeem({
      operationId: OP_ID,
      group: GROUP,
      member: MEMBER,
      server: SERVER_FP,
      ticketId: TICKET_ID,
      secret: SECRET,
      list: LIST_B64,
      chain: CHAIN_B64,
      binding: BINDING_B64,
      envelope: ENVELOPE_B64
    })
    const redeemSent = await replyNext('groups.account', {
      result: {
        operationId: OP_ID,
        groupId: HANDLE,
        group: GROUP,
        member: MEMBER,
        device: DEVICE,
        state: 'active',
        freshUntil: FRESH_UNTIL
      }
    })
    expect(redeemSent.input).toEqual({
      action: 'redeem',
      operationId: OP_ID,
      group: GROUP,
      member: MEMBER,
      server: SERVER_FP,
      ticketId: TICKET_ID,
      secret: SECRET,
      list: LIST_B64,
      chain: CHAIN_B64,
      binding: BINDING_B64,
      envelope: ENVELOPE_B64
    })
    expect(await redeemCall).toEqual({
      operationId: OP_ID,
      groupId: HANDLE,
      group: GROUP,
      member: MEMBER,
      device: DEVICE,
      state: 'active',
      freshUntil: FRESH_UNTIL
    })

    // 6. remove (strict: exactly groupId, group, revoked as 32 lowercase hex or null)
    const removeCall = client.remove({ groupId: HANDLE, tag: TAG })
    const removeSent = await replyNext('groups.account', {
      result: { groupId: HANDLE, group: GROUP, revoked: null }
    })
    expect(removeSent.input).toEqual({ action: 'remove', groupId: HANDLE, tag: TAG })
    expect(await removeCall).toEqual({ groupId: HANDLE, group: GROUP, revoked: null })

    const removeWithDevice = client.remove({ groupId: HANDLE, tag: TAG })
    await replyNext('groups.account', {
      result: { groupId: HANDLE, group: GROUP, revoked: DEVICE }
    })
    expect(await removeWithDevice).toEqual({ groupId: HANDLE, group: GROUP, revoked: DEVICE })

    for (const badRemove of [
      { groupId: HANDLE, group: GROUP },
      { groupId: HANDLE, group: GROUP, revoked: null, extra: true },
      { groupId: HANDLE, group: GROUP, revoked: 'not-hex' },
      { groupId: HANDLE, group: GROUP, revoked: 'A'.repeat(32) }
    ]) {
      const rejected = client.remove({ groupId: HANDLE, tag: TAG })
      await replyNext('groups.account', { result: badRemove })
      await expect(rejected).rejects.toMatchObject({ code: 'unavailable' })
    }

    // 7. signout.check
    const checkCall = client.signoutCheck({
      groupId: HANDLE,
      plan: { kind: 'transfer', successor: MEMBER, acceptance: 'ab'.repeat(32) }
    })
    const checkSent = await replyNext('groups.account', {
      result: { groupId: HANDLE, group: GROUP, ready: false, stranded: [TAG] }
    })
    expect(checkSent.input).toEqual({
      action: 'signout.check',
      groupId: HANDLE,
      plan: { kind: 'transfer', successor: MEMBER, acceptance: 'ab'.repeat(32) }
    })
    expect(await checkCall).toEqual({ groupId: HANDLE, group: GROUP, ready: false, stranded: [TAG] })

    // 8. signout.revoke
    const revokeCall = client.signoutRevoke({ group: GROUP, server: SERVER_FP, handoff: true })
    const revokeSent = await replyNext('groups.account', {
      result: { group: GROUP, state: 'handoff_needed', stranded: [TAG] }
    })
    expect(revokeSent.input).toEqual({ action: 'signout.revoke', group: GROUP, server: SERVER_FP, handoff: true })
    expect(await revokeCall).toEqual({ group: GROUP, state: 'handoff_needed', stranded: [TAG] })

    await groups.close()
  })

  it('retries a lost redeem reply with the same operationId and no envelope field', async () => {
    const { groups, handshake, replyNext } = startService()
    await handshake()
    const client = new GroupsAccountClient(groups)

    for (const state of ['suspended', 'revoked'] as const) {
      const retry = client.redeem({
        operationId: OP_ID,
        group: GROUP,
        member: MEMBER,
        server: SERVER_FP,
        ticketId: TICKET_ID,
        secret: SECRET,
        list: LIST_B64,
        chain: CHAIN_B64,
        binding: BINDING_B64
      })
      const sent = await replyNext('groups.account', {
        result: {
          operationId: OP_ID,
          group: GROUP,
          member: MEMBER,
          device: DEVICE,
          state,
          freshUntil: null
        }
      })
      expect(sent.input.operationId).toBe(OP_ID)
      expect(Object.hasOwn(sent.input, 'envelope')).toBe(false)
      expect(await retry).toEqual({
        operationId: OP_ID,
        group: GROUP,
        member: MEMBER,
        device: DEVICE,
        state,
        freshUntil: null
      })
    }

    await groups.close()
  })

  it('preserves every Spaces account error string without killing the child', async () => {
    const codes = [
      'issuer_suspended',
      'ticket_unknown',
      'current_list_needed',
      'fresh_proof_invalid',
      'tag_key_mismatch',
      'handoff_needed',
      'access_denied',
      'suspended',
      'revoked',
      'unsupported',
      'unreachable',
      'invalid',
      'storage_unavailable',
      'id_conflict'
    ] as const
    const { child, groups, handshake, replyNext } = startService()
    await handshake()
    const client = new GroupsAccountClient(groups)

    for (const code of codes) {
      const call = client.remove({ groupId: HANDLE, tag: TAG })
      await replyNext('groups.account', { error: code })
      const err = await call.catch((caught: unknown) => caught)
      expect(err, code).toBeInstanceOf(DomainRpcError)
      expect((err as DomainRpcError).code, code).toBe(code)
    }

    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it('ignores stale scope/epoch replies and leaves older clients without groups.account unsupported', async () => {
    const { child, groups, handshake } = startService()
    await handshake()
    let active = true
    const port = createGroupsAccountClientPort(groups, {
      resolveTarget: () => ({ operationId: OP_ID, group: GROUP, server: SERVER_FP }),
      still: () => active
    })

    const inFlight = port.redeemDeviceTicket({
      groupId: HANDLE,
      memberId: MEMBER,
      ticketId: TICKET_ID,
      secret: SECRET,
      list: LIST_B64,
      chain: CHAIN_B64,
      binding: BINDING_B64,
      envelope: ENVELOPE_B64
    })
    // Wait until the request is actually sent, then invalidate scope before the reply arrives.
    await vi.waitFor(() => expect(child.requests.at(-1)).toMatchObject({ id: 3, op: 'groups.account' }))
    active = false
    child.receive({
      re: 3,
      result: {
        operationId: OP_ID,
        groupId: HANDLE,
        group: GROUP,
        member: MEMBER,
        device: DEVICE,
        state: 'active',
        freshUntil: FRESH_UNTIL
      }
    })
    expect(await inFlight).toEqual({ ok: false, error: 'stale_scope' })
    await groups.close()

    // Older client without groups.account capability -> unsupported; access_denied stays unchanged.
    const older = startService(['groups.list'])
    await older.handshake()
    const olderClient = new GroupsAccountClient(older.groups)
    await expect(olderClient.remove({ groupId: HANDLE, tag: TAG })).rejects.toMatchObject({ code: 'unsupported' })
    const denied = older.groups.call('groups.list', {})
    await older.replyNext('groups.list', { error: 'access_denied' })
    await expect(denied).rejects.toMatchObject({ code: 'access_denied' })
    await older.groups.close()
  })
})

describe('readGroupAccountDevicesFeatures (mousse-spaces#261 opt-in)', () => {
  it('defaults to opted in now that SPACES_COMMIT includes #261, and with optIn=false sends no field while accepting old replies', async () => {
    expect(GROUPS_FEATURES_ACCOUNT_DEVICES_OPT_IN).toBe(true)
    const { groups, handshake, replyNext } = startService([...chatMethods, 'groups.features'])
    await handshake()

    const call = readGroupAccountDevicesFeatures(groups, HANDLE, false)
    const sent = await replyNext('groups.features', {
      result: { methods: ['groups.roles.list'], ownerTools: false, private: false }
    })
    expect(sent.input).toEqual({ groupId: HANDLE })
    expect(Object.hasOwn(sent.input, 'accountDevices')).toBe(false)
    expect(await call).toEqual([])

    const badMethods = readGroupAccountDevicesFeatures(groups, HANDLE, false)
    await replyNext('groups.features', { result: { methods: 'nope' } })
    await expect(badMethods).rejects.toMatchObject({ code: 'unavailable' })

    await groups.close()
  })

  it('sends accountDevices: true when opted in and follows the strict boolean reply', async () => {
    const { groups, handshake, replyNext } = startService([...chatMethods, 'groups.features'])
    await handshake()

    // true -> server echoed account-devices
    const yesCall = readGroupAccountDevicesFeatures(groups, HANDLE, true)
    const yesSent = await replyNext('groups.features', {
      result: { methods: ['groups.roles.list'], ownerTools: false, private: false, accountDevices: true }
    })
    expect(yesSent.input).toEqual({ groupId: HANDLE, accountDevices: true })
    expect(await yesCall).toEqual(['account-devices'])

    // false (including hosted Group) -> gate off
    const hostedCall = readGroupAccountDevicesFeatures(groups, HANDLE, true)
    await replyNext('groups.features', {
      result: { methods: ['groups.roles.list'], ownerTools: false, private: true, accountDevices: false }
    })
    expect(await hostedCall).toEqual([])

    // Missing or non-boolean -> fail closed (gate off)
    for (const bad of [
      { methods: ['groups.roles.list'], ownerTools: false, private: false },
      { methods: ['groups.roles.list'], ownerTools: false, private: false, accountDevices: 'true' },
      { methods: ['groups.roles.list'], ownerTools: false, private: false, accountDevices: 1 },
      { methods: ['groups.roles.list'], ownerTools: false, private: false, accountDevices: null },
      { methods: ['groups.roles.list'], ownerTools: false, private: false, accountDevices: {} }
    ]) {
      const failClosed = readGroupAccountDevicesFeatures(groups, HANDLE, true)
      await replyNext('groups.features', { result: bad })
      expect(await failClosed, JSON.stringify(bad)).toEqual([])
    }

    await groups.close()
  })
})
