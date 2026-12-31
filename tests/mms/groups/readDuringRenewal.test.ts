import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import type { BotRights, GroupPermissionMethod } from '../../../src/shared/groupPermissions'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { LargeReplies } from '../../../src/mms/groups/largeReplies'
import { registerPermissions, type GroupPermissionSource } from '../../../src/mms/groups/registerPermissions'
import { admissionOps } from '../../../src/mms/groups/runtime/livePersonal'
import { personalMethods, type PersonalManagementPort } from '../../../src/mms/groups/runtime/personalManagement'
import { PrivateSessions } from '../../../src/mms/groups/runtime/session'
import { groupPermissionSource } from '../../../src/mms/groups/runtime/source'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { DomainHandlerRegistry, DomainRpcError } from '../../../src/mms/protocol/domainRegistry'

const groupId = 'a'.repeat(32)
const memberId = 'b'.repeat(32)
const botId = 'c'.repeat(32)
const channelId = 'd'.repeat(32)
const target = { groupId, botId }
const binding = { profileId: 'p', groupId, memberId, stay: 'current' }
const ownerProof = { ...binding, botId, current: true, kind: 'personal', ownerStay: binding.stay } as const

const privateOps = [
  'groups.private.channels', 'groups.private.status', 'groups.private.preview', 'groups.private.list',
  'groups.private.open', 'groups.private.history', 'groups.private.start', 'groups.private.send', 'groups.private.people'
] as const

const allCaps = [
  'groups.features', 'groups.roles', 'groups.roles.list', 'groups.roles.save', 'groups.roles.remove',
  'groups.rights.answer', 'groups.bots.reply.checked', 'groups.rights.read', 'groups.rights.save',
  ...privateOps, ...personalMethods
]

