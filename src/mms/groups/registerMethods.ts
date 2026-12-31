import type { MethodRefs } from '../../shared/bridge/refDeclarations'
import { availableMethods, permissionEvents, registerPermissions, type GroupPermissionSource } from './registerPermissions'
import { CHAT_CAPABILITY } from '../../shared/chats'
import { GROUP_REPLY_PART } from '../../shared/groupLargeReplies'
import { GROUP_CHANGE_METHODS, type GroupChangeCalls, type GroupChangeMethod } from '../../shared/groupChanges'
import { GROUP_FILE_METHODS, type GroupFileCalls, type GroupFileMethod } from '../../shared/groupFiles'
import { GROUP_MESSAGE_METHODS } from '../../shared/groupMessages'
import { GROUP_PICTURE_METHODS, type GroupPictureCalls, type GroupPictureMethod } from '../../shared/groupPictures'
import { GROUP_UNSENT_METHODS, type GroupCachedInput, type GroupCalls, type GroupCapabilities, type GroupMethod, type GroupBotNotesCalls, type GroupUnsentCalls, type GroupUnsentMethod, type GroupWatchEvent, type GroupWatchInput, type HostedGroupMethod } from '../../shared/groups'
import { DomainHandlerRegistry, DomainRpcError } from '../protocol/domainRegistry'
import { connectionIsLocal } from '../protocol/threadVisibility'
import type { GroupSendGuard, GroupService } from './GroupService'
import { LargeReplies } from './largeReplies'
import type { HostedGroups } from './hosted/HostedGroups'
import type { MessageChanges } from './messageChanges'
import type { GroupPictures } from './pictures/groupPictures'
import { hostedCall } from './hosted/methods'
import { hostedMethods, validCachedInput, validChangeInput, validFileInput, validHostedInput, validPictureInput, methods, validInput, validUnsentInput, validWatchInput } from './validation'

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
  'groups.messages.get': { result: { text: ['messages[].text'] } },
  'groups.messages.read': 'none',
  'groups.messages.edit': { params: { text: ['text'] }, result: { text: ['message.text'] } },
  'groups.messages.remove': { result: { text: ['message.text'] } },
  'groups.messages.answer': { result: { text: ['message.text'] } },
  'groups.react': { result: { text: ['message.text'] } },
  'groups.bots.remove': 'none',
  'groups.bots.pending': { result: { text: ['bots[].name'] } },
  // Private server (D4). The setup link and code go only to the client, and only `groups.protect` carries them.
  'groups.protect': 'none',
  'groups.server.review': 'none',
  'groups.server.trust': 'none',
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

const unsentRefs: Record<GroupUnsentMethod, MethodRefs> = {
  'groups.unsent.save': { params: { text: ['input.text', 'groupName', 'channelName'] } },
  'groups.unsent.list': { result: { text: ['messages[].input.text', 'messages[].groupName', 'messages[].channelName'] } },
  'groups.unsent.send': 'none',
  'groups.unsent.mark': 'none',
  'groups.unsent.remove': 'none'
}

const changeRefs: Record<GroupChangeMethod, MethodRefs> = {
  'groups.changes.make': { params: { text: ['input.text'] } },
  'groups.changes.list': { result: { text: ['changes[].input.text', 'changes[].message.text'] } },
  'groups.changes.drop': 'none'
}

const fileRefs: Record<GroupFileMethod, MethodRefs> = {
  'groups.files.offered': 'none',
  'groups.files.stage': { params: { text: ['name'] } },
  'groups.files.write': 'none',
  'groups.files.unstage': 'none',
  'groups.files.upload': 'none',
  'groups.files.read': 'none'
}

/** The answers that grow with a Group. */
const LISTS: ReadonlySet<GroupMethod> = new Set(['groups.info', 'groups.channels.info', 'groups.bots.pending', ...GROUP_MESSAGE_METHODS])

