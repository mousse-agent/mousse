import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_CHAT_METHODS, GROUP_EDIT_METHODS } from '../../../src/shared/groups'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { groupPermissionSource } from '../../../src/mms/groups/runtime/source'
import { registerGroupCapabilities, registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import { validInput, validReply } from '../../../src/mms/groups/validation'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { DomainHandlerRegistry, type DomainConnectionContext } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'

const frame = (value: unknown) => Buffer.from(jsonFrame(value))
const groupId = 'a'.repeat(32)
const channelId = 'c'.repeat(32)
const memberId = 'b'.repeat(32)
const inviteId = 'd'.repeat(32)
const all = [...GROUP_CHAT_METHODS, ...GROUP_EDIT_METHODS]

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
    this.stdout.emit('data', frame(value))
  }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('Groups hello negotiation', () => {
  it('requires the full worker offer in both hello and this Group, including after a grant changes', async () => {
    const worker = ['groups.wake.take', 'groups.wake.verified', 'groups.wake.open', 'groups.owner.receipts.record']
    for (const hello of [worker, worker.slice(0, -1)]) {
      const child = new Child()
      const groups = new GroupService('p', 'home', vi.fn(), () => child)
      const ready = groups.listed()
      await tick()
      child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.features', ...hello] } })
      await ready
      for (const invalid of [{ partial: true }, { next: 'page' }, { groupId: 'f'.repeat(32) }]) {
        const session = groups.permissionSession(groupId)
        await tick()
        const request = child.requests.at(-1)!
        expect(request.op).toBe('groups.features')
        child.receive({ re: request.id, result: { methods: worker, ...invalid } })
        await expect(session).rejects.toMatchObject({ code: 'cannot_check' })
      }
      for (const methods of [worker, ...worker.map(op => worker.filter(key => key !== op)), worker]) {
        const session = groups.permissionSession(groupId)
        await tick()
        const request = child.requests.at(-1)!
        expect(request.op).toBe('groups.features')
        child.receive({ re: request.id, result: { methods } })
        expect((await session)?.calendarWorker).toBe(hello === worker && methods === worker)
      }
      await groups.close()
    }
  })

  it('requires both the native observation method and this Group’s explicit owner tools flag', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const source = groupPermissionSource(async () => groups)
    const observe = 'groups.owner.tools.observe'
    vi.spyOn(groups, 'hasCalendarOwner').mockReturnValue(true)
    const available = source.available('p')
    await tick()
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.features', observe,
      'groups.rights.answer', 'groups.bots.reply.checked', 'groups.rights.read'] } })
    await expect(available).resolves.toContain('groups.tools.list')
    for (const row of [{ methods: [observe], ownerTools: true }, { methods: [observe] },
      { methods: [], ownerTools: true }, { methods: [observe], ownerTools: 'true' }]) {
      const session = groups.permissionSession(groupId)
      await tick()
      const request = child.requests.at(-1)!
      expect(request.op).toBe('groups.features')
      child.receive({ re: request.id, result: row })
      expect((await session)?.ownerTools).toBe(row.ownerTools === true && row.methods.includes(observe))
    }
    await groups.close()
  })

  it('sets privateVerified on permissionSession using the same proof rule as PrivateSessions.open', async () => {
    const privateOps = [
      'groups.private.channels', 'groups.private.status', 'groups.private.preview', 'groups.private.list',
      'groups.private.open', 'groups.private.history', 'groups.private.start', 'groups.private.send', 'groups.private.people'
    ]
    const cases: { name: string; hello: string[]; reply: Record<string, unknown>; expected: boolean }[] = [
      { name: 'complete proof', hello: privateOps, reply: { private: true, methods: privateOps }, expected: true },
      { name: 'missing private flag', hello: privateOps, reply: { methods: privateOps }, expected: false },
      { name: 'private false', hello: privateOps, reply: { private: false, methods: privateOps }, expected: false },
      { name: 'incomplete group methods', hello: privateOps, reply: { private: true, methods: privateOps.slice(1) }, expected: false },
      { name: 'duplicate group method', hello: privateOps, reply: { private: true, methods: [...privateOps, privateOps[0]!] }, expected: false },
      { name: 'incomplete hello capabilities', hello: privateOps.slice(1), reply: { private: true, methods: privateOps }, expected: false }
    ]
    for (const c of cases) {
      const child = new Child()
      const groups = new GroupService('p', 'home', vi.fn(), () => child)
      const session = groups.permissionSession(groupId)
      await tick()
      expect(child.requests[0]!.op).toBe('hello')
      child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.features', ...c.hello] } })
      await tick()
      const req = child.requests.at(-1)!
      expect(req.op).toBe('groups.features')
      child.receive({ re: req.id, result: c.reply })
      expect((await session)?.privateVerified, c.name).toBe(c.expected)
      await groups.close()
    }
  })

  it('checks the Group offer again before delivering a native role list', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const source = groupPermissionSource(async () => groups)
    const list = 'groups.roles.list'
    const available = source.available('p')
    await tick()
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.features', 'groups.roles', list] } })
    await expect(available).resolves.toEqual([list])
    await expect(source.resolve('other', groupId)).rejects.toMatchObject({ code: 'unavailable' })
    async function reply(op: string, result: unknown) {
      await tick()
      const request = child.requests.at(-1)!
      expect(request.op).toBe(op)
      child.receive({ re: request.id, result })
    }
    const result = { groupId, version: 7, roles: [], canEdit: true }
    for (const revoked of [true, false]) {
      const handlers = source.resolve('p', groupId)
      await reply('groups.features', { methods: [list] })
      const read = (await handlers)[list]!({ groupId })
      await reply(list, result)
      await reply('groups.info', {
        groupId, name: 'Atlas', myMemberId: memberId, revision: '7', role: 'member', retentionDays: 0,
        membersCanAddChannels: false, membersCanInvite: false, members: [{ memberId, name: 'Sam', role: 'member' }],
        channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }], bots: []
      })
      await reply('groups.features', { methods: revoked ? [] : [list] })
      if (revoked) await expect(read).rejects.toMatchObject({ code: 'cannot_check' })
      else await expect(read).resolves.toEqual({ ...result, canEdit: false })
    }
    await groups.close()
  })

  it('releases holder details only for an editor on the original current watch', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const source = groupPermissionSource(async () => groups)
    const botId = 'e'.repeat(32)
    const read = 'groups.rights.read'
    const features = { methods: [read] }
    const holder = { kind: 'person', memberId }
    const rights = {
      groupId, botId, groupOwner: memberId, version: 7, personal: false, canEdit: true, set: true,
      abilities: [{ kind: 'answer', abilityId: 'answer', version: 1, to: [holder] }]
    }
    async function reply(op: string, result: unknown) {
      await tick()
      const request = child.requests.at(-1)!
      expect(request.op).toBe(op)
      child.receive({ re: request.id, result })
    }
    const watch = groups.watch({ groupId, channelIds: [channelId] }, 'window', vi.fn())
    await reply('hello', { version: 2, capabilities: [
      ...all, 'groups.watch', 'groups.watch.resume', 'groups.unwatch',
      'groups.features', 'groups.rights.answer', 'groups.bots.reply.checked', read
    ] })
    await reply('groups.watch', { groupId, channels: [{ channelId, head: '1' }], revision: '7', watchId: '1' })
    await watch
    // The member runs the bot. Its old editor reply must still be withheld.
    for (const change of ['demotion', 'rights', 'roles', 'replacement', 'current', 'revision', 'behind', 'ended']) {
      const pending = source.resolve('p', groupId)
      await reply('groups.features', features)
      const handlers = await pending
      if (change === 'replacement') {
        // Widening reuses the watch object. Even a reused native tag cannot revive a handler.
        const wider = groups.watch({ groupId, channelIds: [channelId, inviteId] }, 'window', vi.fn())
        await reply('groups.unwatch', { groupId, unwatched: true })
        await reply('groups.watch', { groupId, revision: '7', watchId: '1',
          channels: [channelId, inviteId].map(channelId => ({ channelId, head: '1' })) })
        await wider
        await expect(handlers[read]!({ groupId, botId })).rejects.toMatchObject({ code: 'cannot_check' })
        continue
      }
      const result = handlers[read]!({ groupId, botId })
      const version = change === 'ended' ? 8 : 7
      await reply(read, { ...rights, version })
      const role = change === 'demotion' ? 'member' : 'admin'
      await reply('groups.info', {
        groupId, name: 'Atlas', myMemberId: memberId, revision: String(version), role, retentionDays: 0,
        membersCanAddChannels: false, membersCanInvite: false, members: [{ memberId, name: 'Sam', role }],
        channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }],
        bots: [{ botId, name: 'Scout', ownerMemberId: memberId, online: true }]
      })
      await reply('groups.features', features)
      const push = { ev: 'groups.changed', groupId, watchId: '1' }
      if (change === 'rights' || change === 'roles') child.receive({ ...push, reason: 'permissions', what: change })
      if (change === 'revision') child.receive({ ...push, reason: 'revision', revision: '8' })
      if (change === 'ended') child.receive({ ...push, reason: 'ended', error: 'access_denied' })
      if (change === 'current') await expect(result).resolves.toMatchObject({ abilities: [{ to: [holder] }] })
      else await expect(result, change).rejects.toMatchObject({ code: 'cannot_check' })
    }
    await groups.close()
  })

  it('holds replies on partial rights support and binds recovery to the live client', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const first = groups.responderRights(groupId)
    child.receive({ re: 1, result: { version: 2, capabilities: [
      ...all, 'groups.features', 'groups.rights.answer', 'groups.bots.reply.checked', 'groups.rights.read'
    ] } })
    await tick()
    child.receive({ re: 2, result: { methods: ['groups.roles.list'] } })
    await expect(first).rejects.toMatchObject({ code: 'cannot_check' })
    const next = groups.responderRights(groupId)
    await tick()
    child.receive({ re: 3, result: { methods: ['groups.rights.read'] } })
    const authority = await next
    expect(authority.mode).toBe('checked')
    expect(authority.still()).toBe(true)
    await groups.retire()
    expect(authority.still()).toBe(false)
    await expect(authority.call('groups.rights.read', { groupId })).rejects.toMatchObject({ code: 'unavailable' })
    expect(child.requests).toHaveLength(3)
    await groups.close()
  })

  it('refuses to authorize replies on an older client without checked rights', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const result = groups.responderRights(groupId)
    child.receive({ re: 1, result: { version: 2, capabilities: all } })
    await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
    await groups.close()
  })

  it('narrows the client offer per Group and drops a rights reply after the window leaves', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const window = new AbortController()
    const first = groups.permissionSession(groupId, window.signal)
    const read = 'groups.rights.read'
    const save = 'groups.rights.save'
    child.receive({ re: 1, result: { version: 2, capabilities: [
      ...all, 'groups.features', 'groups.rights.answer', 'groups.bots.reply.checked', read, save
    ] } })
    await tick()
    expect(child.requests[1]).toMatchObject({ op: 'groups.features', input: { groupId } })
    child.receive({ re: 2, result: { methods: [read] } })
    const session = await first
    expect(session?.methods).toEqual([read])
    await expect(session!.call(save, { groupId })).rejects.toMatchObject({ code: 'access_denied' })
    await expect(session!.call(read, { groupId: memberId })).rejects.toMatchObject({ code: 'access_denied' })
    const pending = session!.call(read, { groupId, botId: memberId })
    await tick()
    expect(child.requests[2].op).toBe(read)
    window.abort()
    child.receive({ re: 3, result: { set: true } })
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    const next = groups.permissionSession(groupId)
    await tick()
    child.receive({ re: 4, result: { methods: [save] } })
    expect((await next)?.methods).toEqual([])
    await groups.close()
  })

  it('previews hosted and private invitations on the same pipe, and offers joins to a hosted-only profile', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const preview = (locator: string) => groups.call('groups.join.preview', { locator })
    const hosted = preview('L')
    // No `groups.connect`: a profile with only hosted Groups.
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.pass.supply'] } })
    await tick()
    child.receive({ re: 2, result: { kind: 'managed', expires: 42 } })
    await expect(hosted).resolves.toEqual({ kind: 'managed', expires: 42 })
    await expect(groups.capabilities()).resolves.toEqual(expect.arrayContaining(['groups.invite', 'groups.join']))
    const next = preview('P')
    await tick()
    const result = { kind: 'standalone', host: 'spaces.example', fingerprint: 'ab', expires: 42 }
    child.receive({ re: 3, result })
    await expect(next).resolves.toEqual(result)
    expect(child.kill).not.toHaveBeenCalled()
    await groups.close()
  })

  it('a newer client may list operations MMS does not know, and a hosted-only profile may leave joins out', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const listed = [...GROUP_CHAT_METHODS, 'groups.issuers.set', 'groups.watch', 'groups.create', 'groups.pass.supply']
    const page = groups.call('groups.list', {})
    child.receive({ re: 1, result: { version: 2, capabilities: listed } })
    await tick()
    child.receive({ re: 2, result: { groups: [] } })
    await expect(page).resolves.toEqual({ groups: [] })
    // `groups.watch` and the private-server `groups.create` are forwarded; the rest are never called.
    await expect(groups.capabilities()).resolves.toEqual([...GROUP_CHAT_METHODS, 'groups.watch', 'groups.create'])
    await expect(groups.call('groups.join.status', { operationId: 'j1' })).rejects.toMatchObject({ code: 'unsupported' })
    await groups.close()
  })

  it.each(['groups.create..status', 'groups.', 'groups.watch.', 'groups.9x'])(
    'refuses the malformed operation name %s',
    async (name) => {
      const child = new Child()
      const groups = new GroupService('p', 'home', vi.fn(), () => child)
      const page = groups.call('groups.list', {})
      child.receive({ re: 1, result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, name] } })
      await expect(page).rejects.toMatchObject({ code: 'unavailable' })
    }
  )

  it('refuses a capability list that is not operation names', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const page = groups.call('groups.list', {})
    child.receive({ re: 1, result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, 'Groups.Watch!'] } })
    await expect(page).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('says version 2 and forwards an edit the client advertises', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const issue = { groupId, opId: 'op-1', action: 'invite.issue', purpose: 'member', expires: 1_900_000_000_000 } as const
    const call = groups.call('groups.invite', issue)
    expect(child.requests).toEqual([{ id: 1, op: 'hello', input: { version: 2 } }])
    child.receive({ re: 1, result: { version: 2, capabilities: all } })
    await tick()
    expect(child.requests[1]).toEqual({ id: 2, op: 'groups.invite', input: issue })
    const invite = { groupId, inviteId, purpose: 'member', locator: 'mousse:join/abc', expires: issue.expires }
    child.receive({ re: 2, result: invite })
    await expect(call).resolves.toEqual(invite)
    await expect(groups.capabilities()).resolves.toEqual(all)
    await groups.close()
  })

  it('rejects a version refusal without starting another client', async () => {
    const child = new Child()
    const start = vi.fn(() => child)
    const groups = new GroupService('p', 'home', vi.fn(), start)
    const list = groups.call('groups.list', {})
    child.receive({ re: 1, error: 'unsupported' })
    await expect(list).rejects.toMatchObject({ code: 'unsupported' })
    expect(start).toHaveBeenCalledTimes(1)
    expect(child.requests).toEqual([{ id: 1, op: 'hello', input: { version: 2 } }])
    await groups.close()
  })

  it('refuses a version 1 hello and an edit the client did not advertise', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const call = groups.call('groups.list', {})
    child.receive({ re: 1, result: { version: 1, capabilities: GROUP_CHAT_METHODS } })
    await expect(call).rejects.toMatchObject({ code: 'unavailable' })

    const next = new Child()
    const other = new GroupService('p', 'home', vi.fn(), () => next)
    const edit = other.call('groups.permissions', {
      groupId, opId: 'o', expectedRevision: '3', membersCanAddChannels: true, membersCanInvite: false
    })
    next.receive({ re: 1, result: { version: 2, capabilities: GROUP_CHAT_METHODS } })
    await expect(edit).rejects.toMatchObject({ code: 'unsupported' })
    expect(next.requests).toHaveLength(1)
    await other.close()
  })

  it('passes the journal codes through so a lost reply is read back, not replayed', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const status = groups.call('groups.commands.status', { groupId, opId: 'op-9' })
    child.receive({ re: 1, result: { version: 2, capabilities: all } })
    await tick()
    child.receive({ re: 2, error: 'unknown_operation' })
    await expect(status).rejects.toMatchObject({ code: 'unknown_operation' })
    const join = groups.call('groups.join.status', { operationId: 'join-1' })
    await tick()
    child.receive({ re: 3, error: 'uncertain' })
    await expect(join).rejects.toMatchObject({ code: 'uncertain' })
    expect(child.requests.map((r) => r.op)).toEqual(['hello', 'groups.commands.status', 'groups.join.status'])
    await groups.close()
  })
})