type Deferred<T = void> = { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void }
function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makePort(version: number, lifetime: AbortSignal, opts: {
  read?: PersonalManagementPort['read']
  save?: PersonalManagementPort['save']
  classify?: PersonalManagementPort['classify']
} = {}) {
  const rights: BotRights = {
    ...target, groupOwner: memberId, personal: true, set: true, canEdit: true,
    about: '', version, agreements: [], skills: [],
    abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, name: 'Answer questions', about: 'Reply.', to: [] }]
  }
  const catalogue = {
    current: true, rolesVersion: version, groupId, owner: binding.stay, groupOwner: binding.stay,
    members: [{ memberId, stay: binding.stay }], roles: [], joined: [], calendars: [], enabled: [] as const,
    skills: []
  }
  const writes: string[] = []
  const port: PersonalManagementPort = {
    ...binding, lifetime, methods: [...personalMethods, 'groups.rights.read', 'groups.rights.save'],
    chat: { list: () => ({ bots: [{ id: 'mine', name: 'Scout', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    stream: {
      list: async () => catalogue,
      admit: async (key, build) => {
        build(catalogue)
        writes.push(key.opId)
        return { botId }
      }
    },
    classify: opts.classify ?? (async () => ownerProof),
    read: opts.read ?? (async () => ({ ...binding, current: true, rolesVersion: version, botOwnerId: memberId, calendars: [], rights })),
    save: opts.save ?? (async edit => {
      writes.push(edit.opId)
      return { version: version + 1 }
    })
  }
  return { port, rights, writes }
}

function harness() {
  const service = new GroupService('p', 'home', vi.fn())
  const watch = {}
  const ownerKey = 'same-login'
  const s0Life = new AbortController()
  const s1Life = new AbortController()
  const first = makePort(1, s0Life.signal)
  const fresh = makePort(2, s1Life.signal)
  let s0Still = true
  let s1Still = true
  let privateCalls = 0
  let rolesCalls = 0
  const makeSession = (still: () => boolean, opts: {
    watch?: object
    rights?: boolean
    privateVerified?: boolean
    roles?: boolean
  } = {}) => ({
    rights: opts.rights ?? true,
    roles: opts.roles ?? true,
    ownerTools: false,
    privateEnabled: opts.privateVerified ?? true,
    privateVerified: 'privateVerified' in opts ? opts.privateVerified : true,
    draftWorker: false,
    calendarWorker: false,
    methods: ['groups.roles.list', 'groups.roles.save', 'groups.rights.read', 'groups.rights.save'] as (
      'groups.roles.list' | 'groups.roles.save' | 'groups.rights.read' | 'groups.rights.save'
    )[],
    personal: [...personalMethods] as ('groups.personal.list' | 'groups.personal.add')[],
    personalOps: [...admissionOps, 'groups.rights.read', 'groups.rights.save'],
    watch: opts.watch ?? watch,
    still,
    call: vi.fn(async (method: string) => {
      if (method === 'groups.roles.list') {
        rolesCalls++
        return { groupId, version: still === (() => s0Still) ? 1 : 2, roles: [], canEdit: true }
      }
      throw new DomainRpcError('not_available', method)
    })
  })
  const makeOwner = (port: PersonalManagementPort, key = ownerKey) => ({
    port, ownerKey: key, epoch: 'e'.repeat(64), owner: 'o'.repeat(64), nativeProfile: 'n'.repeat(32),
    verify: vi.fn(async () => {}), phone: vi.fn(), runner: vi.fn()
  }) as unknown as NonNullable<Awaited<ReturnType<GroupService['liveOwner']>>>
  vi.spyOn(service, 'listed').mockResolvedValue(allCaps)
  vi.spyOn(service, 'capabilities').mockResolvedValue(allCaps as never)
  vi.spyOn(service, 'call').mockImplementation(async method => {
    if (method === 'groups.info') {
      return {
        groupId, name: 'Atlas', myMemberId: memberId, revision: '2', role: 'owner', retentionDays: 0,
        membersCanAddChannels: false, membersCanInvite: false, members: [{ memberId, name: 'Mina', role: 'owner' }],
        channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }],
        bots: [{ botId, name: 'Scout', ownerMemberId: memberId, online: true }]
      } as never
    }
    throw new DomainRpcError('not_available', method)
  })
  vi.spyOn(service, 'requestSession').mockResolvedValue(undefined)
  const watchReady = vi.spyOn(service, 'watchReady').mockResolvedValue(true)
  const permissionSession = vi.spyOn(service, 'permissionSession')
  const privateSession = vi.spyOn(service, 'privateSession')
  const liveOwner = vi.spyOn(service, 'liveOwner')
  const source = groupPermissionSource(async () => service)
  const domains = new DomainHandlerRegistry()
  registerPermissions(domains, async () => service, new LargeReplies(), source)
  const connBinding = { profileId: 'p', epoch: 1 }
  const connLife = new AbortController()
  const dispatch = <M extends GroupPermissionMethod>(method: M, params: Record<string, unknown>) =>
    domains.dispatch({
      get mms(): never { throw new Error('must not touch live profile') },
      globalSequence: () => 1,
      connection: { id: 'window', clientType: 'gui', binding: connBinding, lifetime: connLife.signal, capabilities: new Set([CHAT_CAPABILITY]) }
    }, method, params)
  const endFirst = () => { s0Still = false; s0Life.abort() }
  const makePrivate = (life: AbortSignal, _version: number) => ({
    lifetime: life,
    call: vi.fn(async (op: string) => {
      if (op === 'groups.private.channels') return { groupId, memberId, ownerId: memberId, channelIds: [channelId] }
      if (op === 'groups.private.list') {
        privateCalls++
        if (life.aborted) throw new DomainRpcError('cannot_check', 'reader ended')
        return { conversations: [], partial: false }
      }
      if (op === 'groups.private.status' || op === 'groups.private.send') {
        endFirst()
        throw new DomainRpcError('cannot_check', 'ended')
      }
      throw new DomainRpcError('not_available', op)
    })
  })
  return {
    service, watch, first, fresh, s0Life, s1Life, connBinding, connLife,
    makeSession, makeOwner, makePrivate, endFirst,
    watchReady, permissionSession, privateSession, liveOwner, dispatch,
    privateCalls: () => privateCalls, rolesCalls: () => rolesCalls,
    setS1Still: (v: boolean) => { s1Still = v },
    s0: () => makeSession(() => s0Still),
    s1: (opts?: Parameters<typeof makeSession>[1]) => makeSession(() => s1Still, opts)
  }
}

it('answers groups.rights.read once on the renewed session when the prior session ended after add', async () => {
  const f = harness()
  const renewal = deferred<boolean>()
  // Before reading rights, simulate groups.personal.add having ended the session while renewal is pending.
  f.first.port.read = async () => { throw new Error('must not read on ended session') }
  f.permissionSession
    .mockResolvedValueOnce(f.s0())
    .mockResolvedValueOnce(f.s1())
  f.privateSession
    .mockResolvedValueOnce(f.makePrivate(f.s0Life.signal, 1))
    .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
  f.liveOwner
    .mockResolvedValueOnce(f.makeOwner(f.first.port))
    .mockResolvedValueOnce(f.makeOwner(f.fresh.port))
  f.watchReady.mockImplementationOnce(() => renewal.promise)
  const originalClassify = f.first.port.classify
  f.first.port.classify = async (id, signal) => {
    f.endFirst()
    return originalClassify(id, signal)
  }
  const pending = f.dispatch('groups.rights.read', target)
  await vi.waitFor(() => expect(f.watchReady).toHaveBeenCalledTimes(1))
  renewal.resolve(true)
  await expect(pending).resolves.toMatchObject({ botId, version: 2, personal: true })
  expect(f.permissionSession).toHaveBeenCalledTimes(2)
  await f.service.close()
})

it('answers groups.personal.list, groups.roles.list, groups.private.list and groups.features once on the renewed session', async () => {
  for (const method of ['groups.personal.list', 'groups.roles.list', 'groups.private.list', 'groups.features'] as const) {
    const f = harness()
    const s0 = f.s0()
    const s1 = f.s1()
    f.permissionSession
      .mockResolvedValueOnce(s0)
      .mockResolvedValueOnce(s1)
    f.privateSession
      .mockResolvedValueOnce(f.makePrivate(f.s0Life.signal, 1))
      .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
    f.liveOwner
      .mockResolvedValueOnce(f.makeOwner(f.first.port))
      .mockResolvedValueOnce(f.makeOwner(f.fresh.port))
    if (method === 'groups.personal.list') {
      f.first.port.stream.list = async () => { f.endFirst(); throw new DomainRpcError('cannot_check', 'ended') }
    } else if (method === 'groups.roles.list') {
      // runtime.current() checks permissionSession once more after reading the renewed role list.
      f.permissionSession.mockResolvedValueOnce(s1)
      s0.call.mockImplementationOnce(async () => { f.endFirst(); throw new DomainRpcError('cannot_check', 'ended') })
      s1.call.mockImplementationOnce(async () => ({ groupId, version: 2, roles: [], canEdit: true }))
    } else if (method === 'groups.private.list') {
      f.privateSession.mockReset()
      f.privateSession
        .mockImplementationOnce(async () => {
          f.endFirst()
          return f.makePrivate(f.s0Life.signal, 1)
        })
        .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
    } else {
      // s0 returned early before privateSession; only the renewed s1 opens a sealed reader.
      f.permissionSession.mockReset()
      f.permissionSession
        .mockImplementationOnce(async () => {
          f.endFirst()
          return s0
        })
        .mockResolvedValueOnce(s1)
      f.privateSession.mockReset()
      f.privateSession.mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
      f.liveOwner.mockReset()
      f.liveOwner.mockResolvedValueOnce(f.makeOwner(f.fresh.port))
    }
    const params = method === 'groups.private.list' ? { groupId, channelId } : { groupId }
    const result = await f.dispatch(method, params)
    if (method === 'groups.features') expect(result).toMatchObject({ methods: expect.arrayContaining(['groups.rights.read', 'groups.private.list']) })
    else if (method === 'groups.roles.list') expect(result).toMatchObject({ groupId, version: 2 })
    else if (method === 'groups.private.list') expect(result).toEqual({ conversations: [] })
    else expect(result).toHaveProperty('bots')
    expect(f.permissionSession).toHaveBeenCalledTimes(method === 'groups.roles.list' ? 3 : 2)
    await f.service.close()
  }
})

it('offers private conversations although the Group changed while their session was opened', async () => {
  const f = harness()
  f.permissionSession.mockImplementation(async () => f.s1())
  f.liveOwner.mockResolvedValue(f.makeOwner(f.fresh.port))
  const ended = new DomainRpcError('cannot_check', 'the Group changed')
  const methods = async () => (await f.dispatch('groups.features', { groupId }) as { methods: string[] }).methods
  f.privateSession.mockRejectedValueOnce(ended).mockRejectedValueOnce(ended).mockResolvedValue(f.makePrivate(f.s1Life.signal, 2))
  expect(await methods()).toEqual(expect.arrayContaining(['groups.roles.list', 'groups.private.list', 'groups.private.start']))
  expect(f.privateSession).toHaveBeenCalledTimes(3)
  // One that never opens is not asked for without end, and one that is not there is not asked for again.
  for (const [answer, asked] of [[async () => { throw ended }, 4], [async () => undefined, 1]] as const) {
    f.privateSession.mockReset().mockImplementation(answer)
    const offered = await methods()
    expect(offered).toContain('groups.roles.list')
    expect(offered).not.toContain('groups.private.list')
    expect(f.privateSession).toHaveBeenCalledTimes(asked)
  }
  await f.service.close()
})

it('refuses a read in the gap after a real revocation (rights lost, watch replaced, or owner changed)', async () => {
  for (const reason of ['rights-revoked', 'watch-replaced', 'other-owner'] as const) {
    const f = harness()
    f.permissionSession
      .mockResolvedValueOnce(f.s0())
      .mockResolvedValueOnce(f.s1(
        reason === 'rights-revoked' ? { rights: false }
          : reason === 'watch-replaced' ? { watch: {} }
            : {}
      ))
    f.privateSession
      .mockResolvedValueOnce(f.makePrivate(f.s0Life.signal, 1))
      .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
    f.liveOwner
      .mockResolvedValueOnce(f.makeOwner(f.first.port))
      .mockResolvedValueOnce(f.makeOwner(f.fresh.port, reason === 'other-owner' ? 'other-login' : 'same-login'))
    f.first.port.classify = async () => { f.endFirst(); throw new DomainRpcError('cannot_check', 'ended') }
    await expect(f.dispatch('groups.rights.read', target), reason).rejects.toMatchObject({ code: 'cannot_check' })
    await f.service.close()
  }
})

it('never retries a write in the gap or a live-session refusal', async () => {
  // Live-session access_denied is never retried.
  const denied = harness()
  denied.permissionSession.mockResolvedValueOnce(denied.s0())
  denied.privateSession.mockResolvedValueOnce(denied.makePrivate(denied.s0Life.signal, 1))
  denied.liveOwner.mockResolvedValueOnce(denied.makeOwner(denied.first.port))
  denied.first.port.classify = async () => { throw new DomainRpcError('access_denied', 'no') }
  await expect(denied.dispatch('groups.rights.read', target)).rejects.toMatchObject({ code: 'access_denied' })
  expect(denied.permissionSession).toHaveBeenCalledTimes(1)
  await denied.service.close()

  // A write (groups.private.send) is never retried by registerPermissions, and keeps cannot_check.
  const write = harness()
  let statusCalls = 0
  write.permissionSession.mockResolvedValueOnce(write.s0())
  write.privateSession.mockResolvedValueOnce({
    lifetime: write.s0Life.signal,
    call: vi.fn(async (op: string) => {
      if (op === 'groups.private.channels') return { groupId, memberId, ownerId: memberId, channelIds: [channelId] }
      if (op === 'groups.private.list') {
        return {
          conversations: [{
            groupId, channelId, conversationId: 'e'.repeat(32), startedBy: memberId,
            head: '1', floor: '0', count: 0, unread: 0,
            audience: { everyone: false, laterReadEarlier: false, version: 1, readers: [{ memberId, name: 'Mina', why: 'you' }], bots: [] }
          }],
          partial: false
        }
      }
      if (op === 'groups.private.status' || op === 'groups.private.send') {
        statusCalls++
        write.endFirst()
        throw new DomainRpcError('cannot_check', 'ended')
      }
      throw new DomainRpcError('not_available', op)
    })
  })
  write.liveOwner.mockResolvedValueOnce(write.makeOwner(write.first.port))
  await expect(write.dispatch('groups.private.send', {
    groupId, conversationId: 'e'.repeat(32), clientMessageId: 'f'.repeat(32), text: 'hello', mentions: [], audienceVersion: 1
  })).rejects.toMatchObject({ code: 'cannot_check' })
  expect(statusCalls).toBe(1)
  expect(write.permissionSession).toHaveBeenCalledTimes(1)
  expect(write.watchReady).not.toHaveBeenCalled()
  await write.service.close()

  // A write arriving after the session already ended during resolve keeps cannot_check (never not_available).
  const writeGap = harness()
  const gapSession = writeGap.s0()
  writeGap.permissionSession.mockImplementationOnce(async () => {
    writeGap.endFirst()
    return gapSession
  })
  await expect(writeGap.dispatch('groups.private.send', {
    groupId, conversationId: 'e'.repeat(32), clientMessageId: 'f'.repeat(32), text: 'hello', mentions: [], audienceVersion: 1
  })).rejects.toMatchObject({ code: 'cannot_check' })
  expect(writeGap.permissionSession).toHaveBeenCalledTimes(1)
  expect(writeGap.watchReady).not.toHaveBeenCalled()
  await writeGap.service.close()
})

it('discards a stale reply from the ended session and answers from the renewed session', async () => {
  const f = harness()
  const s0 = f.s0()
  const s1 = f.s1()
  f.permissionSession
    .mockResolvedValueOnce(s0)
    .mockResolvedValueOnce(s1)
  f.privateSession
    .mockResolvedValueOnce(f.makePrivate(f.s0Life.signal, 1))
    .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
  f.liveOwner
    .mockResolvedValueOnce(f.makeOwner(f.first.port))
    .mockResolvedValueOnce(f.makeOwner(f.fresh.port))
  // Simulate old session returning a stale version right as the session ends.
  f.first.port.read = async () => {
    f.endFirst()
    return { ...binding, current: true, rolesVersion: 1, botOwnerId: memberId, calendars: [], rights: f.first.rights }
  }
  const result = await f.dispatch('groups.rights.read', target)
  expect(result).toMatchObject({ botId, version: 2 })
  expect(f.permissionSession).toHaveBeenCalledTimes(2)
  await f.service.close()

  // Also cover the registerPermissions boundary directly: a reply that resolves
  // right after the session ends is discarded and re-read on the renewed session.
  let ended = false
  let calls = 0
  const freshReply = { ...f.first.rights, version: 3 }
  const staleReply = { ...f.first.rights, version: 1 }
  const renewedSource: GroupPermissionSource = {
    methods: ['groups.rights.read'],
    available: async () => ['groups.rights.read'],
    subscribe: () => () => {},
    resolve: async () => ({
      'groups.rights.read': async () => {
        calls++
        ended = true
        return staleReply
      },
      readRenewal: {
        ended: () => ended,
        renew: async () => ({
          'groups.rights.read': async () => {
            calls++
            return freshReply
          }
        })
      }
    })
  }
  const domains = new DomainHandlerRegistry()
  const svc = new GroupService('p', 'home', vi.fn())
  registerPermissions(domains, async () => svc, new LargeReplies(), renewedSource)
  const resolved = await domains.dispatch({
    get mms(): never { throw new Error('must not touch live profile') },
    globalSequence: () => 1,
    connection: { id: 'window', clientType: 'gui', binding: { profileId: 'p', epoch: 1 }, lifetime: new AbortController().signal, capabilities: new Set([CHAT_CAPABILITY]) }
  }, 'groups.rights.read', target)
  expect(resolved).toMatchObject({ botId, version: 3 })
  expect(calls).toBe(2)
  await svc.close()
})

it('fails closed when renewal fails or when the account switches during the wait', async () => {
  // Failed renewal -> cannot_check (not a hang).
  const failed = harness()
  failed.permissionSession.mockResolvedValueOnce(failed.s0())
  failed.privateSession.mockResolvedValueOnce(failed.makePrivate(failed.s0Life.signal, 1))
  failed.liveOwner.mockResolvedValueOnce(failed.makeOwner(failed.first.port))
  failed.watchReady.mockResolvedValueOnce(false)
  failed.first.port.classify = async () => { failed.endFirst(); throw new DomainRpcError('cannot_check', 'ended') }
  await expect(failed.dispatch('groups.rights.read', target)).rejects.toMatchObject({ code: 'cannot_check' })
  await failed.service.close()

  // Account switch during wait -> unavailable ('Window changed').
  const switched = harness()
  const gate = deferred<boolean>()
  switched.permissionSession
    .mockResolvedValueOnce(switched.s0())
    .mockResolvedValueOnce(switched.s1())
  switched.privateSession
    .mockResolvedValueOnce(switched.makePrivate(switched.s0Life.signal, 1))
    .mockResolvedValueOnce(switched.makePrivate(switched.s1Life.signal, 2))
  switched.liveOwner
    .mockResolvedValueOnce(switched.makeOwner(switched.first.port))
    .mockResolvedValueOnce(switched.makeOwner(switched.fresh.port))
  switched.watchReady.mockImplementationOnce(() => gate.promise)
  switched.first.port.classify = async () => { switched.endFirst(); throw new DomainRpcError('cannot_check', 'ended') }
  const pending = switched.dispatch('groups.rights.read', target)
  await vi.waitFor(() => expect(switched.watchReady).toHaveBeenCalledTimes(1))
  switched.connBinding.epoch++
  gate.resolve(true)
  await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
  await switched.service.close()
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

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function realWatchHarness() {
  const child = new Child()
  const service = new GroupService('p', 'home', vi.fn(), () => child)
  vi.spyOn(service, 'privateSession').mockResolvedValue(undefined)
  vi.spyOn(service, 'requestSession').mockResolvedValue(undefined)
  const source = groupPermissionSource(async () => service)
  const domains = new DomainHandlerRegistry()
  registerPermissions(domains, async () => service, new LargeReplies(), source)
  const connBinding = { profileId: 'p', epoch: 1 }
  const connLife = new AbortController()
  const dispatch = <M extends GroupPermissionMethod>(method: M, params: Record<string, unknown>) =>
    domains.dispatch({
      get mms(): never { throw new Error('must not touch live profile') },
      globalSequence: () => 1,
      connection: { id: 'window', clientType: 'gui', binding: connBinding, lifetime: connLife.signal, capabilities: new Set([CHAT_CAPABILITY]) }
    }, method, params)
  return { child, service, dispatch }
}

async function openChild(child: Child, service: GroupService) {
  const listed = service.listed()
  await tick()
  child.receive({ re: 1, result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, ...allCaps] } })
  await listed
  const internals = service as unknown as {
    session: object
    watches: Map<string, {
      session: object
      input: { groupId: string; channels: { channelId: string; head: string }[] }
      channels: { channelId: string; head: string }[]
      revision?: string
      shown: Map<string, string>
      ready: Promise<void>
      permissionEpoch?: symbol
      renewing?: boolean
      replacing?: { watchId?: string }
      leaving?: boolean
      notLive?: unknown
      windows: Map<string, () => void>
      cancel: AbortController
      waiting: number
      watchId?: string
    }>
  }
  const ready = deferred<void>()
  const watch = {
    session: internals.session,
    input: { groupId, channels: [{ channelId, head: '0' }] },
    channels: [{ channelId, head: '0' }],
    revision: '1',
    shown: new Map<string, string>(),
    ready: ready.promise,
    permissionEpoch: Symbol(),
    renewing: true,
    replacing: undefined as { watchId?: string } | undefined,
    leaving: undefined as boolean | undefined,
    notLive: undefined as unknown,
    windows: new Map([['w', () => {}]]),
    cancel: new AbortController(),
    waiting: 0,
    watchId: '1'
  }
  internals.watches.set(groupId, watch)
  return { internals, watch, ready }
}

it('R1: waits on watchReady and acquires once when real GroupService.permissionSession throws unavailable for a renewing watch', async () => {
  const f = realWatchHarness()
  const { watch, ready } = await openChild(f.child, f.service)
  const watchReady = vi.spyOn(f.service, 'watchReady')
  const pending = f.dispatch('groups.roles.list', { groupId })
  await vi.waitFor(() => expect(watchReady).toHaveBeenCalledTimes(1))
  expect(f.child.requests.filter(req => req.op === 'groups.features')).toHaveLength(0)

  watch.renewing = false
  watch.revision = '2'
  watch.permissionEpoch = Symbol()
  ready.resolve()

  const replyOp = async (op: string, result: unknown) => {
    await vi.waitFor(() => expect(f.child.requests.at(-1)?.op).toBe(op))
    const req = f.child.requests.at(-1)!
    f.child.receive({ re: req.id, result })
  }
  await replyOp('groups.features', { methods: ['groups.roles.list'], private: true })
  await replyOp('groups.roles.list', { groupId, version: 2, roles: [], canEdit: true })
  await replyOp('groups.info', {
    groupId, name: 'Atlas', myMemberId: memberId, revision: '2', role: 'owner', retentionDays: 0,
    membersCanAddChannels: false, membersCanInvite: false, members: [{ memberId, name: 'Mina', role: 'owner' }],
    channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }], bots: []
  })
  await replyOp('groups.features', { methods: ['groups.roles.list'], private: true })
  await expect(pending).resolves.toEqual({ groupId, version: 2, canEdit: true, roles: [] })
  await f.service.close()
})

