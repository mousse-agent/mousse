import { expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import type { BotRights, GroupPermissionMethod } from '../../../src/shared/groupPermissions'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { LargeReplies } from '../../../src/mms/groups/largeReplies'
import { registerPermissions, type GroupPermissionSource } from '../../../src/mms/groups/registerPermissions'
import { admissionOps } from '../../../src/mms/groups/runtime/livePersonal'
import { personalMethods, type PersonalManagementPort } from '../../../src/mms/groups/runtime/personalManagement'
import { groupPermissionSource } from '../../../src/mms/groups/runtime/source'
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
      f.permissionSession.mockReset()
      f.permissionSession
        .mockImplementationOnce(async () => {
          f.endFirst()
          return s0
        })
        .mockResolvedValueOnce(s1)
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

  // A write (groups.private.send) is never retried by registerPermissions.
  const write = harness()
  write.permissionSession.mockResolvedValueOnce(write.s0())
  write.privateSession.mockResolvedValueOnce(write.makePrivate(write.s0Life.signal, 1))
  write.liveOwner.mockResolvedValueOnce(write.makeOwner(write.first.port))
  await expect(write.dispatch('groups.private.send', {
    groupId, conversationId: 'e'.repeat(32), clientMessageId: 'f'.repeat(32), text: 'hello', mentions: [], audienceVersion: 1
  })).rejects.toMatchObject({ code: 'cannot_check' })
  expect(write.permissionSession).toHaveBeenCalledTimes(1)
  expect(write.watchReady).not.toHaveBeenCalled()
  await write.service.close()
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
