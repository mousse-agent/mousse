import { randomBytes } from 'node:crypto'
import type { MethodRefs } from '../../shared/bridge/refDeclarations'
import { CHAT_CAPABILITY } from '../../shared/chats'
import { GROUP_REPLY_PART } from '../../shared/groupLargeReplies'
import { GROUP_BOT_METHODS, GROUP_BOT_RUNNER_METHODS, GROUP_TOOL_APP, GROUP_TOOL_FOLDERS, GROUP_TOOL_MEMORY, GROUP_TOOL_WEB, isGroupMemoryChoice, isMemoryChoiceOf, type GroupBotBindingRecord, type GroupBotMemoryTarget, type GroupBotPresence, type GroupBotTool, type GroupBotToolsChange, type GroupCachedInput, type GroupCalls, type GroupCapabilities, type GroupMethod, type GroupWatchInput, type HostedGroupMethod } from '../../shared/groups'
import { DomainHandlerRegistry, DomainRpcError } from '../protocol/domainRegistry'
import { connectionIsLocal } from '../protocol/threadVisibility'
import type { GroupSendGuard, GroupService } from './GroupService'
import { LargeReplies } from './largeReplies'
import type { HostedGroups } from './hosted/HostedGroups'
import { hostedCall } from './hosted/methods'
import { hostedMethods, validCachedInput, validHostedInput, methods, validInput, validWatchInput } from './validation'

const refs: Record<GroupMethod, MethodRefs> = {
  'groups.list': 'none',
  'groups.info': { result: { bots: ['bots[].botId'] } },
  'groups.channels.info': { result: { bots: ['botIds[]'] } },
  'groups.open': { result: { text: ['messages[].text'] } },
  'groups.send': { params: { text: ['text'] } },
  'groups.invite': 'none',
  'groups.pending.list': 'none',
  'groups.pending.decide': 'none',
  'groups.commands.status': 'none',
  'groups.channels.create': { params: { bots: ['botIds[]'] } },
  'groups.channels.update': { params: { bots: ['botIds[]'] } },
  'groups.history': { result: { text: ['messages[].text'] } },
  'groups.permissions': 'none',
  'groups.retention': 'none',
  'groups.channels.posting': 'none',
  'groups.channels.mute': 'none',
  'groups.leave': 'none',
  'groups.delete': 'none',
  'groups.join.preview': 'none',
  'groups.join': 'none',
  'groups.join.status': 'none',
  'groups.join.cancel': 'none',
  'groups.bots.prepare': { params: { text: ['name'] }, result: { text: ['name'] } },
  'groups.bots.register': { params: { text: ['name'] } },
  'groups.bots.approve': 'none',
  'groups.bots.remove': 'none',
  'groups.bots.look': 'none',
  'groups.bots.list': { result: { text: ['bots[].name'] } },
  'groups.bots.pending': { result: { text: ['bots[].name'] } },
  'groups.bots.mentions': { result: { text: ['mentions[].text'] } },
  'groups.bots.reply': { params: { text: ['text'] } },
  'groups.bots.reply.status': 'none',
  // Private server (D4). The setup link and code go only to the client, and only `groups.protect` carries them.
  'groups.protect': 'none',
  'groups.connect': 'none',
  'groups.confirm': 'none',
  'groups.create': 'none',
  'groups.status': 'none',
  'groups.devices': 'none',
  'groups.transfer.offer': 'none',
  'groups.transfer.pending': 'none',
  'groups.transfer.accept': 'none',
  'groups.transfer.status': 'none'
}

/** The answers that grow with a Group. */
const LISTS: ReadonlySet<GroupMethod> = new Set(['groups.info', 'groups.channels.info', 'groups.bots.pending'])