it('R1: propagates unavailable without retrying when the watch is not renewing, was replaced, or the call is a write', async () => {
  // Non-renewing watch (notLive) -> unavailable, watchReady never called.
  const notRenewing = realWatchHarness()
  const nr = await openChild(notRenewing.child, notRenewing.service)
  nr.watch.renewing = false
  nr.watch.notLive = 'missing'
  const nrWait = vi.spyOn(notRenewing.service, 'watchReady')
  await expect(notRenewing.dispatch('groups.roles.list', { groupId })).rejects.toMatchObject({ code: 'unavailable' })
  expect(nrWait).not.toHaveBeenCalled()
  await notRenewing.service.close()

  // Replaced watch object (even if the replacement is renewing) -> unavailable, watchReady never called.
  const replaced = realWatchHarness()
  const rp = await openChild(replaced.child, replaced.service)
  const rpWait = vi.spyOn(replaced.service, 'watchReady')
  const origIsRenewing = replaced.service.isWatchRenewing.bind(replaced.service)
  vi.spyOn(replaced.service, 'isWatchRenewing').mockImplementation((gid, w) => {
    rp.internals.watches.set(gid, { ...rp.watch, watchId: '2', renewing: true })
    return origIsRenewing(gid, w)
  })
  await expect(replaced.dispatch('groups.roles.list', { groupId })).rejects.toMatchObject({ code: 'unavailable' })
  expect(rpWait).not.toHaveBeenCalled()
  await replaced.service.close()

  // Write arriving while the watch is renewing -> never retried, keeps unavailable (not not_available).
  const write = realWatchHarness()
  await openChild(write.child, write.service)
  const writeWait = vi.spyOn(write.service, 'watchReady')
  await expect(write.dispatch('groups.private.send', {
    groupId, conversationId: 'e'.repeat(32), clientMessageId: 'f'.repeat(32), text: 'hello', mentions: [], audienceVersion: 1
  })).rejects.toMatchObject({ code: 'unavailable' })
  expect(writeWait).not.toHaveBeenCalled()
  await write.service.close()
})