const edit = { groupId, opId: 'op:1', expectedRevision: '4' }
const roster = { name: 'design', memberIds: [memberId], botIds: [] }
describe('Groups version 2 validation', () => {
  it('accepts each exact input and refuses extra or malformed fields', () => {
    const good: [string, unknown][] = [
      ['groups.invite', { groupId, opId: 'a', action: 'invite.issue', purpose: 'member', expires: 1 }],
      ['groups.invite', { groupId, opId: 'a', action: 'invite.revoke', inviteId }],
      ['groups.pending.list', { groupId }],
      ['groups.pending.decide', { ...edit, requestId: inviteId, approve: true }],
      ['groups.commands.status', { groupId, opId: 'a' }],
      ['groups.channels.create', { ...edit, ...roster }],
      ['groups.channels.update', { ...edit, ...roster, channelId }],
      ['groups.history', { groupId, channelId, before: '13' }],
      ['groups.permissions', { ...edit, membersCanAddChannels: false, membersCanInvite: true }],
      ['groups.join.preview', { locator: 'mousse:join/abc' }],
      ['groups.join', { operationId: 'j', locator: 'mousse:join/abc', displayName: 'Jo' }],
      ['groups.join.status', { operationId: 'j' }],
      ['groups.join.cancel', { operationId: 'j' }],
      ['groups.transfer.offer', { ...edit, successorMemberId: memberId }],
      ['groups.transfer.pending', { groupId }],
      ['groups.transfer.accept', { ...edit, transferId: inviteId }],
      ['groups.transfer.status', { groupId, opId: 'op:1' }]
    ]
    for (const [method, input] of good) {
      expect(validInput(method as never, input), method).toBe(true)
      expect(validInput(method as never, { ...(input as object), extra: 1 }), method).toBe(false)
    }
    for (const [method, input] of [
      ['groups.invite', { groupId, opId: 'a', action: 'invite.issue', purpose: 'member', inviteId }],
      ['groups.invite', { groupId, opId: 'a', action: 'invite.revoke', purpose: 'member', expires: 1 }],
      ['groups.invite', { groupId, opId: 'a'.repeat(129), action: 'invite.revoke', inviteId }],
      ['groups.channels.create', { ...edit, ...roster, memberIds: [memberId, memberId] }],
      ['groups.history', { groupId, channelId, before: '0' }],
      ['groups.join', { operationId: 'j', locator: 'two words', displayName: 'Jo' }],
      ['groups.join', { operationId: 'j', locator: 'x', displayName: ' Jo' }],
      ['groups.permissions', { ...edit, expectedRevision: 4, membersCanAddChannels: false, membersCanInvite: true }]
    ] as const)
      expect(validInput(method, input), method).toBe(false)
  })

  it('accepts only replies that answer the request', () => {
    const issue = { groupId, opId: 'a', action: 'invite.issue', purpose: 'member', expires: 5 } as const
    const invite = { groupId, inviteId, purpose: 'member', locator: 'L', expires: 5 }
    expect(validReply('groups.invite', issue, invite)).toBe(true)
    expect(validReply('groups.invite', issue, { ...invite, expires: 6 })).toBe(false)
    expect(validReply('groups.invite', issue, { revision: '5' })).toBe(false)
    expect(validReply('groups.invite', { groupId, opId: 'a', action: 'invite.revoke', inviteId }, { revision: '5' })).toBe(true)
    const update = { ...edit, ...roster, channelId }
    expect(validReply('groups.channels.update', update, { revision: '5', channelId })).toBe(true)
    expect(validReply('groups.channels.update', update, { revision: '5', channelId: inviteId })).toBe(false)
    expect(validReply('groups.commands.status', { groupId, opId: 'a' }, { opId: 'a', state: 'committed', result: { revision: '5' } })).toBe(true)
    expect(validReply('groups.commands.status', { groupId, opId: 'a' }, { opId: 'b', state: 'committed', result: { revision: '5' } })).toBe(false)
    const foreign = { groupId: memberId, inviteId, purpose: 'member', locator: 'L', expires: 5 }
    expect(validReply('groups.commands.status', { groupId, opId: 'a' }, { opId: 'a', state: 'committed', result: foreign })).toBe(false)
    expect(validReply('groups.commands.status', { groupId, opId: 'a' }, { opId: 'a', state: 'committed', result: { ...foreign, groupId } })).toBe(true)
    const join = { operationId: 'j', locator: 'L', displayName: 'Jo' }
    expect(validReply('groups.join', join, { operationId: 'j', state: 'pending', comparison: 'ab12', expires: 9 })).toBe(true)
    expect(validReply('groups.join', join, { operationId: 'j', state: 'joined', groupId, memberId })).toBe(true)
    expect(validReply('groups.join', join, { operationId: 'k', state: 'cancelled' })).toBe(false)
    expect(validReply('groups.join', join, { operationId: 'j', state: 'failed', errorCode: 'other' })).toBe(false)
    // The server holds no request for a lost join: status and cancel say retry; a join itself never does.
    expect(validReply('groups.join.status', { operationId: 'j' }, { operationId: 'j', state: 'retry' })).toBe(true)
    expect(validReply('groups.join.cancel', { operationId: 'j' }, { operationId: 'j', state: 'retry' })).toBe(true)
    expect(validReply('groups.join.status', { operationId: 'j' }, { operationId: 'k', state: 'retry' })).toBe(false)
    expect(validReply('groups.join', join, { operationId: 'j', state: 'retry' })).toBe(false)
    const message = (sequence: string) => ({ messageId: sequence.padStart(32, '0'), sequence, memberId, text: 'hi' })
    const older = { groupId, channelId, before: '4' }
    expect(validReply('groups.history', older, { groupId, channelId, head: '9', messages: [message('2'), message('3')] })).toBe(true)
    expect(validReply('groups.history', older, { groupId, channelId, head: '9', messages: [message('1'), message('2')] })).toBe(false)
    // A cursor past the head starts at the head.
    const past = { groupId, channelId, before: '50' }
    expect(validReply('groups.history', past, { groupId, channelId, head: '3', messages: [message('2'), message('3')] })).toBe(true)
    expect(validReply('groups.history', past, { groupId, channelId, head: '3', messages: [message('1'), message('2')] })).toBe(false)
    expect(validReply('groups.join.preview', { locator: 'L' }, { kind: 'standalone', host: 'spaces.example', fingerprint: 'ab', expires: 1 })).toBe(true)
    expect(validReply('groups.join.preview', { locator: 'L' }, { kind: 'managed', host: 'x', fingerprint: 'ab', expires: 1 })).toBe(false)
    const offerIn = { ...edit, successorMemberId: memberId }
    const offered = {
      opId: edit.opId,
      groupId,
      transferId: inviteId,
      successorMemberId: memberId,
      expectedRevision: edit.expectedRevision,
      expires: 99,
      state: 'offered'
    }
    expect(validReply('groups.transfer.offer' as never, offerIn as never, offered)).toBe(true)
    expect(validReply('groups.transfer.offer' as never, offerIn as never, { ...offered, opId: 'other' })).toBe(false)
    expect(validReply('groups.transfer.offer' as never, offerIn as never, { ...offered, successorMemberId: channelId })).toBe(false)
    expect(
      validReply(
        'groups.transfer.pending' as never,
        { groupId } as never,
        {
          groupId,
          offers: [{ transferId: inviteId, fromMemberId: memberId, expectedRevision: '4', expires: 99, state: 'pending' }]
        }
      )
    ).toBe(true)
    const acceptIn = { ...edit, transferId: inviteId }
    expect(
      validReply('groups.transfer.accept' as never, acceptIn as never, {
        opId: edit.opId,
        groupId,
        transferId: inviteId,
        expectedRevision: edit.expectedRevision,
        expires: 99,
        state: 'accepted'
      })
    ).toBe(true)
    expect(
      validReply('groups.transfer.status' as never, { groupId, opId: edit.opId } as never, {
        opId: edit.opId,
        groupId,
        transferId: inviteId,
        successorMemberId: memberId,
        expectedRevision: edit.expectedRevision,
        state: 'committed',
        revision: '5'
      })
    ).toBe(true)
    expect(
      validReply(
        'groups.commands.status',
        { groupId, opId: 'a' },
        { opId: 'a', state: 'committed', result: { revision: '5', successorMemberId: memberId } }
      )
    ).toBe(true)
  })
})