// These are local chat commands. Only the profile process negotiates Groups
// operations. Registering this subset does not advertise a full Groups UI.
export function registerGroupMethods(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<GroupService>,
  resolveHosted?: (profileId: string) => Promise<Pick<HostedGroups, 'state'> & Partial<Pick<HostedGroups, 'requestSync'>>>,
  /** The profile deleted or left that Group: the server said so. */
  onLeft?: (profileId: string, groupId: string) => Promise<void> | void,
  large = new LargeReplies()
) {
  // A profile with no chat profile yet has no client to list from. While the helper serves Plus Spaces it lists no
  // Groups (nothing failed), so the window still offers creating a hosted Group, which provisions the chat profile.
  const noGroupsYet = async (profileId: string, groups: GroupService, params: unknown) => {
    if ((params as { cursor?: unknown })?.cursor !== undefined || groups.clientInstalled()) return false
    try {
      const hosted = await resolveHosted?.(profileId)
      return (await hosted?.state())?.available === true
    } catch {
      return false
    }
  }
  for (const method of methods)
    domains.register<GroupCalls[GroupMethod][0]>({
      method,
      refs: refs[method],
      ...(method === 'groups.channels.create' || method === 'groups.channels.update' ? { largeParams: true } : {}),
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      validate(params) {
        if (!validInput(method, params))
          throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const connection = context.connection
        if (
          !binding ||
          !connectionIsLocal(connection) ||
          connection?.bridgeCaller ||
          context.routedAgent
        )
          throw new DomainRpcError('access_denied', 'A local connection is required')
        const lifetime = connection?.lifetime
        if (lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
        let groups: GroupService
        try {
          groups = await resolve(binding.profileId)
        } catch {
          throw new DomainRpcError('unavailable', 'Group profile unavailable')
        }
        if (groups.profileId !== binding.profileId)
          throw new DomainRpcError('profile_mismatch', 'Group profile changed')
        // Hosted Groups are listed and used through the chat Group client like any other Group.
        if (
          method === 'groups.list' &&
          (params as { cursor?: unknown })?.cursor === undefined &&
          connection?.clientType === 'gui' &&
          resolveHosted
        ) {
          void resolveHosted(binding.profileId)
            .then((hosted) => hosted.requestSync?.())
            .catch(() => undefined)
        }
        // It can wait behind other requests, and the window be hidden meanwhile.
        const guard: [] | [GroupSendGuard] = method === 'groups.open' && connection ? [{ still: () => groups.seen(connection.id) }] : []
        const result =
          method === 'groups.list' && (await noGroupsYet(binding.profileId, groups, params))
            ? { groups: [] }
            : await groups.call(method, params, lifetime, connection?.clientType === 'gui', ...guard)
        if (method === 'groups.delete' || method === 'groups.leave') {
          try {
            await onLeft?.(binding.profileId, (params as { groupId: string }).groupId)
          } catch (error) {
            // The Group is gone all the same.
            console.warn('the bots of a Group that was left could not be unbound', error instanceof Error ? error.message : String(error))
          }
        }
        if (lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
        return LISTS.has(method) ? large.answer(connection, result) : result
      }
    })
  domains.register<{ id: string; n: number }>({
    method: GROUP_REPLY_PART,
    refs: 'none',
    scope: 'profile',
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY],
    validate(params) {
      const p = params as Record<string, unknown>
      if (!p || typeof p !== 'object' || Object.keys(p).sort().join() !== 'id,n' || typeof p.id !== 'string' || !Number.isSafeInteger(p.n) || (p.n as number) < 0)
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return { id: p.id, n: p.n as number }
    },
    async handle(context, params) {
      if (!connectionIsLocal(context.connection) || context.connection?.bridgeCaller || context.routedAgent)
        throw new DomainRpcError('access_denied', 'A local connection is required')
      return large.part(context.connection, params)
    }
  })
}

/**
 * What this profile's chat Group client advertised in its hello (issue #3287). The window offers only these.
 * Local windows only, like the methods themselves. An install without the client answers an empty list.
 */
export function registerGroupCapabilities(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<GroupService>,
  /** Plus-hosted Groups: a signed-in profile with no chat profile gets a hosted-only one, so it can join. */
  resolveHosted?: (profileId: string) => Promise<Pick<HostedGroups, 'provision'>>
) {
  domains.register<Record<string, never>>({
    method: 'groups.capabilities',
    refs: 'none',
    scope: 'profile',
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY],
    validate(params) {
      if (!params || typeof params !== 'object' || Array.isArray(params) || Reflect.ownKeys(params).length)
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return {}
    },
    async handle(context, _params, binding) {
      const connection = context.connection
      if (!binding || !connectionIsLocal(connection) || connection?.bridgeCaller || context.routedAgent)
        throw new DomainRpcError('access_denied', 'A local connection is required')
      let groups: GroupService
      try {
        groups = await resolve(binding.profileId)
      } catch {
        throw new DomainRpcError('unavailable', 'Group profile unavailable')
      }
      if (!groups.clientInstalled() && groups.clientShipped() && resolveHosted)
        await (await resolveHosted(binding.profileId)).provision().catch(() => undefined)
      if (!groups.clientInstalled()) return { capabilities: [] } satisfies GroupCapabilities
      // Bot runner ops are for MMS's bot bridge: windows aren't offered them (the window bridge blocks them too).
      const offered = (await groups.capabilities(connection?.lifetime)).filter(
        (method) => !(GROUP_BOT_RUNNER_METHODS as readonly string[]).includes(method)
      )
      return { capabilities: offered } satisfies GroupCapabilities
    }
  })
}