it('R2: never retries a live private refusal even when PrivateSessions aborts the sealed lifetime, and preserves its original code', async () => {
  // Real PrivateSessions + privateRuntime: refusal aborts sealed.lifetime while session.still() stays true.
  for (const code of ['access_denied', 'stale_revision', 'cannot_check'] as const) {
    const f = harness()
    const sessions = new PrivateSessions()
    let listCalls = 0
    const sealed = await sessions.open(groupId, undefined, async op => {
      if (op === 'groups.features') return { groupId, private: true, methods: [...privateOps] }
      if (op === 'groups.private.channels') return { groupId, memberId, ownerId: memberId, channelIds: [channelId] }
      if (op === 'groups.private.list') {
        listCalls++
        throw new DomainRpcError(code, 'live refusal')
      }
      throw new DomainRpcError('not_available', op)
    })
    f.permissionSession.mockResolvedValueOnce(f.s0())
    f.privateSession.mockResolvedValueOnce(sealed)
    f.liveOwner.mockResolvedValueOnce(f.makeOwner(f.first.port))
    await expect(f.dispatch('groups.private.list', { groupId, channelId }), code).rejects.toMatchObject({ code: 'cannot_check' })
    expect(sealed?.lifetime.aborted).toBe(true)
    expect(listCalls).toBe(1)
    expect(f.permissionSession).toHaveBeenCalledTimes(1)
    expect(f.watchReady).not.toHaveBeenCalled()
    await f.service.close()
  }

  // Missing sealed reader while session.still() is true is never renewal evidence.
  const missing = harness()
  missing.permissionSession.mockResolvedValueOnce(missing.s0())
  missing.privateSession.mockResolvedValueOnce(undefined)
  await expect(missing.dispatch('groups.private.list', { groupId, channelId })).rejects.toMatchObject({ code: 'not_available' })
  expect(missing.permissionSession).toHaveBeenCalledTimes(1)
  expect(missing.watchReady).not.toHaveBeenCalled()
  await missing.service.close()

  // Live-session refusal returning its original code directly is preserved without retry.
  for (const code of ['access_denied', 'stale_revision'] as const) {
    let calls = 0
    let renewCalls = 0
    const src: GroupPermissionSource = {
      methods: ['groups.private.list'],
      available: async () => ['groups.private.list'],
      subscribe: () => () => {},
      resolve: async () => ({
        'groups.private.list': async () => {
          calls++
          throw new DomainRpcError(code, 'refused')
        },
        readRenewal: {
          ended: () => false,
          renew: async () => { renewCalls++; return {} }
        }
      })
    }
    const domains = new DomainHandlerRegistry()
    const svc = new GroupService('p', 'home', vi.fn())
    registerPermissions(domains, async () => svc, new LargeReplies(), src)
    await expect(domains.dispatch({
      get mms(): never { throw new Error('must not touch live profile') },
      globalSequence: () => 1,
      connection: { id: 'window', clientType: 'gui', binding: { profileId: 'p', epoch: 1 }, lifetime: new AbortController().signal, capabilities: new Set([CHAT_CAPABILITY]) }
    }, 'groups.private.list', { groupId, channelId }), code).rejects.toMatchObject({ code })
    expect(calls).toBe(1)
    expect(renewCalls).toBe(0)
    await svc.close()
  }
})