// These are local chat commands. Only the profile process negotiates Groups
// operations. Registering this subset does not advertise a full Groups UI.
export function registerGroupMethods(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<GroupService>,
  resolveHosted?: (profileId: string) => Promise<Pick<HostedGroups, 'state'> & Partial<Pick<HostedGroups, 'requestSync'>>>,
  /** The profile deleted or left that Group: the server said so. */
  onLeft?: (profileId: string, groupId: string) => Promise<void> | void,
  large = new LargeReplies(),
  permissions?: GroupPermissionSource
) {
  // A profile with no chat profile yet has no client to list from. While the helper serves Plus Spaces it lists no
  // Groups (nothing failed), so the window still offers creating a hosted Group, which provisions the chat profile.
  // A window of a fresh install has none yet either: it goes on to ask what the client offers, which prepares the profile,
  // so that a private server can be used without Mousse's networking. The list itself prepares and starts nothing.
  const noGroupsYet = async (profileId: string, groups: GroupService, params: unknown, window: boolean) => {
    if ((params as { cursor?: unknown })?.cursor !== undefined || groups.clientInstalled()) return false
    if (window && groups.clientShipped()) return true
    try {
      const hosted = await resolveHosted?.(profileId)
      return (await hosted?.state())?.available === true
    } catch {
      return false
    }
  }
  registerPermissions(domains, resolve, large, permissions)
  for (const method of methods)
    domains.register<GroupCalls[GroupMethod][0]>({
      method,
      refs: refs[method],
      ...(method === 'groups.channels.create' || method === 'groups.channels.update' ? { largeParams: true } : {}),
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      validate(params) {
        // Files are uploaded from a message that is kept (`groups.unsent.send`): a window names no upload.
        if (!validInput(method, params) || (method === 'groups.send' && 'files' in (params as object)))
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
        const trust = method === 'groups.server.review' || method === 'groups.server.trust'
        const currentWindow = () => connection?.clientType === 'gui' && !lifetime?.aborted &&
          connection.binding?.profileId === binding.profileId && connection.binding.epoch === binding.epoch
        if (trust && !currentWindow()) throw new DomainRpcError('access_denied', 'A local window is required')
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
        const guard: [] | [GroupSendGuard] = trust ? [{ still: currentWindow }]
          : (method === 'groups.open' || method === 'groups.messages.read') && connection ? [{ still: () => groups.seen(connection.id) }] : []
        // A bot can only be taken out of a channel. One that is in it stays, so an edit of its people names it.
        const { channelId, botIds } = params as { channelId?: string; botIds?: string[] }
        if (method === 'groups.channels.update' && botIds?.length) {
          const now = await groups.call('groups.channels.info', { groupId: (params as { groupId: string }).groupId, channelId: channelId! }, lifetime)
          if (!botIds.every((id) => now.botIds.includes(id))) throw new DomainRpcError('access_denied', 'No bot can be added to a channel')
        }
        const result =
          method === 'groups.list' && (await noGroupsYet(binding.profileId, groups, params, connection?.clientType === 'gui'))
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
        if (lifetime?.aborted || (trust && !currentWindow())) throw new DomainRpcError('unavailable', 'Connection closed')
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
  resolveHosted?: (profileId: string) => Promise<Pick<HostedGroups, 'provision'>>,
  permissions?: GroupPermissionSource
) {
  const subscribe = permissions && permissionEvents(permissions)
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
      if (groups.profileId !== binding.profileId) throw new DomainRpcError('profile_mismatch', 'Group profile changed')
      if (!groups.clientInstalled() && groups.clientShipped() && resolveHosted)
        await (await resolveHosted(binding.profileId)).provision().catch(() => undefined)
      if (connection?.clientType === 'gui' && !connection.lifetime?.aborted &&
          connection.binding?.profileId === binding.profileId && connection.binding.epoch === binding.epoch &&
          !groups.clientInstalled() && groups.clientShipped()) groups.prepareLocalProfile()
      if (!groups.clientInstalled()) return { capabilities: [] } satisfies GroupCapabilities
      const capabilities = [...await groups.capabilities(connection?.lifetime)]
      if (connection?.clientType === 'gui' && permissions) {
        const offered = await availableMethods(permissions, binding.profileId, connection.lifetime)
        if (offered.length) subscribe?.(connection, binding, groups)
        for (const method of offered) {
          if (method !== 'groups.audience' && !capabilities.includes(method)) capabilities.push(method)
        }
        if (offered.length && !capabilities.includes('groups.features')) capabilities.push('groups.features')
      }
      if (connection?.lifetime?.aborted || connection?.binding?.profileId !== binding.profileId || connection.binding.epoch !== binding.epoch)
        throw new DomainRpcError('unavailable', 'Connection closed')
      return { capabilities } satisfies GroupCapabilities
    }
  })
}

