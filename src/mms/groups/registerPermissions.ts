import type { MethodRefs } from '../../shared/bridge/refDeclarations'
import { CHAT_CAPABILITY } from '../../shared/chats'
import { GROUP_REPLY_PART_SIZE } from '../../shared/groupLargeReplies'
import { GROUP_PERMISSION_METHODS, type GroupPermissionCalls, type GroupPermissionEvent, type GroupPermissionMethod } from '../../shared/groupPermissions'
import { DomainRpcError, type DomainConnectionContext, type DomainHandlerRegistry, type TrustedProfileBinding } from '../protocol/domainRegistry'
import type { GroupService } from './GroupService'
import type { LargeReplies } from './largeReplies'
import { validPermissionInput } from './validation'
import { calendarAction } from './runtime/calendarHost'

type Method = Exclude<GroupPermissionMethod, 'groups.features'>
type Input<M extends GroupPermissionMethod> = GroupPermissionCalls[M][0]
type Handler<M extends Method> = (input: Input<M>, signal?: AbortSignal) => Promise<GroupPermissionCalls[M][1]>
export type GroupPermissionHandlers = { [M in Method]?: Handler<M> }

/** Explicit evidence that a resolved binding ended, allowing bounded retries for idempotent reads. */
export interface ReadRenewal {
  ended(method: GroupPermissionMethod): boolean
  renew(method: GroupPermissionMethod, signal?: AbortSignal): Promise<ResolvedPermissions | undefined>
  /** Original failure when session acquisition itself failed because the watch was renewing. */
  error?: DomainRpcError
}
export type ResolvedPermissions = GroupPermissionHandlers & {
  privateEnabled?: boolean
  readRenewal?: ReadRenewal
  still?: () => boolean
}

const MAX_READ_RENEWALS = 4
const RENEWABLE_READS = new Set<GroupPermissionMethod>([
  'groups.rights.read', 'groups.private.list', 'groups.features', 'groups.personal.list', 'groups.roles.list'
])
const isEndedError = (error: unknown) =>
  error instanceof DomainRpcError && (error.code === 'cannot_check' || error.code === 'unavailable' || error.code === 'withdrawn')

/**
 * Only installed for operations with proven prerequisites. A fresh lookup for each request may narrow the
 * profile's capabilities. The handler must still verify authority at commit. Approvals belong to a profile alone.
 */
export interface GroupPermissionSource {
  methods: readonly Method[]
  available(profileId: string, signal?: AbortSignal): Promise<readonly Method[]>
  resolve(profileId: string, groupId: string | undefined, signal?: AbortSignal): Promise<ResolvedPermissions>
  /** Verified updates for this reader alone, including their own cards regardless of which Group is open. */
  subscribe(profileId: string, tell: (event: GroupPermissionEvent) => void): () => void
}

const isId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)

/** Profile events never go on a Group broadcast. Only send what to read again and where, even if the source carries more. */
export function permissionEvents(source: GroupPermissionSource) {
  const live = new WeakSet<AbortSignal>()
  return (connection: DomainConnectionContext, binding: TrustedProfileBinding, groups: GroupService) => {
    const signal = connection.lifetime
    if (!signal || signal.aborted || !connection.emitConnectionEvent || live.has(signal)) return
    const unsubscribe = source.subscribe(binding.profileId, ({ groupId, what, channelId, conversationId }) => {
      if (signal.aborted || connection.binding?.epoch !== binding.epoch || connection.binding.profileId !== binding.profileId) return
      if (what === 'phone' && (connection.clientType !== 'gui' || connection.bridgeCaller)) return
      const event: GroupPermissionEvent = {
        groupId, reason: 'permissions', what,
        ...(isId(channelId) ? { channelId } : {}),
        ...(isId(channelId) && isId(conversationId) ? { conversationId } : {})
      }
      void connection.emitConnectionEvent!('groups.watch', event, signal).catch(() => {
        if (!signal.aborted) groups.stale()
      })
    })
    if (signal.aborted) return unsubscribe()
    live.add(signal)
    signal.addEventListener('abort', unsubscribe, { once: true })
  }
}