it('R3: rechecks session liveness after groups.capabilities() in groups.features and never returns a stale offer', async () => {
  // Non-owner session revoked while capabilities is pending -> renewed offer has no rights methods.
  const f = harness()
  const capsGate = deferred<string[]>()
  vi.spyOn(f.service, 'capabilities').mockImplementationOnce(() => capsGate.promise as never)
  const initial = f.s0()
  initial.personal = []
  const revoked = f.s1({ rights: false })
  revoked.methods = ['groups.roles.list']
  revoked.personal = []
  f.permissionSession
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(revoked)
  f.privateSession
    .mockResolvedValueOnce(f.makePrivate(f.s0Life.signal, 1))
    .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))

  const pending = f.dispatch('groups.features', { groupId })
  await vi.waitFor(() => expect(f.service.capabilities).toHaveBeenCalledTimes(1))
  f.endFirst()
  capsGate.resolve(allCaps)
  const result = await pending as { methods: string[] }
  expect(result.methods).toContain('groups.roles.list')
  expect(result.methods).not.toContain('groups.rights.read')
  expect(result.methods).not.toContain('groups.rights.save')
  expect(result.methods).not.toContain('groups.personal.add')
  expect(result.methods).not.toContain('groups.personal.list')
  expect(f.permissionSession).toHaveBeenCalledTimes(2)
  await f.service.close()

  // Owner-bound session revoked while capabilities is pending -> cannot_check, never the old offer.
  const ownerRevoked = harness()
  const ownerGate = deferred<string[]>()
  vi.spyOn(ownerRevoked.service, 'capabilities').mockImplementationOnce(() => ownerGate.promise as never)
  const lostRights = ownerRevoked.s1({ rights: false })
  lostRights.methods = ['groups.roles.list']
  lostRights.personal = []
  ownerRevoked.permissionSession
    .mockResolvedValueOnce(ownerRevoked.s0())
    .mockResolvedValueOnce(lostRights)
  ownerRevoked.privateSession
    .mockResolvedValueOnce(ownerRevoked.makePrivate(ownerRevoked.s0Life.signal, 1))
    .mockResolvedValueOnce(ownerRevoked.makePrivate(ownerRevoked.s1Life.signal, 2))
  ownerRevoked.liveOwner.mockResolvedValueOnce(ownerRevoked.makeOwner(ownerRevoked.first.port))
  const ownerPending = ownerRevoked.dispatch('groups.features', { groupId })
  await vi.waitFor(() => expect(ownerRevoked.service.capabilities).toHaveBeenCalledTimes(1))
  ownerRevoked.endFirst()
  ownerGate.resolve(allCaps)
  await expect(ownerPending).rejects.toMatchObject({ code: 'cannot_check' })
  await ownerRevoked.service.close()

  // Revoked while capabilities is pending and renewal fails -> cannot_check, never the old offer.
  const failed = harness()
  const failedGate = deferred<string[]>()
  vi.spyOn(failed.service, 'capabilities').mockImplementationOnce(() => failedGate.promise as never)
  failed.permissionSession.mockResolvedValueOnce(failed.s0())
  failed.privateSession.mockResolvedValueOnce(failed.makePrivate(failed.s0Life.signal, 1))
  failed.liveOwner.mockResolvedValueOnce(failed.makeOwner(failed.first.port))
  failed.watchReady.mockResolvedValueOnce(false)
  const failedPending = failed.dispatch('groups.features', { groupId })
  await vi.waitFor(() => expect(failed.service.capabilities).toHaveBeenCalledTimes(1))
  failed.endFirst()
  failedGate.resolve(allCaps)
  await expect(failedPending).rejects.toMatchObject({ code: 'cannot_check' })
  await failed.service.close()
})