function context(overrides: Partial<DomainConnectionContext> = {}): HandlerContext {
  return {
    connection: {
      id: 'local',
      clientType: 'gui',
      capabilities: new Set([CHAT_CAPABILITY]),
      binding: { profileId: 'one', epoch: 1 },
      ...overrides
    }
  } as HandlerContext
}

describe('Group management over version 2', () => {
  const edit = { groupId, opId: 'op:1', expectedRevision: '4' }
  it('accepts each exact input and refuses extra or malformed fields', () => {
    const good: [string, unknown][] = [
      ['groups.retention', { ...edit, retentionDays: 30 }],
      ['groups.retention', { ...edit, retentionDays: 0 }],
      ['groups.channels.posting', { ...edit, channelId, adminsOnly: true }],
      ['groups.channels.mute', { groupId, opId: 'm', channelId, muted: true }],
      ['groups.leave', edit],
      ['groups.delete', edit]
    ]
    for (const [method, input] of good) {
      expect(validInput(method as never, input), method).toBe(true)
      expect(validInput(method as never, { ...(input as object), extra: 1 }), method).toBe(false)
    }
    for (const [method, input] of [
      ['groups.retention', { ...edit, retentionDays: -1 }],
      ['groups.retention', { ...edit, retentionDays: 1.5 }],
      ['groups.channels.mute', { groupId, opId: 'm', channelId, muted: true, expectedRevision: '4' }],
      ['groups.channels.posting', { ...edit, adminsOnly: true }],
      ['groups.leave', { groupId, opId: 'l' }]
    ] as const)
      expect(validInput(method, input), method).toBe(false)
  })
  it('accepts only replies that answer the request', () => {
    expect(validReply('groups.retention', { ...edit, retentionDays: 3 }, { revision: '5' })).toBe(true)
    expect(validReply('groups.leave', edit, { revision: '5' })).toBe(true)
    expect(validReply('groups.delete', edit, { revision: 5 })).toBe(false)
    const mute = { groupId, opId: 'm', channelId, muted: true }
    expect(validReply('groups.channels.mute', mute, { groupId, channelId, muted: true })).toBe(true)
    expect(validReply('groups.channels.mute', mute, { groupId, channelId, muted: false })).toBe(false)
    expect(validReply('groups.channels.mute', mute, { groupId, channelId: memberId, muted: true })).toBe(false)
    // A mute's receipt reads back through command status.
    expect(
      validReply('groups.commands.status', { groupId, opId: 'm' }, { opId: 'm', state: 'committed', result: { groupId, channelId, muted: true } })
    ).toBe(true)
  })
  it('forwards the new operations once the client advertises them, and passes update_required through', async () => {
    const child = new Child()
    const groups = new GroupService('p', 'home', vi.fn(), () => child)
    const leave = groups.call('groups.leave', edit)
    child.receive({ re: 1, result: { version: 2, capabilities: all } })
    await tick()
    expect(child.requests[1]).toEqual({ id: 2, op: 'groups.leave', input: edit })
    child.receive({ re: 2, error: 'uncertain' })
    await expect(leave).rejects.toMatchObject({ code: 'uncertain' })
    const retention = groups.call('groups.retention', { ...edit, retentionDays: 3 })
    await tick()
    child.receive({ re: 3, error: 'update_required' })
    await expect(retention).rejects.toMatchObject({ code: 'update_required' })
    await groups.close()
  })
})

