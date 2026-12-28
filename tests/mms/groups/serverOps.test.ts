import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { PLATFORM_REQUEST_METHODS } from '../../../src/main/ipc/registerGuiIpc'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { validInput, validReply } from '../../../src/mms/groups/validation'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS, GROUP_EDIT_METHODS, GROUP_SERVER_METHODS } from '../../../src/shared/groups'

const groupId = 'a'.repeat(32)
const channelId = 'c'.repeat(32)
const memberId = 'b'.repeat(32)
const deviceId = 'd'.repeat(32)
const requestId = 'e'.repeat(32)
const all = [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS, ...GROUP_SERVER_METHODS]

it('keeps server review separate from trusting the exact key', () => {
  const locator = 'mousse://spaces/device#msd2_test'
  const fingerprint = 'f'.repeat(64)
  const candidateId = 'a'.repeat(32)
  const reviewed = { candidateId, fingerprint, host: 'groups.example', network: 'public', expires: Date.now() + 60_000 }
  const trust = { candidateId, fingerprint, operationId: 'trust-1' }
  expect(validInput('groups.server.review', { locator })).toBe(true)
  expect(validReply('groups.server.review', { locator }, reviewed)).toBe(true)
  expect(validInput('groups.server.trust', trust)).toBe(true)
  expect(validReply('groups.server.trust', trust, { state: 'trusted' })).toBe(true)
  for (const invalid of [{ locator }, { ...trust, locator }, { ...trust, fingerprint: '00' }, { ...trust, candidateId: '' }])
    expect(validInput('groups.server.trust', invalid)).toBe(false)
  for (const invalid of [{ ...reviewed, network: 'unknown' }, { ...reviewed, fingerprint: '00' }, { ...reviewed, locator }])
    expect(validReply('groups.server.review', { locator }, invalid)).toBe(false)
  expect(validReply('groups.server.trust', trust, reviewed)).toBe(false)
})

it('accepts only a device link for the requested Group and never treats it as an approval', () => {
  const input = { action: 'link', groupId } as const
  const result = { groupId, locator: 'mousse://device/example', expires: Date.now() + 60000 }
  expect(validInput('groups.devices', input)).toBe(true)
  expect(validInput('groups.devices', { ...input, memberId })).toBe(false)
  expect(validReply('groups.devices', input, result)).toBe(true)
  for (const wrong of [{ ...result, groupId: memberId }, { ...result, locator: 'bad link' },
    { ...result, expires: -1 }, { ...result, secret: 'extra' }, { deviceId, revision: '1' }])
    expect(validReply('groups.devices', input, wrong)).toBe(false)
})