it('R4: preserves original codes without retrying live-session errors and fails closed on lost private verification', async () => {
  for (const code of ['cannot_check', 'unavailable', 'withdrawn', 'stale_revision', 'not_available'] as const) {
    let calls = 0
    let renewCalls = 0
    const src: GroupPermissionSource = {
      methods: ['groups.rights.read'],
      available: async () => ['groups.rights.read'],
      subscribe: () => () => {},
      resolve: async () => ({
        'groups.rights.read': async () => {
          calls++
          throw new DomainRpcError(code, 'live failure')
        },
        readRenewal: {
          ended: () => false,
          renew: async () => { renewCalls++; return {} }
        }
      })
    }
    const domains = new DomainHandlerRegistry()
    const svc = new GroupService('p', 'home', vi.fn())
    registerPermissions(domains, async () => svc, new LargeReplies(), src)
    await expect(domains.dispatch({
      get mms(): never { throw new Error('must not touch live profile') },
      globalSequence: () => 1,
      connection: { id: 'window', clientType: 'gui', binding: { profileId: 'p', epoch: 1 }, lifetime: new AbortController().signal, capabilities: new Set([CHAT_CAPABILITY]) }
    }, 'groups.rights.read', target), code).rejects.toMatchObject({ code })
    expect(calls).toBe(1)
    expect(renewCalls).toBe(0)
    await svc.close()
  }

  for (const privateVerified of [false, undefined] as const) {
    for (const method of ['groups.rights.read', 'groups.private.list'] as const) {
      const f = harness()
      f.permissionSession
        .mockResolvedValueOnce(f.s0())
        .mockResolvedValueOnce(f.s1({ privateVerified }))
      f.privateSession
        .mockResolvedValueOnce(f.makePrivate(f.s0Life.signal, 1))
        .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
      f.liveOwner
        .mockResolvedValueOnce(f.makeOwner(f.first.port))
        .mockResolvedValueOnce(f.makeOwner(f.fresh.port))
      if (method === 'groups.rights.read') {
        f.first.port.classify = async () => { f.endFirst(); throw new DomainRpcError('cannot_check', 'ended') }
      } else {
        f.privateSession.mockReset()
        f.privateSession
          .mockImplementationOnce(async () => { f.endFirst(); return f.makePrivate(f.s0Life.signal, 1) })
          .mockResolvedValueOnce(f.makePrivate(f.s1Life.signal, 2))
      }
      const params = method === 'groups.private.list' ? { groupId, channelId } : target
      await expect(f.dispatch(method, params), `${method}:${String(privateVerified)}`).rejects.toMatchObject({ code: 'cannot_check' })
      expect(f.permissionSession).toHaveBeenCalledTimes(2)
      await f.service.close()
    }
  }
})

