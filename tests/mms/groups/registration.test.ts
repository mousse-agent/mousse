import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_LARGE_REPLIES, GROUP_REPLY_PART_SIZE } from '../../../src/shared/groupLargeReplies'
import { registerResponders } from '../../../src/mms/groups/bots/registerResponders'
import { responderModels } from '../../../src/mms/groups/bots/responderModel'
import type { OneShotRequest } from '../../../src/mms/harness/gateway'
import { groupProfileProvisioned } from '../../../src/mms/groups/pipe'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { registerGroupCapabilities, registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import type { GroupPermissionEvent } from '../../../src/shared/groupPermissions'
import type { HostedGroups } from '../../../src/mms/groups/hosted/HostedGroups'
import {
  DomainHandlerRegistry,
  type DomainConnectionContext
} from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'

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

describe('Groups local dispatch', () => {
  it('never stores a restricted reply for later retrieval after access can change', async () => {
    const domains = new DomainHandlerRegistry()
    const service = new GroupService('one', '', vi.fn(), () => undefined)
    const methods = ['groups.approvals.list'] as const
    const empty = { cards: [], agreements: [] }
    const list = vi.fn().mockResolvedValueOnce({ ...empty, cards: [{ text: 'x'.repeat(GROUP_REPLY_PART_SIZE) }] })
      .mockResolvedValue(empty)
    registerGroupMethods(domains, async () => service, undefined, undefined, undefined, {
      methods, available: async () => methods, subscribe: () => () => {},
      resolve: async () => ({ 'groups.approvals.list': list })
    })
    const owner = context({ capabilities: new Set([CHAT_CAPABILITY, GROUP_LARGE_REPLIES]), lifetime: new AbortController().signal })
    const read = () => domains.dispatch(owner, 'groups.approvals.list', {})
    await expect(read()).rejects.toMatchObject({ code: 'limit' })
    await expect(read()).resolves.toEqual(empty)
  })

  it('resolves only the authenticated profile and checks current permission again at dispatch', async () => {
    const domains = new DomainHandlerRegistry()
    const groupId = 'a'.repeat(32)
    const save = vi.fn(async () => ({ groupId, version: 2, roles: [], canEdit: true }))
    const approvals = vi.fn(async () => ({ cards: [], agreements: [] }))
    const service = new GroupService('one', '', vi.fn(), () => undefined, () => true, () => true)
    vi.spyOn(service, 'capabilities').mockResolvedValue([])
    let allowed = true
    const unsubscribe = vi.fn()
    let tell!: (event: GroupPermissionEvent) => void
    const source = {
      subscribe(_profile: string, send: typeof tell) { tell = send; return unsubscribe },
      methods: ['groups.roles.save', 'groups.approvals.list'] as const,
      async available() { return this.methods },
      async resolve(profile: string, group?: string) {
        if (profile !== 'one' || !allowed) return {}
        if (group === undefined) return { 'groups.approvals.list': approvals }
        return group === groupId ? { 'groups.roles.save': save } : {}
      }
    }
    registerGroupMethods(domains, async () => service, undefined, undefined, undefined, source)
    registerGroupCapabilities(domains, async () => service, undefined, source)
    const controller = new AbortController()
    const events: unknown[] = []
    const owner = context({ lifetime: controller.signal, emitConnectionEvent: async (_, data) => { events.push(data) } })
    await expect(domains.dispatch(owner, 'groups.capabilities', {})).resolves.toEqual({
      capabilities: ['groups.roles.save', 'groups.approvals.list', 'groups.features']
    })
    const event = { groupId, reason: 'permissions', what: 'approvals' } as const
    // Where it is about, only as a place in a channel, and nothing else the source carries.
    tell({ ...event, conversationId: 'c'.repeat(32) })
    const place = { channelId: 'b'.repeat(32), conversationId: 'c'.repeat(32) }
    tell({ ...event, what: 'private', ...place, last: 'private words' } as never)
    tell({ ...event, what: 'private', channelId: 'private words', conversationId: place.conversationId })
    controller.abort()
    tell(event)
    expect(events).toEqual([event, { ...event, what: 'private', ...place }, { ...event, what: 'private' }])
    expect(unsubscribe).toHaveBeenCalledOnce()
    const input = { groupId, opId: 'new', name: 'Finance', expectedVersion: 1, memberIds: [] }
    const change = (ctx = context(), p: unknown = input) => domains.dispatch(ctx, 'groups.roles.save', p)
    await expect(change(context({ clientType: 'cli' }))).rejects.toMatchObject({ code: 'access_denied' })
    for (const extra of [{ expectedVersion: -1 }, { consent: true }, { memberIds: [''] }])
      await expect(change(context(), { ...input, ...extra })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(domains.dispatch(context(), 'groups.approvals.list', { groupId })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(domains.dispatch(context(), 'groups.approvals.list', {})).resolves.toEqual({ cards: [], agreements: [] })
    const features = () => domains.dispatch(context(), 'groups.features', { groupId })
    await expect(features()).resolves.toEqual({ methods: ['groups.roles.save'] })
    allowed = false
    await expect(change()).rejects.toMatchObject({ code: 'not_available' })
    expect(save).not.toHaveBeenCalled()
    await expect(features()).resolves.toEqual({ methods: [] })
    allowed = true
    await expect(change()).resolves.toMatchObject({ version: 2 })
    const stale = context()
    const pending = change(stale)
    Object.assign(stale.connection!.binding!, { epoch: 2 })
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(save).toHaveBeenCalledTimes(1)
  })
  it('registers only the named calls and checks authority before resolution', async () => {
    const domains = new DomainHandlerRegistry()
    const resolve = vi.fn(async () => new GroupService('other', '', vi.fn(), () => undefined))
    registerGroupMethods(domains, resolve)
    expect([...domains.methods()].sort()).toEqual([
      'groups.audience',
      'groups.bots.pending',
      'groups.bots.remove',
      'groups.channels.create',
      'groups.channels.info',
      'groups.channels.mute',
      'groups.channels.posting',
      'groups.channels.update',
      'groups.commands.status',
      'groups.confirm',
      'groups.connect',
      'groups.create',
      'groups.delete',
      'groups.devices',
      'groups.features',
      'groups.history',
      'groups.info',
      'groups.invite',
      'groups.join',
      'groups.join.cancel',
      'groups.join.preview',
      'groups.join.status',
      'groups.leave',
      'groups.list',
      'groups.messages.answer',
      'groups.messages.edit',
      'groups.messages.get',
      'groups.messages.read',
      'groups.messages.remove',
      'groups.open',
      'groups.pending.decide',
      'groups.pending.list',
      'groups.permissions',
      'groups.protect',
      'groups.react',
      'groups.reply.part',
      'groups.retention',
      'groups.send',
      'groups.server.review',
      'groups.server.trust',
      'groups.status',
      'groups.transfer.accept',
      'groups.transfer.offer',
      'groups.transfer.pending',
      'groups.transfer.status'
    ])
    expect(domains.capabilities()).toEqual([CHAT_CAPABILITY])
    for (const [ctx, code] of [
      [context({ binding: undefined }), 'profile_binding_required'],
      [context({ capabilities: new Set() }), 'capability_required'],
      [context({ clientType: 'bridge' }), 'access_denied'],
      [context({ clientType: 'unknown' }), 'access_denied'],
      [{ ...context(), routedAgent: true }, 'access_denied'],
      [context({ lifetime: AbortSignal.abort() }), 'unavailable']
    ] as const) {
      await expect(domains.dispatch(ctx, 'groups.list', {})).rejects.toMatchObject({ code })
    }
    for (const params of [
      { profileId: 'one' },
      { path: 'other' },
      { op: 'hello' },
      { endpoint: 'other' },
      { key: 'other' },
      { cursor: null }
    ]) {
      await expect(domains.dispatch(context(), 'groups.list', params)).rejects.toMatchObject({
        code: 'invalid_params'
      })
    }
    expect(resolve).not.toHaveBeenCalled()
    await expect(
      domains.dispatch(context({ clientType: 'cli' }), 'groups.list', {})
    ).rejects.toMatchObject({ code: 'profile_mismatch' })
    expect(resolve).toHaveBeenCalledWith('one')
  })
  it('does not surface internal profile startup diagnostics', async () => {
    const domains = new DomainHandlerRegistry()
    registerGroupMethods(domains, async () => {
      throw Error('internal detail')
    })
    await expect(domains.dispatch(context(), 'groups.list', {})).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Group profile unavailable'
    })
  })
  it('does not start a child after the binding changes during resolution', async () => {
    const domains = new DomainHandlerRegistry()
    const start = vi.fn(() => undefined)
    const controller = new AbortController()
    registerGroupMethods(domains, async () => new GroupService('one', '', vi.fn(), start))
    const pending = domains.dispatch(context({ lifetime: controller.signal }), 'groups.list', {})
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(start).not.toHaveBeenCalled()
  })
})

describe('Local Group bot setup', () => {
  const owner = '1'.repeat(32)
  const place = { groupId: 'a'.repeat(32), channelId: 'b'.repeat(32), memberId: owner }
  const choice = { name: 'River', instructions: 'Public role', instanceId: 'pi', model: 'chat', allowed: [owner] }
  const save = { ...place, ...choice, opId: 'c'.repeat(32), expectedRevision: '4', account: 'local' }
  const pause = { ...place, account: 'local', botId: 'e'.repeat(32) }

  it('only a live local GUI may read the choices or change who can use a model', async () => {
    const domains = new DomainHandlerRegistry()
    const choices = { account: 'local', models: [], bots: [] }
    const service = {
      list: async () => choices,
      save: vi.fn(async () => ({ botId: pause.botId })),
      pause: async () => ({}),
      choices: async () => ({ account: 'local', providers: [] })
    }
    const resolve = vi.fn(async () => service)
    registerResponders(domains, resolve)
    for (const source of [
      context({ clientType: 'cli' }), context({ clientType: 'bridge' }),
      context({ bridgeCaller: { node: 'other', user: 'one' } }),
      { ...context(), routedAgent: true }
    ]) {
      for (const [method, p] of Object.entries({ list: place, save, pause, choices: place, computers: place, find: { ...place, botId: pause.botId } }))
        await expect(domains.dispatch(source as HandlerContext, 'groups.responders.' + method, p)).rejects.toMatchObject({ code: 'access_denied' })
    }
    // Explicit IDs only. An old window cannot grant tools or send a private bot's identity.
    for (const bad of [
      { tools: ['files'] }, { mousseBotId: 'private' }, { allowed: ['everyone'] }, { allowed: [] },
      { allowed: [pause.botId] }, { allowed: [owner, owner] }, { everyone: false }, { everyone: undefined },
      { everyone: true, allowed: [owner, pause.botId] },
      { followUp: 'Notes' }, { followUp: [pause.botId] }, { followUp: undefined }, { botId: pause.botId, followUp: pause.botId }, { instructions: 'x'.repeat(2001) },
      { look: 'orange' }, { look: 'v1|orange|beret|mouse|oval' }, { look: undefined }
    ]) await expect(domains.dispatch(context(), 'groups.responders.save', { ...save, ...bad })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(resolve).not.toHaveBeenCalled()
    const closed = new AbortController()
    const pending = domains.dispatch(context({ lifetime: closed.signal }), 'groups.responders.save', save)
    closed.abort()
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(service.save).not.toHaveBeenCalled()
    await expect(domains.dispatch(context(), 'groups.responders.list', place)).resolves.toEqual(choices)
    await expect(domains.dispatch(context(), 'groups.responders.save', save)).resolves.toEqual({ botId: pause.botId })
    await domains.dispatch(context(), 'groups.responders.save', { ...save, everyone: true, followUp: pause.botId })
    expect(service.save).toHaveBeenLastCalledWith({ ...save, everyone: true, followUp: pause.botId })
    await expect(domains.dispatch(context(), 'groups.responders.pause', pause)).resolves.toEqual({})
    await expect(domains.dispatch(context(), 'groups.responders.choices', place)).resolves.toEqual({ account: 'local', providers: [] })
    await expect(domains.dispatch(context(), 'groups.responders.choices', { ...place, node: '' })).rejects.toMatchObject({ code: 'invalid_params' })
    // No other computer can run one yet.
    await expect(domains.dispatch(context(), 'groups.responders.computers', place)).resolves.toEqual({ computers: [] })
    await expect(domains.dispatch(context(), 'groups.responders.find', { ...place, botId: pause.botId })).resolves.toEqual({})
    await expect(domains.dispatch(context(), 'groups.responders.find', place)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('offers only isolated requests and stops when the provider changes after setup', async () => {
    let held = true
    const sent: OneShotRequest[] = []
    const models = responderModels({
      titleListing: () => ({ entries: [{ instanceId: 'pi', driver: 'pi', label: 'Assistant', models: [
        { id: 'chat', label: 'Chat', state: held ? 'held' : 'best_effort' },
        { id: 'tools', label: 'Tools', state: 'best_effort' }
      ] }] }),
      oneShot: async (request) => { sent.push(request); return { text: 'Hello there' } }
    })
    expect(models.list().map((m) => m.model)).toEqual(['chat'])
    // The picker offers what may be saved, and nothing else.
    expect(models.providers!()).toEqual([{ id: 'pi', instanceId: 'pi', label: 'Assistant', models: [{ id: 'chat', label: 'Chat' }] }])
    const { signal } = new AbortController()
    expect(await models.reply(choice, 'Hello', signal)).toBe('Hello there')
    held = false
    await expect(models.reply(choice, 'Again', signal)).rejects.toMatchObject({ code: 'unavailable' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ op: 'group_reply', prompt: 'Hello', selection: { instanceId: 'pi', model: 'chat' } })
    expect(sent[0].system).toContain(choice.instructions)
    expect(sent[0].sessionKey).toBeUndefined()
  })
})