/**
 * Live updates for the Group a window shows (issue #3287): `groups.watch` subscribes this window, and the client's
 * changes arrive as `groups.watch` events on this window's own connection only. `groups.unwatch` drops the window
 * (the client's watch stays until the client ends it), as does closing the window. `groups.away` says that the window
 * was hidden or shows again: a read of it that still waits is not sent while nobody can see it. `groups.cached` answers with the
 * messages kept from earlier reads, to the same local windows only.
 */
export function registerGroupWatch(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<GroupService>
) {
  const tracked = new Set<string>()
  const local = async (context: Parameters<Parameters<typeof domains.register>[0]['handle']>[0], profileId?: string) => {
    const connection = context.connection
    if (
      !profileId ||
      !connection ||
      !connectionIsLocal(connection) ||
      connection.clientType !== 'gui' ||
      connection.bridgeCaller ||
      context.routedAgent ||
      !connection.emitConnectionEvent
    )
      throw new DomainRpcError('access_denied', 'A local window is required')
    if (connection.lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
    let groups: GroupService
    try {
      groups = await resolve(profileId)
    } catch {
      throw new DomainRpcError('unavailable', 'Group profile unavailable')
    }
    if (groups.profileId !== profileId) throw new DomainRpcError('profile_mismatch', 'Group profile changed')
    // It closed meanwhile: nothing would forget it later.
    if (connection.lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
    return { connection, groups }
  }
  /** Forgets the window once it closes. */
  const track = (groups: GroupService, connection: string, lifetime?: AbortSignal) => {
    const key = `${groups.profileId}\n${connection}`
    if (tracked.has(key)) return
    tracked.add(key)
    lifetime?.addEventListener(
      'abort',
      () => {
        tracked.delete(key)
        groups.forget(connection)
      },
      { once: true }
    )
  }
  const groupOnly = (params: unknown) =>
    !!params &&
    typeof params === 'object' &&
    !Array.isArray(params) &&
    Object.keys(params).length === 1 &&
    typeof (params as { groupId?: unknown }).groupId === 'string' &&
    /^[a-f0-9]{32}$/.test((params as { groupId: string }).groupId)
  domains.register<GroupWatchInput>({
    method: 'groups.watch',
    refs: 'none',
    scope: 'profile',
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY],
    validate(params) {
      if (!validWatchInput(params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return structuredClone(params)
    },
    async handle(context, params, binding) {
      const { connection, groups } = await local(context, binding?.profileId)
      const lifetime = connection.lifetime
      track(groups, connection.id, lifetime)
      if (lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
      const reply = await groups.watch(
        params,
        connection.id,
        (event) => {
          if (lifetime?.aborted) return groups.forget(connection.id)
          // A lost change (too many frames pending) must not hide one: above all an `ended` for lost access.
          // The window then reads its Groups again and finds what changed.
          void connection.emitConnectionEvent!('groups.watch', event, lifetime).catch(() => {
            if (!lifetime?.aborted) groups.stale()
          })
        },
        lifetime
      )
      if (lifetime?.aborted) {
        groups.forget(connection.id)
        throw new DomainRpcError('unavailable', 'Connection closed')
      }
      return reply
    }
  })
  domains.register<GroupCachedInput>({
    method: 'groups.cached',
    refs: { result: { text: ['page.messages[].text'] } },
    scope: 'profile',
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY],
    validate(params) {
      if (!validCachedInput(params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return structuredClone(params)
    },
    async handle(context, params, binding) {
      const { groups } = await local(context, binding?.profileId)
      return groups.cached(params)
    }
  })
  domains.register<{ away: boolean }>({
    method: 'groups.away',
    refs: 'none',
    scope: 'profile',
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY],
    validate(params) {
      const away = (params as { away?: unknown } | null)?.away
      if (typeof away !== 'boolean' || Reflect.ownKeys(params as object).length !== 1)
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return { away }
    },
    async handle(context, params, binding) {
      const { connection, groups } = await local(context, binding?.profileId)
      track(groups, connection.id, connection.lifetime)
      groups.setAway(connection.id, params.away)
      return {}
    }
  })
  domains.register<{ groupId: string }>({
    method: 'groups.unwatch',
    refs: 'none',
    scope: 'profile',
    capability: CHAT_CAPABILITY,
    requiredCapabilities: [CHAT_CAPABILITY],
    validate(params) {
      if (!groupOnly(params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return structuredClone(params as { groupId: string })
    },
    async handle(context, params, binding) {
      const { connection, groups } = await local(context, binding?.profileId)
      groups.unwatch(params.groupId, connection.id)
      return {}
    }
  })
}

const hex32 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
const toolIds = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 256 && new Set(v).size === v.length &&
  v.every((id) => id === GROUP_TOOL_WEB || id === GROUP_TOOL_FOLDERS || (typeof id === 'string' && /^memory:((local|[0-9a-f]{32})(:[0-9a-f]{32})?)?$/.test(id)) || (typeof id === 'string' && id.startsWith(GROUP_TOOL_APP) && id.length <= 512))
function bindingInput(params: unknown): GroupBotBindingRecord {
  const p = params as Record<string, unknown>
  if (
    !p ||
    typeof p !== 'object' ||
    Object.keys(p).sort().join() !== 'allowed,botId,groupId,mousseBotId' ||
    !hex32(p.groupId) ||
    !hex32(p.botId) ||
    typeof p.mousseBotId !== 'string' ||
    !/^[A-Za-z0-9_:.-]{1,256}$/.test(p.mousseBotId) ||
    !Array.isArray(p.allowed) ||
    !p.allowed.every(hex32) ||
    new Set(p.allowed).size !== p.allowed.length
  )
    throw new DomainRpcError('invalid_params', 'Invalid Group request')
  return { groupId: p.groupId, botId: p.botId, mousseBotId: p.mousseBotId, allowed: [...(p.allowed as string[])] }
}

/**
 * The bot bindings (issue #3287, D5): which of this profile's Group bots one of this computer's own Mousse bots answers,
 * and who may mention it. Local windows only. A binding names only a Group bot this profile runs (the chat Group
 * client holds its key) and a bot of this computer: owners add only their own bots.
 */
export function registerGroupBotBindings(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<{
    bindings: import('./bots/bindings').BotBindings
    groups: Pick<GroupService, 'call'>
    localBot: (mousseBotId: string) => boolean
    /** Which bound bots can be reached now (`GroupBotRunner.presence`). */
    presence?: () => GroupBotPresence[]
    /** What that bot could be let use in a Group (`BotEngine.groupToolOptions`). */
    tools?: (mousseBotId: string) => Promise<GroupBotTool[]>
    /** Its notes of a Group, for the account signed in now (`GroupNotes`); undefined while that is not known. */
    memory?: () => { account: string; keeps: boolean; count: (mousseBotId: string, groupId: string) => number; clear: (mousseBotId: string, groupId: string) => void } | undefined
    /** Called before a new binding is saved (`GroupBotBridge.note`); it is not saved when this fails. */
    note?: (binding: GroupBotBindingRecord) => Promise<void>
  }>,
  large = new LargeReplies()
) {
  const local = async (context: Parameters<Parameters<typeof domains.register>[0]['handle']>[0], profileId?: string) => {
    const connection = context.connection
    if (!profileId || !connectionIsLocal(connection) || connection?.clientType !== 'gui' || connection.bridgeCaller || context.routedAgent)
      throw new DomainRpcError('access_denied', 'A local window is required')
    try {
      return await resolve(profileId)
    } catch {
      throw new DomainRpcError('unavailable', 'Group profile unavailable')
    }
  }
  const common = { refs: 'none' as const, scope: 'profile' as const, capability: CHAT_CAPABILITY, requiredCapabilities: [CHAT_CAPABILITY] }
  domains.register<Record<string, never>>({
    ...common,
    method: 'groups.bots.bindings.list',
    validate(params) {
      if (!params || typeof params !== 'object' || Reflect.ownKeys(params).length)
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return {}
    },
    async handle(context, _params, binding) {
      const { bindings, memory, presence } = await local(context, binding?.profileId)
      const account = memory?.()?.account
      const reached = presence?.()
      return large.answer(context.connection, { bindings: bindings.list(), ...(account === undefined ? {} : { memory: GROUP_TOOL_MEMORY + account }), ...(reached ? { presence: reached } : {}) })
    }
  })
  domains.register<GroupBotBindingRecord>({
    ...common,
    method: 'groups.bots.bindings.set',
    largeParams: true,
    validate: bindingInput,
    async handle(context, params, bound) {
      const { bindings, groups, localBot, note } = await local(context, bound?.profileId)
      if (!localBot(params.mousseBotId)) throw new DomainRpcError('access_denied', 'Only a bot of this computer')
      const runs = await groups.call('groups.bots.list', { groupId: params.groupId })
      if (!runs.bots.some((b) => b.botId === params.botId))
        throw new DomainRpcError('access_denied', 'Only a Group bot this profile runs')
      // Only a new one: a change of who may mention the bot, above all taking someone off, never waits for the Group.
      const before = bindings.list().find((b) => b.groupId === params.groupId && b.botId === params.botId)
      if (!before)
        await note?.(params).catch(() => {
          throw new DomainRpcError('unavailable', 'Group request could not be completed')
        })
      // What the bot may use there stays as it is (`bindings.tools.set`); another bot starts with nothing.
      const kept = before?.mousseBotId === params.mousseBotId ? before.tools : undefined
      const binding = { ...params, ...(kept?.length ? { tools: kept } : {}) }
      bindings.set(binding)
      return large.answer(context.connection, { binding })
    }
  })
  domains.register<{ mousseBotId: string }>({
    ...common,
    method: 'groups.bots.bindings.tools',
    validate(params) {
      const p = params as Record<string, unknown>
      if (!p || typeof p !== 'object' || Object.keys(p).join() !== 'mousseBotId' || typeof p.mousseBotId !== 'string')
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return { mousseBotId: p.mousseBotId }
    },
    async handle(context, params, binding) {
      const { localBot, tools } = await local(context, binding?.profileId)
      if (!localBot(params.mousseBotId)) throw new DomainRpcError('access_denied', 'Only a bot of this computer')
      return { tools: (await tools?.(params.mousseBotId)) ?? [] }
    }
  })
  domains.register<GroupBotToolsChange>({
    ...common,
    method: 'groups.bots.bindings.tools.set',
    validate(params) {
      const p = params as Record<string, unknown>
      if (
        !p || typeof p !== 'object' || Object.keys(p).sort().join() !== 'botId,groupId,mousseBotId,off,on' ||
        !hex32(p.groupId) || !hex32(p.botId) || typeof p.mousseBotId !== 'string' || !toolIds(p.on) || !toolIds(p.off)
      )
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return structuredClone(p) as GroupBotToolsChange
    },
    async handle(context, { groupId, botId, mousseBotId, on, off }, bound) {
      const { bindings, localBot, memory } = await local(context, bound?.profileId)
      if (!localBot(mousseBotId)) throw new DomainRpcError('access_denied', 'Only a bot of this computer')
      const account = memory?.()?.account
      if (on.some((id) => isGroupMemoryChoice(id) && id !== GROUP_TOOL_MEMORY + account)) throw new DomainRpcError('stale_revision', 'You are signed in as someone else now')
      // Read and written in one step, so a change of people made meanwhile is never undone.
      const now = bindings.list().find((b) => b.groupId === groupId && b.botId === botId)
      if (now?.mousseBotId !== mousseBotId) throw new DomainRpcError('stale_revision', 'This bot changed')
      const { tools: before = [], ...rest } = now
      // Memory switched on gets a mark of its own (`isMemoryChoiceOf`); on already, it stays as it is.
      const added = on.flatMap((id) => !isGroupMemoryChoice(id) ? [id] : before.some((saved) => isMemoryChoiceOf(saved, id)) ? [] : [`${id}:${randomBytes(16).toString('hex')}`])
      const tools = [...new Set([...before, ...added])].filter((id) => !off.includes(id) && !(off.includes(GROUP_TOOL_MEMORY) && isGroupMemoryChoice(id) && !on.some((choice) => isMemoryChoiceOf(id, choice))))
      const binding = { ...rest, ...(tools.length ? { tools } : {}) }
      bindings.set(binding)
      return large.answer(context.connection, { binding })
    }
  })
  const memoryTarget = (params: unknown): GroupBotMemoryTarget => {
    const p = params as Record<string, unknown>
    if (!p || typeof p !== 'object' || Object.keys(p).sort().join() !== 'botId,groupId,mousseBotId' || !hex32(p.groupId) || !hex32(p.botId) || typeof p.mousseBotId !== 'string')
      throw new DomainRpcError('invalid_params', 'Invalid Group request')
    return { groupId: p.groupId, botId: p.botId, mousseBotId: p.mousseBotId }
  }
  const memoryOf = async (context: Parameters<typeof local>[0], profileId: string | undefined, { groupId, botId, mousseBotId }: GroupBotMemoryTarget) => {
    const { bindings, localBot, memory } = await local(context, profileId)
    if (!localBot(mousseBotId)) throw new DomainRpcError('access_denied', 'Only a bot of this computer')
    if (!bindings.list().some((b) => b.groupId === groupId && b.botId === botId && b.mousseBotId === mousseBotId)) throw new DomainRpcError('stale_revision', 'This bot changed')
    return memory?.()
  }
  domains.register<GroupBotMemoryTarget>({
    ...common,
    method: 'groups.bots.bindings.memory',
    validate: memoryTarget,
    async handle(context, target, bound) {
      const memory = await memoryOf(context, bound?.profileId, target)
      if (!memory) return { notes: 0 }
      let notes: number | null = null
      try {
        notes = memory.count(target.mousseBotId, target.groupId)
      } catch {
        // Notes that can't be read never keep their owner from switching memory off, or from deleting them.
      }
      return { id: GROUP_TOOL_MEMORY + memory.account, notes, ...(memory.keeps ? {} : { unprotected: true as const }) }
    }
  })
  domains.register<GroupBotMemoryTarget & { id: string }>({
    ...common,
    method: 'groups.bots.bindings.memory.clear',
    validate(params) {
      const { id, ...target } = (params ?? {}) as Record<string, unknown>
      if (typeof id !== 'string') throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return { ...memoryTarget(target), id }
    },
    async handle(context, target, bound) {
      const memory = await memoryOf(context, bound?.profileId, target)
      if (!memory) throw new DomainRpcError('unavailable', 'Group request could not be completed')
      // The notes its owner saw, never those of who signed in since.
      if (target.id !== GROUP_TOOL_MEMORY + memory.account) throw new DomainRpcError('stale_revision', 'You are signed in as someone else now')
      memory.clear(target.mousseBotId, target.groupId)
      return {}
    }
  })
  domains.register<GroupCalls['groups.bots.remove'][0]>({
    ...common,
    method: 'groups.bots.own.remove',
    validate(params) {
      if (!validInput('groups.bots.remove', params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return structuredClone(params)
    },
    async handle(context, params, binding) {
      const { bindings, groups } = await local(context, binding?.profileId)
      // Only a bot this profile runs: the server would let a moderator remove anyone's.
      const runs = await groups.call('groups.bots.list', { groupId: params.groupId })
      if (!runs.bots.some((b) => b.botId === params.botId))
        throw new DomainRpcError('access_denied', 'Only a bot of your own')
      const removed = await groups.call('groups.bots.remove', params)
      bindings.remove(params.groupId, params.botId)
      return removed
    }
  })
  domains.register<{ groupId: string; botId: string }>({
    ...common,
    method: 'groups.bots.bindings.remove',
    validate(params) {
      const p = params as Record<string, unknown>
      if (!p || typeof p !== 'object' || Object.keys(p).sort().join() !== 'botId,groupId' || !hex32(p.groupId) || !hex32(p.botId))
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return { groupId: p.groupId, botId: p.botId }
    },
    async handle(context, params, binding) {
      const { bindings } = await local(context, binding?.profileId)
      bindings.remove(params.groupId, params.botId)
      return {}
    }
  })
}

const hostedRefs: Record<HostedGroupMethod, MethodRefs> = {
  'groups.hosted.state': 'none',
  'groups.hosted.prepare': 'none',
  'groups.hosted.create': { params: { text: ['name', 'displayName'] } },
  'groups.hosted.status': 'none',
  'groups.hosted.cancel': 'none',
  'groups.hosted.sync': 'none'
}

/** The hosted creation adapter's profile methods (issue #3287). Only a local window may call them. */
export function registerHostedGroupMethods(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<HostedGroups>
) {
  for (const method of hostedMethods)
    domains.register<unknown>({
      method,
      refs: hostedRefs[method],
      scope: 'profile',
      validate(params) {
        if (!validHostedInput(method, params))
          throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const connection = context.connection
        if (!binding || !connectionIsLocal(connection) || connection?.bridgeCaller || context.routedAgent)
          throw new DomainRpcError('access_denied', 'A local connection is required')
        let hosted: HostedGroups
        try {
          hosted = await resolve(binding.profileId)
        } catch {
          throw new DomainRpcError('unavailable', 'Group profile unavailable')
        }
        return hostedCall(hosted, method, params)
      }
    })
}