it('R3: retries groups.features at most once on a failed renewal and fails closed with cannot_check', async () => {
  // Failed renewal triggered after capabilities() runs renew() exactly once.
  let renewCalls = 0
  let ended = false
  const capsGate = deferred<string[]>()
  const svc = new GroupService('p', 'home', vi.fn())
  vi.spyOn(svc, 'listed').mockResolvedValue(allCaps)
  vi.spyOn(svc, 'capabilities').mockImplementationOnce(() => capsGate.promise as never)
  const src: GroupPermissionSource = {
    methods: ['groups.roles.list'],
    available: async () => ['groups.roles.list'],
    subscribe: () => () => {},
    resolve: async () => ({
      'groups.roles.list': async () => ({ groupId, version: 1, roles: [], canEdit: true }),
      still: () => !ended,
      readRenewal: {
        ended: () => ended,
        renew: async () => {
          renewCalls++
          return undefined
        }
      }
    })
  }
  const domains = new DomainHandlerRegistry()
  registerPermissions(domains, async () => svc, new LargeReplies(), src)
  const oncePending = domains.dispatch({
    get mms(): never { throw new Error('must not touch live profile') },
    globalSequence: () => 1,
    connection: { id: 'window', clientType: 'gui', binding: { profileId: 'p', epoch: 1 }, lifetime: new AbortController().signal, capabilities: new Set([CHAT_CAPABILITY]) }
  }, 'groups.features', { groupId })
  await vi.waitFor(() => expect(svc.capabilities).toHaveBeenCalledTimes(1))
  ended = true
  capsGate.resolve(allCaps)
  await expect(oncePending).rejects.toMatchObject({ code: 'cannot_check' })
  expect(renewCalls).toBe(1)
  await svc.close()

  // Renewed session expiring during resolveWith -> cannot_check, never an empty offer.
  const expired = harness()
  const expGate = deferred<string[]>()
  vi.spyOn(expired.service, 'capabilities').mockImplementationOnce(() => expGate.promise as never)
  expired.permissionSession
    .mockResolvedValueOnce(expired.s0())
    .mockResolvedValueOnce(expired.s1())
  expired.privateSession
    .mockResolvedValueOnce(expired.makePrivate(expired.s0Life.signal, 1))
    .mockImplementationOnce(async () => {
      expired.setS1Still(false)
      return expired.makePrivate(expired.s1Life.signal, 2)
    })
  expired.liveOwner.mockResolvedValueOnce(expired.makeOwner(expired.first.port))
  const expPending = expired.dispatch('groups.features', { groupId })
  await vi.waitFor(() => expect(expired.service.capabilities).toHaveBeenCalledTimes(1))
  expired.endFirst()
  expGate.resolve(allCaps)
  await expect(expPending).rejects.toMatchObject({ code: 'cannot_check' })
  expect(expired.watchReady).toHaveBeenCalledTimes(1)
  expect(expired.permissionSession).toHaveBeenCalledTimes(2)
  await expired.service.close()

  // Owner change during renewal -> cannot_check, never an empty offer.
  const ownerChanged = harness()
  const ownGate = deferred<string[]>()
  vi.spyOn(ownerChanged.service, 'capabilities').mockImplementationOnce(() => ownGate.promise as never)
  ownerChanged.permissionSession
    .mockResolvedValueOnce(ownerChanged.s0())
    .mockResolvedValueOnce(ownerChanged.s1())
  ownerChanged.privateSession
    .mockResolvedValueOnce(ownerChanged.makePrivate(ownerChanged.s0Life.signal, 1))
    .mockResolvedValueOnce(ownerChanged.makePrivate(ownerChanged.s1Life.signal, 2))
  ownerChanged.liveOwner
    .mockResolvedValueOnce(ownerChanged.makeOwner(ownerChanged.first.port))
    .mockResolvedValueOnce(ownerChanged.makeOwner(ownerChanged.fresh.port, 'other-login'))
  const ownPending = ownerChanged.dispatch('groups.features', { groupId })
  await vi.waitFor(() => expect(ownerChanged.service.capabilities).toHaveBeenCalledTimes(1))
  ownerChanged.endFirst()
  ownGate.resolve(allCaps)
  await expect(ownPending).rejects.toMatchObject({ code: 'cannot_check' })
  expect(ownerChanged.watchReady).toHaveBeenCalledTimes(1)
  expect(ownerChanged.permissionSession).toHaveBeenCalledTimes(2)
  await ownerChanged.service.close()
})

it('answers groups.rights.read, groups.private.list and groups.features on the third session after two ended sessions', async () => {
  // groups.rights.read: s0 and s1 end during classify; s2 answers with version 3.
  const rights = harness()
  const s0Life = new AbortController(), s1Life = new AbortController(), s2Life = new AbortController()
  let s0Alive = true, s1Alive = true
  const s2Alive = true
  const p0 = makePort(1, s0Life.signal)
  const p1 = makePort(2, s1Life.signal)
  const p2 = makePort(3, s2Life.signal)
  p0.port.classify = async () => { s0Alive = false; s0Life.abort(); throw new DomainRpcError('cannot_check', 'ended') }
  p1.port.classify = async () => { s1Alive = false; s1Life.abort(); throw new DomainRpcError('cannot_check', 'ended') }
  p0.port.read = async () => { throw new Error('must not read on ended s0') }
  p1.port.read = async () => { throw new Error('must not read on ended s1') }
  rights.permissionSession
    .mockResolvedValueOnce(rights.makeSession(() => s0Alive))
    .mockResolvedValueOnce(rights.makeSession(() => s1Alive))
    .mockResolvedValueOnce(rights.makeSession(() => s2Alive))
  rights.privateSession
    .mockResolvedValueOnce(rights.makePrivate(s0Life.signal, 1))
    .mockResolvedValueOnce(rights.makePrivate(s1Life.signal, 2))
    .mockResolvedValueOnce(rights.makePrivate(s2Life.signal, 3))
  rights.liveOwner
    .mockResolvedValueOnce(rights.makeOwner(p0.port))
    .mockResolvedValueOnce(rights.makeOwner(p1.port))
    .mockResolvedValueOnce(rights.makeOwner(p2.port))
  await expect(rights.dispatch('groups.rights.read', target)).resolves.toMatchObject({ botId, version: 3, personal: true })
  expect(rights.watchReady).toHaveBeenCalledTimes(2)
  expect(rights.permissionSession).toHaveBeenCalledTimes(3)
  await rights.service.close()

  // groups.private.list: s0 ends during privateSession; s1 ends during list; s2 answers.
  const priv = harness()
  const ps0Life = new AbortController(), ps1Life = new AbortController(), ps2Life = new AbortController()
  let ps0Alive = true, ps1Alive = true
  const ps2Alive = true
  priv.permissionSession
    .mockResolvedValueOnce(priv.makeSession(() => ps0Alive))
    .mockResolvedValueOnce(priv.makeSession(() => ps1Alive))
    .mockResolvedValueOnce(priv.makeSession(() => ps2Alive))
  priv.privateSession
    .mockImplementationOnce(async () => {
      ps0Alive = false
      ps0Life.abort()
      return priv.makePrivate(ps0Life.signal, 1)
    })
    .mockResolvedValueOnce({
      lifetime: ps1Life.signal,
      call: vi.fn(async (op: string) => {
        if (op === 'groups.private.channels') return { groupId, memberId, ownerId: memberId, channelIds: [channelId] }
        if (op === 'groups.private.list') {
          ps1Alive = false
          ps1Life.abort()
          throw new DomainRpcError('cannot_check', 'ended')
        }
        throw new DomainRpcError('not_available', op)
      })
    })
    .mockResolvedValueOnce(priv.makePrivate(ps2Life.signal, 3))
  priv.liveOwner
    .mockResolvedValueOnce(priv.makeOwner(makePort(2, ps1Life.signal).port))
    .mockResolvedValueOnce(priv.makeOwner(makePort(3, ps2Life.signal).port))
  await expect(priv.dispatch('groups.private.list', { groupId, channelId })).resolves.toEqual({ conversations: [] })
  expect(priv.watchReady).toHaveBeenCalledTimes(2)
  expect(priv.permissionSession).toHaveBeenCalledTimes(3)
  await priv.service.close()

  // groups.features: s0 and s1 end while capabilities() is pending; s2 answers with full methods.
  const feat = harness()
  const fs0Life = new AbortController(), fs1Life = new AbortController(), fs2Life = new AbortController()
  let fs0Alive = true, fs1Alive = true
  const fs2Alive = true
  const gate1 = deferred<string[]>()
  const gate2 = deferred<string[]>()
  vi.spyOn(feat.service, 'capabilities')
    .mockImplementationOnce(() => gate1.promise as never)
    .mockImplementationOnce(() => gate2.promise as never)
  feat.permissionSession
    .mockResolvedValueOnce(feat.makeSession(() => fs0Alive))
    .mockResolvedValueOnce(feat.makeSession(() => fs1Alive))
    .mockResolvedValueOnce(feat.makeSession(() => fs2Alive))
  feat.privateSession
    .mockResolvedValueOnce(feat.makePrivate(fs0Life.signal, 1))
    .mockResolvedValueOnce(feat.makePrivate(fs1Life.signal, 2))
    .mockResolvedValueOnce(feat.makePrivate(fs2Life.signal, 3))
  feat.liveOwner
    .mockResolvedValueOnce(feat.makeOwner(makePort(1, fs0Life.signal).port))
    .mockResolvedValueOnce(feat.makeOwner(makePort(2, fs1Life.signal).port))
    .mockResolvedValueOnce(feat.makeOwner(makePort(3, fs2Life.signal).port))
  const pending = feat.dispatch('groups.features', { groupId })
  await vi.waitFor(() => expect(feat.service.capabilities).toHaveBeenCalledTimes(1))
  fs0Alive = false; fs0Life.abort(); gate1.resolve(allCaps)
  await vi.waitFor(() => expect(feat.service.capabilities).toHaveBeenCalledTimes(2))
  fs1Alive = false; fs1Life.abort(); gate2.resolve(allCaps)
  await expect(pending).resolves.toMatchObject({ methods: expect.arrayContaining(['groups.rights.read', 'groups.private.list']) })
  expect(feat.watchReady).toHaveBeenCalledTimes(2)
  expect(feat.permissionSession).toHaveBeenCalledTimes(3)
  await feat.service.close()
})