/**
 * Live updates for the Group a window shows (issue #3287): `groups.watch` subscribes this window, and the client's
 * changes arrive as `groups.watch` events on this window's own connection only. `groups.unwatch` drops the window
 * (the client's watch stays until the client ends it), as does closing the window. `groups.away` says that the window
 * was hidden or shows again: a read of it that still waits is not sent while nobody can see it. `groups.cached` answers with the
 * messages kept from earlier reads, to the same local windows only. `groups.unsent.*` keeps the messages a window wrote
 * until they are confirmed, and sends them; they are that window's until it closes.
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
  /** Forgets the window once it closes. Fails when it has. */
  const track = (groups: GroupService, connection: string, lifetime?: AbortSignal) => {
    // It closed since `local` looked: this signal says so no more, so nothing would forget the window later.
    if (lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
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
      const tell = (event: GroupWatchEvent) => {
        if (lifetime?.aborted) return groups.forget(connection.id)
        // A lost change (too many frames pending) must not hide one: above all an `ended` for lost access.
        // The window then reads its Groups again and finds what changed.
        void connection.emitConnectionEvent!('groups.watch', event, lifetime).catch(() => {
          if (!lifetime?.aborted) groups.stale()
        })
      }
      const reply = await groups.watch(params, connection.id, tell, lifetime)
      // Where each channel starts goes in one stream with its changes, so none of them passes it on the way.
      tell({ groupId: reply.groupId, reason: 'coverage', channels: reply.channels })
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
  const unsent: { [M in GroupUnsentMethod]: (groups: GroupService, input: GroupUnsentCalls[M][0], window: string, lifetime?: AbortSignal) => GroupUnsentCalls[M][1] | Promise<GroupUnsentCalls[M][1]> } = {
    'groups.unsent.save': ({ unsent, files }, input, window) => {
      const { files: named, groupId, channelId } = input.input
      if (named) {
        if (!files) throw new DomainRpcError('unavailable', 'Group request could not be completed')
        files.check(named, { owner: input.owner, groupId, channelId })
      }
      return unsent!.save(input, window)
    },
    'groups.unsent.list': ({ unsent }, { owner }, window) => unsent!.list(owner, window),
    'groups.unsent.send': (groups, { clientMessageId }, window, lifetime) => groups.sendUnsent(clientMessageId, window, lifetime),
    'groups.unsent.mark': ({ unsent }, { clientMessageId, state, maybe }, window) => unsent!.mark(clientMessageId, state, maybe, window),
    'groups.unsent.remove': ({ unsent }, { clientMessageId }, window) => {
      unsent!.remove(clientMessageId, window)
      return {}
    }
  }
  const register = <M extends GroupUnsentMethod>(method: M) =>
    domains.register<GroupUnsentCalls[M][0]>({
      method,
      refs: unsentRefs[method],
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      validate(params) {
        if (!validUnsentInput(method, params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const { connection, groups } = await local(context, binding?.profileId)
        if (!groups.unsent) throw new DomainRpcError('unavailable', 'Group request could not be completed')
        // Its messages go to another window once it closes.
        track(groups, connection.id, connection.lifetime)
        return unsent[method](groups, params, connection.id, connection.lifetime)
      }
    })
  for (const method of GROUP_UNSENT_METHODS) register(method)
  const changes: { [M in GroupChangeMethod]: (groups: MessageChanges, input: GroupChangeCalls[M][0]) => GroupChangeCalls[M][1] } = {
    'groups.changes.make': (kept, input) => (kept.make(input), {}),
    'groups.changes.list': (kept, { owner }) => ({ changes: kept.list(owner) }),
    'groups.changes.drop': (kept, input) => (kept.drop(input), {})
  }
  const registerChange = <M extends GroupChangeMethod>(method: M) =>
    domains.register<GroupChangeCalls[M][0]>({
      method,
      refs: changeRefs[method],
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      validate(params) {
        if (!validChangeInput(method, params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const { groups } = await local(context, binding?.profileId)
        if (!groups.changes) throw new DomainRpcError('unavailable', 'Group request could not be completed')
        return changes[method](groups.changes, params)
      }
    })
  for (const method of GROUP_CHANGE_METHODS) registerChange(method)
  type FileHandler<M extends GroupFileMethod> = (groups: GroupService, input: GroupFileCalls[M][0], window: string, lifetime?: AbortSignal) => GroupFileCalls[M][1] | Promise<GroupFileCalls[M][1]>
  const files: { [M in GroupFileMethod]: FileHandler<M> } = {
    'groups.files.offered': async (groups, { groupId }, _window, lifetime) => ({ offered: await groups.offersFiles(groupId, lifetime) }),
    'groups.files.stage': ({ files }, input, window) => files!.stage(input, window),
    'groups.files.write': ({ files }, input, window) => files!.write(input, window),
    'groups.files.unstage': ({ files }, { fileId }, window) => {
      files!.unstage(fileId, window)
      return {}
    },
    'groups.files.upload': (groups, { clientMessageId }, window, lifetime) => groups.uploadUnsent(clientMessageId, window, lifetime),
    'groups.files.read': (groups, input, _window, lifetime) => groups.readFile(input, { still: () => !lifetime?.aborted })
  }
  const registerFile = <M extends GroupFileMethod>(method: M) =>
    domains.register<GroupFileCalls[M][0]>({
      method,
      refs: fileRefs[method],
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      validate(params) {
        if (!validFileInput(method, params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const { connection, groups } = await local(context, binding?.profileId)
        if (!groups.files) throw new DomainRpcError('unavailable', 'Group request could not be completed')
        // What is in its message boxes goes when it closes.
        track(groups, connection.id, connection.lifetime)
        const reply = await files[method](groups, params, connection.id, connection.lifetime)
        if (connection.lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
        return reply
      }
    })
  for (const method of GROUP_FILE_METHODS) registerFile(method)
  const pictures: { [M in GroupPictureMethod]: (groups: GroupPictures, input: GroupPictureCalls[M][0]) => Promise<GroupPictureCalls[M][1]> } = {
    'groups.pictures.read': (kept, input) => kept.read(input),
    'groups.pictures.main': (kept) => kept.main(),
    'groups.pictures.choose': (kept, input) => kept.choose(input)
  }
  const registerPicture = <M extends GroupPictureMethod>(method: M) =>
    domains.register<GroupPictureCalls[M][0]>({
      method,
      refs: 'none',
      scope: 'profile',
      capability: CHAT_CAPABILITY,
      requiredCapabilities: [CHAT_CAPABILITY],
      validate(params) {
        if (!validPictureInput(method, params)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const { connection, groups } = await local(context, binding?.profileId)
        if (!groups.pictures) throw new DomainRpcError('unavailable', 'Group request could not be completed')
        const reply = await pictures[method](groups.pictures, params)
        if (connection.lifetime?.aborted) throw new DomainRpcError('unavailable', 'Connection closed')
        return reply
      }
    })
  for (const method of GROUP_PICTURE_METHODS) registerPicture(method)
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

/**
 * What this computer's bots noted of a Group while they answered there (issue #4247), for their owner to delete. Local
 * windows only; it needs neither the Group client nor its server.
 */
export function registerGroupBotNotes(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<{
    localBot: (mousseBotId: string) => boolean
    /** The notes of the account signed in now (`GroupNotes`); undefined while that is not known. */
    notes: () => { account: string; bots: (groupId: string) => string[]; count: (mousseBotId: string, groupId: string) => number; clear: (mousseBotId: string, groupId: string) => void } | undefined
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
  domains.register<GroupBotNotesCalls['groups.bots.notes'][0]>({
    ...common,
    method: 'groups.bots.notes',
    validate(params) {
      const p = params as Record<string, unknown>
      if (!p || typeof p !== 'object' || Object.keys(p).join() !== 'groupId' || !hex32(p.groupId)) throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return { groupId: p.groupId }
    },
    async handle(context, { groupId }, binding) {
      const { localBot, notes } = await local(context, binding?.profileId)
      const kept = notes()
      if (!kept) return { bots: [] }
      const count = (mousseBotId: string) => {
        try {
          return kept.count(mousseBotId, groupId)
        } catch {
          // Notes that can't be read never keep their owner from deleting them.
          return null
        }
      }
      const bots = kept.bots(groupId).filter(localBot).map((mousseBotId) => ({ mousseBotId, notes: count(mousseBotId) }))
      return large.answer(context.connection, { account: kept.account, bots: bots.filter((bot) => bot.notes !== 0) })
    }
  })
  domains.register<GroupBotNotesCalls['groups.bots.notes.clear'][0]>({
    ...common,
    method: 'groups.bots.notes.clear',
    validate(params) {
      const p = params as Record<string, unknown>
      if (!p || typeof p !== 'object' || Object.keys(p).sort().join() !== 'account,groupId,mousseBotId' || !hex32(p.groupId) || typeof p.mousseBotId !== 'string' || typeof p.account !== 'string')
        throw new DomainRpcError('invalid_params', 'Invalid Group request')
      return { groupId: p.groupId, mousseBotId: p.mousseBotId, account: p.account }
    },
    async handle(context, { groupId, mousseBotId, account }, binding) {
      const { localBot, notes } = await local(context, binding?.profileId)
      if (!localBot(mousseBotId)) throw new DomainRpcError('access_denied', 'Only a bot of this computer')
      const kept = notes()
      if (!kept) throw new DomainRpcError('unavailable', 'Group request could not be completed')
      // The notes its owner saw, never those of who signed in since.
      if (account !== kept.account) throw new DomainRpcError('stale_revision', 'You are signed in as someone else now')
      kept.clear(mousseBotId, groupId)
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