describe('the retention floor', () => {
  const page = (floor: string | undefined, sequences: string[]) => ({
    groupId,
    channelId,
    head: '9',
    messages: sequences.map((sequence) => ({ messageId: sequence.padStart(32, '0'), sequence, memberId, text: 'hi' })),
    ...(floor === undefined ? {} : { floor })
  })
  it('accepts a floor up to the head, and only messages after it', () => {
    const open = { groupId, channelId }
    expect(validReply('groups.open', open, page('6', ['7', '8', '9']))).toBe(true)
    expect(validReply('groups.open', open, page('9', []))).toBe(true)
    expect(validReply('groups.open', open, page(undefined, ['8', '9']))).toBe(true)
    expect(validReply('groups.open', open, page('10', []))).toBe(false)
    expect(validReply('groups.open', open, page('7', ['7', '8', '9']))).toBe(false)
    expect(validReply('groups.open', open, page('x', ['9']))).toBe(false)
    // A cursor below the floor starts at the floor.
    expect(validReply('groups.open', { ...open, after: '3' }, page('6', ['7', '8', '9']))).toBe(true)
    expect(validReply('groups.open', { ...open, after: '3' }, page('9', []))).toBe(true)
    expect(validReply('groups.open', { ...open, after: '3' }, page(undefined, ['7', '8', '9']))).toBe(false)
    const older = { groupId, channelId, before: '9' }
    expect(validReply('groups.history', older, page('5', ['6', '7', '8']))).toBe(true)
    expect(validReply('groups.history', older, page('6', ['6', '7', '8']))).toBe(false)
  })
})