const audience = { bots: ['readers[].botId', 'bots[].botId'], text: ['readers[].name', 'bots[].name'] }
const messages = { text: ['messages[].text', 'messages[].mark.earlierTo'], bots: ['messages[].botId'] }
const roles = { text: ['roles[].name'] }
const rights = { bots: ['botId'], text: [
  'about', 'skills[].name', 'abilities[].name', 'abilities[].about', 'abilities[].scope[].name',
  'abilities[].scope[].tool.name', 'abilities[].scope[].tool.account'
] }
const card = { bots: ['botId', 'audience.bots[].botId', 'audience.readers[].botId'], text: [
  'askerName', 'question', 'text', 'files[].name', 'audience.readers[].name', 'audience.bots[].name'
] }
const drafts = { text: ['drafts[].draft.text'], bots: ['drafts[].draft.botIds[]'] }
const refs: Record<GroupPermissionMethod, MethodRefs> = {
  'groups.features': 'none',
  'groups.audience': { result: audience },
  'groups.private.preview': { params: { bots: ['botIds[]'] }, result: audience },
  'groups.private.list': { result: {
    text: ['conversations[].last.text', 'conversations[].audience.readers[].name', 'conversations[].audience.bots[].name'],
    bots: ['conversations[].last.botId', 'conversations[].repliers[].botId', 'conversations[].audience.readers[].botId', 'conversations[].audience.bots[].botId']
  } },
  'groups.private.start': { params: { text: ['text'], bots: ['botIds[]'] }, result: {
    text: ['conversation.last.text', 'conversation.audience.readers[].name', 'conversation.audience.bots[].name'],
    bots: ['conversation.last.botId', 'conversation.repliers[].botId', 'conversation.audience.readers[].botId', 'conversation.audience.bots[].botId']
  } },
  'groups.private.open': { result: messages },
  'groups.private.history': { result: messages },
  'groups.private.send': { params: { text: ['text'] } },
  'groups.private.people': { params: { bots: ['botIds[]'] }, result: audience },
  'groups.private.drafts.list': { result: drafts },
  'groups.private.drafts.save': { params: { text: ['draft.text'], bots: ['draft.botIds[]'] }, result: drafts },
  'groups.requests.list': { result: {
    bots: ['requests[].botId', 'requests[].confirm.toBotId', 'requests[].confirm.receivers[].botId'],
    text: ['requests[].confirm.input[].label', 'requests[].confirm.input[].value', 'requests[].confirm.receivers[].name']
  } },
  'groups.requests.cancel': 'none',
  'groups.requests.confirm': 'none',
  'groups.requests.mine': 'none',
  'groups.roles.list': { result: roles },
  'groups.roles.save': { params: { text: ['name'] }, result: roles },
  'groups.roles.remove': { result: roles },
  'groups.rights.read': { params: { bots: ['botId'] }, result: rights },
  'groups.rights.save': { params: { bots: ['botId'], text: ['about'] }, result: rights },
  'groups.rights.agree': { params: { bots: ['botId'] }, result: rights },
  'groups.tools.list': { result: { text: ['providers[].name', 'providers[].account'] } },
  'groups.tools.signIn': { result: { text: ['name', 'account'] } },
  'groups.tools.cancel': 'none',
  'groups.tools.remove': 'none',
  'groups.personal.list': { result: { bots: ['bots[].mousseBotId', 'joinedElsewhere[]'], text: [
    'bots[].name', 'bots[].about', ...rights.text.map((field) => 'template.' + field)
  ] } },
  'groups.personal.add': { params: { text: ['about'], bots: ['mousseBotId'] }, result: { bots: ['botId'] } },
  'groups.phone.review.list': { result: {
    bots: ['requests[].input.mousseBotId', 'requests[].now.botId'],
    text: ['requests[].phone', 'requests[].botName', 'requests[].input.about', 'requests[].skills[].name', 'requests[].skills[].text']
  } },
  'groups.phone.review.confirm': { result: { bots: ['botId'] } },
  'groups.phone.review.end': { result: { bots: ['botId'] } },
  'groups.approvals.list': { result: {
    bots: ['agreements[].botId', ...card.bots.map((field) => 'cards[].' + field)],
    text: card.text.map((field) => 'cards[].' + field)
  } },
  'groups.approvals.decide': { result: card },
  'groups.approvals.revise': { params: { text: ['text'] }, result: card },
  'groups.approvals.end': { result: card },
  'groups.receipts.list': { params: { bots: ['botId'] }, result: { bots: ['receipts[].botIds[]'] } }
}