it('refuses mid-retry when access is revoked on the third session', async () => {
  for (const reason of ['rights-revoked', 'watch-replaced', 'other-owner'] as const) {
    const f = harness()
    const s0Life = new AbortController(), s1Life = new AbortController(), s2Life = new AbortController()
    let s0Alive = true, s1Alive = true
    const s2Alive = true
    const p0 = makePort(1, s0Life.signal)
    const p1 = makePort(2, s1Life.signal)
    const p2 = makePort(3, s2Life.signal)
    p0.port.classify = async () => { s0Alive = false; s0Life.abort(); throw new DomainRpcError('cannot_check', 'ended') }
    p1.port.classify = async () => { s1Alive = false; s1Life.abort(); throw new DomainRpcError('cannot_check', 'ended') }
    p2.port.read = async () => { throw new Error('must not read after revocation') }
    f.permissionSession
      .mockResolvedValueOnce(f.makeSession(() => s0Alive))
      .mockResolvedValueOnce(f.makeSession(() => s1Alive))
      .mockResolvedValueOnce(f.makeSession(() => s2Alive,
        reason === 'rights-revoked' ? { rights: false }
          : reason === 'watch-replaced' ? { watch: {} }
            : {}
      ))
    f.privateSession
      .mockResolvedValueOnce(f.makePrivate(s0Life.signal, 1))
      .mockResolvedValueOnce(f.makePrivate(s1Life.signal, 2))
      .mockResolvedValueOnce(f.makePrivate(s2Life.signal, 3))
    f.liveOwner
      .mockResolvedValueOnce(f.makeOwner(p0.port))
      .mockResolvedValueOnce(f.makeOwner(p1.port))
      .mockResolvedValueOnce(f.makeOwner(p2.port, reason === 'other-owner' ? 'other-login' : 'same-login'))
    await expect(f.dispatch('groups.rights.read', target), reason).rejects.toMatchObject({ code: 'cannot_check' })
    expect(f.watchReady).toHaveBeenCalledTimes(2)
    await f.service.close()
  }
})

it('shares one 10s watchReady deadline across renewals and bounds retries at 4', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(1_000)
    const f = harness()
    const budgets: number[] = []
    const lives = Array.from({ length: 3 }, () => new AbortController())
    const alive = [true, true, true]
    lives.forEach((life, i) => {
      const p = makePort(i + 1, life.signal)
      p.port.classify = async () => { alive[i] = false; life.abort(); throw new DomainRpcError('cannot_check', 'ended') }
      f.permissionSession.mockResolvedValueOnce(f.makeSession(() => alive[i]))
      f.privateSession.mockResolvedValueOnce(f.makePrivate(life.signal, i + 1))
      f.liveOwner.mockResolvedValueOnce(f.makeOwner(p.port))
    })
    f.watchReady.mockImplementation(async (_groupId, _watch, _signal, ms = 10_000) => {
      budgets.push(ms)
      vi.setSystemTime(Date.now() + (budgets.length === 1 ? 6_000 : 4_000))
      return true
    })
    await expect(f.dispatch('groups.rights.read', target)).rejects.toMatchObject({ code: 'cannot_check' })
    expect(budgets).toEqual([10_000, 4_000])
    expect(f.watchReady).toHaveBeenCalledTimes(2)
    await f.service.close()

    const capped = harness()
    const cappedLives = Array.from({ length: 5 }, () => new AbortController())
    const cappedAlive = [true, true, true, true, true]
    cappedLives.forEach((life, i) => {
      const p = makePort(i + 1, life.signal)
      p.port.classify = async () => { cappedAlive[i] = false; life.abort(); throw new DomainRpcError('cannot_check', 'ended') }
      capped.permissionSession.mockResolvedValueOnce(capped.makeSession(() => cappedAlive[i]))
      capped.privateSession.mockResolvedValueOnce(capped.makePrivate(life.signal, i + 1))
      capped.liveOwner.mockResolvedValueOnce(capped.makeOwner(p.port))
    })
    capped.watchReady.mockResolvedValue(true)
    await expect(capped.dispatch('groups.rights.read', target)).rejects.toMatchObject({ code: 'cannot_check' })
    expect(capped.watchReady).toHaveBeenCalledTimes(4)
    expect(capped.permissionSession).toHaveBeenCalledTimes(5)
    await capped.service.close()
  } finally {
    vi.useRealTimers()
  }
})