describe('Groups version 2 dispatch', () => {
  it('only gives local windows the readers returned for this channel, and never widens the question', async () => {
    const child = new Child()
    const service = new GroupService('one', '', vi.fn(), () => child, () => true, () => true)
    const domains = new DomainHandlerRegistry()
    registerGroupMethods(domains, async () => service)
    registerGroupCapabilities(domains, async () => service)
    const place = { groupId, channelId }
    const botId = '1'.repeat(32)
    const reader = { memberId, name: 'Sam', role: 'member', because: ['botOwner'] }
    const result = { ...place, revision: '7', open: false, readers: [reader], bots: [{ botId, ownerMemberId: memberId, name: 'Scout' }] }
    const ask = (params: unknown = place, ctx = context()) => domains.dispatch(ctx, 'groups.audience', params)
    for (const clientType of ['cli', 'bridge'] as const)
      await expect(ask(place, context({ clientType }))).rejects.toMatchObject({ code: 'access_denied' })
    for (const extra of [{ conversationId: inviteId }, { proposed: { memberIds: [], botIds: [] } }])
      await expect(ask({ ...place, ...extra })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(child.requests).toHaveLength(0)
    const caps = domains.dispatch(context(), 'groups.capabilities', {})
    await tick()
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.audience', 'groups.private.send'] } })
    await expect(caps).resolves.toEqual({ capabilities: [...all, 'groups.audience', 'groups.features'] })
    const features = domains.dispatch(context(), 'groups.features', { groupId })
    await tick()
    child.receive({ re: 2, result: {
      groupId, name: 'Atlas', myMemberId: memberId, revision: '7', role: 'member', retentionDays: 0,
      membersCanAddChannels: false, membersCanInvite: false, members: [{ memberId, name: 'Sam', role: 'member' }],
      channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }], bots: []
    } })
    await expect(features).resolves.toEqual({ methods: ['groups.audience'] })
    const first = ask()
    await tick()
    child.receive({ re: 3, error: 'access_denied' })
    await expect(first).rejects.toMatchObject({ code: 'access_denied' })
    const next = ask()
    await tick()
    child.receive({ re: 4, result })
    await expect(next).resolves.toEqual({
      version: 7, everyone: false, laterReadEarlier: true,
      readers: [{ memberId, name: 'Sam', why: 'bot_owner', botId }], bots: [{ botId, name: 'Scout' }]
    })
    for (const invalid of [{ revision: '9007199254740992' }, { channelId: inviteId }, { bots: [] }, { readers: [] }]) {
      const pending = ask()
      await tick()
      child.receive({ re: child.requests.at(-1)!.id, result: { ...result, ...invalid } })
      await expect(pending).rejects.toMatchObject({ code: 'cannot_check' })
    }
    await service.close()
  })
  it('forwards a new method only from a local window, and reports the advertised list', async () => {
    const domains = new DomainHandlerRegistry()
    const service = new GroupService('one', '', vi.fn(), () => undefined, () => true, () => true)
    const call = vi.spyOn(service, 'call').mockResolvedValue({ revision: '5' } as never)
    vi.spyOn(service, 'capabilities').mockResolvedValue(['groups.list', 'groups.permissions'])
    registerGroupMethods(domains, async () => service)
    registerGroupCapabilities(domains, async () => service)
    const input = { ...edit, membersCanAddChannels: true, membersCanInvite: true }
    await expect(domains.dispatch(context(), 'groups.permissions', input)).resolves.toEqual({ revision: '5' })
    expect(call).toHaveBeenCalledWith('groups.permissions', input, undefined, true)
    await expect(domains.dispatch(context({ clientType: 'bridge' }), 'groups.permissions', input)).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(context(), 'groups.permissions', { ...input, role: 'owner' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(domains.dispatch(context(), 'groups.capabilities', {})).resolves.toEqual({
      capabilities: ['groups.list', 'groups.permissions']
    })
    await expect(domains.dispatch({ ...context(), routedAgent: true } as HandlerContext, 'groups.capabilities', {})).rejects.toMatchObject({ code: 'access_denied' })
  })

  it('gives a signed-in profile with no chat profile a hosted-only one before listing, so it can join', async () => {
    const domains = new DomainHandlerRegistry()
    let provisioned = false
    const child = new Child()
    const service = new GroupService('one', '/home', vi.fn(), () => child, () => true, () => provisioned)
    const provision = vi.fn(async () => {
      provisioned = true
    })
    registerGroupCapabilities(domains, async () => service, async () => ({ provision }))
    const listed = domains.dispatch(context(), 'groups.capabilities', {})
    await vi.waitFor(() => expect(child.requests).toHaveLength(1))
    child.receive({ re: 1, result: { version: 2, capabilities: [...all, 'groups.pass.supply'] } })
    await expect(listed).resolves.toEqual({ capabilities: expect.arrayContaining(['groups.join.preview', 'groups.join']) })
    expect(provision).toHaveBeenCalledTimes(1)
    await service.close()
  })

  it('provisions nothing and starts nothing when the app has no client', async () => {
    const domains = new DomainHandlerRegistry()
    const provision = vi.fn(async () => {})
    registerGroupCapabilities(domains, async () => new GroupService('one', '', vi.fn(), vi.fn(), () => false), async () => ({ provision }))
    await expect(domains.dispatch(context(), 'groups.capabilities', {})).resolves.toEqual({ capabilities: [] })
    expect(provision).not.toHaveBeenCalled()
  })

  it('reports no capabilities without starting anything when the app has no client', async () => {
    const domains = new DomainHandlerRegistry()
    const start = vi.fn(() => undefined)
    registerGroupCapabilities(domains, async () => new GroupService('one', '', vi.fn(), start, () => false))
    await expect(domains.dispatch(context(), 'groups.capabilities', {})).resolves.toEqual({ capabilities: [] })
    expect(start).not.toHaveBeenCalled()
  })
})