export async function availableMethods(source: GroupPermissionSource | undefined, profile: string, signal?: AbortSignal) {
  if (!source) return []
  const allowed = await source.available(profile, signal)
  return source.methods.filter((key) => GROUP_PERMISSION_METHODS.includes(key) && allowed.includes(key))
}

export function registerPermissions(
  domains: DomainHandlerRegistry,
  resolve: (profileId: string) => Promise<GroupService>,
  large: LargeReplies,
  source?: GroupPermissionSource
) {
  function register<M extends GroupPermissionMethod>(method: M) {
    domains.register<Input<M>>({
      method, scope: 'profile', capability: CHAT_CAPABILITY, requiredCapabilities: [CHAT_CAPABILITY],
      refs: refs[method],
      validate(params) {
        // Lift the text caps during static validation only for the three gated writers; handle() checks the live watch flag.
        const shapeUncapped =
          method === 'groups.approvals.revise' ? { approvals: true }
            : method === 'groups.rights.save' || method === 'groups.personal.add' ? { botText: true }
              : undefined
        if (!validPermissionInput(method, params, shapeUncapped) ||
            (method === 'groups.audience' && 'conversationId' in params && !source?.methods.includes('groups.audience')))
          throw new DomainRpcError('invalid_params', 'Invalid Group request')
        return structuredClone(params)
      },
      async handle(context, params, binding) {
        const c = context.connection
        if (!binding || c?.clientType !== 'gui' || c.bridgeCaller || context.routedAgent)
          throw new DomainRpcError('access_denied', 'A local window is required')
        const check = () => {
          if (c.lifetime?.aborted || c.binding?.profileId !== binding.profileId || c.binding.epoch !== binding.epoch)
            throw new DomainRpcError('unavailable', 'Window changed')
        }
        check()
        const profile = binding.profileId
        const groups = await resolve(profile).catch(() => {
          throw new DomainRpcError('unavailable', 'Group profile unavailable')
        })
        check()
        if (groups.profileId !== profile) throw new DomainRpcError('profile_mismatch', 'Group profile changed')
        if (method === 'groups.audience' && !('conversationId' in params)) {
          const result = await groups.audience(params as Input<'groups.audience'>, c.lifetime)
          check()
          return large.answer(c, result)
        }
        const groupId = 'groupId' in params ? params.groupId : undefined
        if (method === 'groups.rights.save' || method === 'groups.personal.add') {
          if (!groupId || !validPermissionInput(method, params, groups.uncappedFor(groupId)))
            throw new DomainRpcError('invalid_params', 'Invalid Group request')
        } else if (method === 'groups.approvals.revise') {
          if (!validPermissionInput(method, params, { approvals: groups.anyApprovalsUncapped() }))
            throw new DomainRpcError('invalid_params', 'Invalid Group request')
        }
        const available = await availableMethods(source, profile, c.lifetime)
        check()
        const handlers = source && (available.length || method === 'groups.features') ? await source.resolve(profile, groupId, c.lifetime) : {}
        check()
        if (method === 'groups.features') {
          let renewals = 0
          const renewNext = async (resolved: ResolvedPermissions): Promise<ResolvedPermissions> => {
            if (renewals >= MAX_READ_RENEWALS || !resolved.readRenewal)
              throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
            renewals += 1
            const next = await resolved.readRenewal.renew('groups.features', c.lifetime)
            check()
            if (!next) throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
            return next
          }
          const isEnded = (resolved: ResolvedPermissions) =>
            resolved.still ? !resolved.still() : !!resolved.readRenewal?.ended('groups.features')
          const buildFeatures = async (resolved: ResolvedPermissions): Promise<GroupPermissionCalls['groups.features'][1]> => {
            if (isEnded(resolved)) return buildFeatures(await renewNext(resolved))
            let needsRenew = false
            try {
              // Resolving the verified owner can create the first calendar binding.
              // Recheck its profile offer before returning it on this first request.
              const offered = resolved['groups.tools.list'] && !available.includes('groups.tools.list')
                ? await availableMethods(source, profile, c.lifetime) : available
              check()
              const methods = offered.filter((key) => key !== 'groups.audience' && typeof resolved[key] === 'function')
              const caps = await groups.capabilities(c.lifetime)
              check()
              if (isEnded(resolved)) needsRenew = true
              else {
                if (caps.includes('groups.audience')) {
                  const info = await groups.call('groups.info', params as Input<'groups.features'>, c.lifetime, true)
                  check()
                  if (info.groupId === groupId) methods.push('groups.audience')
                }
                if (isEnded(resolved)) needsRenew = true
                else {
                  const enabled = methods.includes('groups.private.list') || resolved.privateEnabled
                  return { methods, ...(typeof enabled === 'boolean' && { private: enabled }) }
                }
              }
            } catch (error) {
              check()
              if (renewals < MAX_READ_RENEWALS && isEndedError(error) && resolved.readRenewal?.ended('groups.features')) needsRenew = true
              else throw error
            }
            if (needsRenew) return buildFeatures(await renewNext(resolved))
            throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
          }
          return buildFeatures(handlers)
        }
        const key = method as Method
        if (!available.includes(key)) throw new DomainRpcError('not_available', 'Group request unavailable')
        let renewals = 0
        const retry = async (current: ReadRenewal): Promise<GroupPermissionCalls[Method][1]> => {
          if (renewals >= MAX_READ_RENEWALS)
            throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
          renewals += 1
          const renewed = await current.renew(method, c.lifetime)
          check()
          if (!renewed || !renewed[key]) throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
          return runOnce(renewed)
        }
        const runOnce = async (resolved: ResolvedPermissions): Promise<GroupPermissionCalls[Method][1]> => {
          const readRenewal = RENEWABLE_READS.has(method) ? resolved.readRenewal : undefined
          const canRetry = !!readRenewal && renewals < MAX_READ_RENEWALS
          const call = resolved[key] as Handler<Method> | undefined
          if (!call) {
            if (canRetry && readRenewal && readRenewal.ended(method)) return retry(readRenewal)
            const error = resolved.readRenewal?.error ?? handlers.readRenewal?.error
            if (error) throw error
            throw new DomainRpcError('not_available', 'Group request unavailable')
          }
          const invoke = () => call(params as Input<Method>, c.lifetime)
          let needsRenew = false
          try {
            const value = (method === 'groups.tools.signIn' || method === 'groups.tools.remove') &&
              groupId && 'toolId' in params
              ? await calendarAction(c, binding, method === 'groups.tools.signIn' ? 'connect' : 'disconnect',
                groupId, params.toolId, invoke)
              : await invoke()
            check()
            // Discard a stale reply resolved on a session that ended while running.
            if (canRetry && readRenewal && readRenewal.ended(method)) needsRenew = true
            else return value
          } catch (error) {
            check()
            if (canRetry && readRenewal && isEndedError(error) && readRenewal.ended(method)) needsRenew = true
            else throw error
          }
          if (needsRenew && readRenewal) return retry(readRenewal)
          throw new DomainRpcError('cannot_check', 'Group permissions could not be confirmed.')
        }
        const result = await runOnce(handlers)
        check()
        // A Group can revoke access while the window stays open. The connection's part cache
        // cannot recheck that permission, so these responses must fit a single envelope.
        if (JSON.stringify(result).length > GROUP_REPLY_PART_SIZE) {
          // A write may already have committed. Keep the original ID for recovery.
          if ('opId' in params || 'clientMessageId' in params)
            throw new DomainRpcError('cannot_check', 'Group change receipt too large')
          throw new DomainRpcError('limit', 'Group reply too large')
        }
        return result
      }
    })
  }
  for (const method of GROUP_PERMISSION_METHODS)
    if (method === 'groups.features' || method === 'groups.audience' || source?.methods.includes(method)) register(method)
}