class Child extends EventEmitter {
  requests: { id: number; op: string; input: unknown }[] = []
  stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      this.requests.push(JSON.parse(bytes.subarray(5).toString()))
      done()
    }
  })
  stdout = new PassThrough()
  kill = vi.fn((_signal?: NodeJS.Signals) => this.emit('close'))
  receive(value: unknown) {
    this.stdout.emit('data', Buffer.from(jsonFrame(value)))
  }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('private server operations (D4)', () => {
  it('accepts the pairing inputs and replies the client sends', () => {
    expect(validInput('groups.protect', { value: 'mousse:setup/abc 123456' })).toBe(true)
    expect(validInput('groups.protect', { value: '   ' })).toBe(false)
    expect(validInput('groups.protect', { value: 'line\nbreak' })).toBe(false)
    const connect = { intent: 'create', locator: 'server_link', codeHandle: 'h1' } as const
    expect(validInput('groups.connect', connect)).toBe(true)
    const candidate = { candidateId: 'c1', host: 'spaces.example:8443', fingerprint: 'f'.repeat(64), trust: 'verified', capabilities: ['create'] }
    expect(validReply('groups.connect', connect, candidate)).toBe(true)
    expect(validReply('groups.connect', connect, { ...candidate, trust: 'unverified' })).toBe(false)
    expect(validReply('groups.connect', connect, { ...candidate, capabilities: ['create', 'join'] })).toBe(false)
    // The server key's SHA-256: exactly 64 lowercase hex digits.
    expect(validReply('groups.connect', connect, { ...candidate, fingerprint: '123456' })).toBe(false)
    expect(validReply('groups.connect', connect, { ...candidate, fingerprint: 'F'.repeat(64) })).toBe(false)
    const confirm = { operationId: 'p1', decision: 'connect', candidateId: 'c1' } as const
    expect(validInput('groups.confirm', confirm)).toBe(true)
    expect(validInput('groups.confirm', { ...confirm, decision: 'sign_in' })).toBe(false)
    expect(validReply('groups.confirm', confirm, { state: 'ready', serverHandle: 's1' })).toBe(true)
    expect(validReply('groups.confirm', confirm, { state: 'failed', errorCode: 'pairing_pending' })).toBe(true)
    expect(validReply('groups.confirm', confirm, { state: 'ready' })).toBe(false)
  })

  it('creates only on a private server from a window, and status only looks up', () => {
    const create = { opId: 'o1', target: { serverHandle: 's1' }, name: 'Atlas', displayName: 'Mina' }
    expect(validInput('groups.create', create)).toBe(true)
    // A hosted create goes through MMS, which supplies its passes: never straight from a window.
    expect(validInput('groups.create', { ...create, target: 'hosted' })).toBe(false)
    expect(validInput('groups.create', { ...create, agentIds: ['x'] })).toBe(false)
    expect(validReply('groups.create', create, { state: 'created', groupId, channelId })).toBe(true)
    expect(validReply('groups.create', create, { state: 'pending' })).toBe(true)
    expect(validReply('groups.create', create, { state: 'retry' })).toBe(false)
    expect(validReply('groups.status', { operationId: 'o1' }, { state: 'retry' })).toBe(true)
    expect(validReply('groups.status', { operationId: 'o1' }, { state: 'created', groupId, channelId })).toBe(true)
  })

  it('matches each devices reply to the action asked for', () => {
    const listIn = { action: 'list', groupId } as const
    const listed = { groupId, group: 'f'.repeat(32), memberId, devices: [{ deviceId, current: true, revoked: false }], requests: [{ requestId, comparison: 'ab12', expires: 9 }] }
    expect(validReply('groups.devices', listIn, listed)).toBe(true)
    expect(validReply('groups.devices', listIn, { ...listed, groupId: memberId })).toBe(false)
    const approve = { action: 'approve', groupId, opId: 'a1', expectedRevision: '4', requestId } as const
    expect(validInput('groups.devices', approve)).toBe(true)
    expect(validReply('groups.devices', approve, { revision: '5', deviceId })).toBe(true)
    expect(validReply('groups.devices', approve, listed)).toBe(false)
    const revoke = { action: 'revoke', groupId, opId: 'r1', expectedRevision: '5', deviceId } as const
    expect(validReply('groups.devices', revoke, { revision: '6' })).toBe(true)
    expect(validReply('groups.devices', revoke, { revision: '6', deviceId })).toBe(false)
    const add = { action: 'add', operationId: 'n1', group: 'f'.repeat(32), memberId } as const
    expect(validReply('groups.devices', add, { operationId: 'n1', state: 'pending', requestId, comparison: 'ab', expires: 1 })).toBe(true)
    expect(validReply('groups.devices', add, { operationId: 'n2', state: 'added', groupId })).toBe(false)
    const locator = 'mousse://spaces/device#msd2_test'
    const linked = { action: 'add', operationId: 'n1', locator } as const
    expect(validInput('groups.devices', linked)).toBe(true)
    // A link or the IDs, never both: which of them is meant would not be clear.
    expect(validInput('groups.devices', { ...linked, group: 'f'.repeat(32), memberId } as never)).toBe(false)
    expect(validInput('groups.devices', { ...linked, locator: 'two words' })).toBe(false)
    expect(validReply('groups.devices', linked, { operationId: 'n1', state: 'added', groupId })).toBe(true)
    expect(validReply('groups.devices', linked, { operationId: 'n2', state: 'added', groupId })).toBe(false)
    const read = { kind: 'device', host: 'https://spaces.example', fingerprint: 'ab'.repeat(32), expires: 1, trust: 'new' }
    expect(validReply('groups.join.preview', { locator }, read)).toBe(true)
    const { trust: _, ...older } = read
    expect(validReply('groups.join.preview', { locator }, older)).toBe(true)
    expect(validReply('groups.join.preview', { locator }, { ...read, trust: 'trusted' })).toBe(false)
  })

  it.each(['invalid_name', 'pairing_failed'])('keeps the native session usable after %s', async code => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    try {
      const input = { action: 'list', groupId } as const
      const pending = groups.call('groups.devices', input)
      child.receive({ re: 1, result: { version: 2, capabilities: all } })
      await tick()
      child.receive({ re: 2, error: code })
      await expect(pending).rejects.toMatchObject({ code })
      const next = groups.call('groups.devices', input)
      await tick()
      const result = { groupId, group: 'f'.repeat(32), memberId, devices: [], requests: [] }
      child.receive({ re: 3, result })
      await expect(next).resolves.toEqual(result)
    } finally {
      await groups.close()
    }
  })

  it('asks which private server to use and keeps it on a device add, even when the client refuses it', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const server = 'ab'.repeat(32)
    const input = { action: 'list', groupId, cursor: deviceId, revoked: true } as const
    const listed = { groupId, group: 'f'.repeat(32), memberId, server, devices: [], requests: [] }
    try {
      const list = groups.call('groups.devices', input)
      child.receive({ re: 1, result: { version: 2, capabilities: all } })
      await tick()
      child.receive({ re: 2, result: listed })
      await expect(list).resolves.toEqual(listed)
      expect(child.requests[1].input).toEqual({ ...input, includeServer: true })
      const add = { action: 'add', operationId: 'n1', group: listed.group, memberId, server } as const
      const pending = groups.call('groups.devices', add)
      await tick()
      expect(child.requests[2].input).toEqual(add)
      child.receive({ re: 3, error: 'invalid_request' })
      await expect(pending).rejects.toMatchObject({ code: 'invalid_request' })
      expect(child.requests).toHaveLength(3)
      for (const bad of ['https://example.com', server.toUpperCase(), server.slice(2), server + '00']) {
        expect(validInput('groups.devices', { ...add, server: bad })).toBe(false)
        expect(validReply('groups.devices', input, { ...listed, server: bad })).toBe(false)
      }
    } finally {
      await groups.close()
    }
  })

  it('repeats only a device list in the old format when an older client rejects the extra field', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const input = { action: 'list', groupId } as const
    try {
      const list = groups.call('groups.devices', input)
      child.receive({ re: 1, result: { version: 2, capabilities: all } })
      await tick()
      child.receive({ re: 2, error: 'invalid_request' })
      const listed = { groupId, group: 'f'.repeat(32), memberId, devices: [], requests: [] }
      await Promise.all([
        expect(list).resolves.toEqual(listed),
        tick().then(() => child.receive({ re: 3, result: listed }))
      ])
      expect(child.requests[1].input).toEqual({ ...input, includeServer: true })
      expect(child.requests[2].input).toEqual(input)
    } finally {
      await groups.close()
    }
  })

  it('forwards the operations the client lists and offers them to a window', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const call = groups.call('groups.confirm', { operationId: 'p1', decision: 'connect', candidateId: 'c1' })
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.pass.supply'] } })
    await tick()
    expect(child.requests[1]).toEqual({ id: 2, op: 'groups.confirm', input: { operationId: 'p1', decision: 'connect', candidateId: 'c1' } })
    child.receive({ re: 2, result: { state: 'failed', errorCode: 'pairing_pending' } })
    await expect(call).resolves.toEqual({ state: 'failed', errorCode: 'pairing_pending' })
    const offered = await groups.capabilities()
    expect(GROUP_SERVER_METHODS.every((m) => offered.includes(m))).toBe(true)
    expect(offered).not.toContain('groups.pass.supply')
    await groups.close()
  })

  it('lets a window reach every pairing, create and devices method through the platform bridge', () => {
    for (const method of GROUP_SERVER_METHODS) expect(PLATFORM_REQUEST_METHODS.has(method)).toBe(true)
  })

  it('reads back a device approval from its receipt', () => {
    const input = { groupId, opId: 'a1' }
    // The pinned client answers every device command's receipt with the revision only.
    expect(validReply('groups.commands.status', input, { opId: 'a1', state: 'committed', result: { revision: '8' } })).toBe(true)
    expect(validReply('groups.commands.status', input, { opId: 'a1', state: 'committed', result: { revision: '8', deviceId } })).toBe(false)
  })
})
