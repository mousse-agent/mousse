import type { BotRights, GroupPermissionCalls } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { GroupPersonalBots, personalBotStore, type BotAnswersLookup, type PersonalOwnerStream } from '../abilities/personal'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'
import { createPersonalRightsHandlers, type PersonalRightsPort } from './personalRights'
import { isUnsentAdd, readPlacement } from './nativePersonal'

export const personalMethods = ['groups.personal.list', 'groups.personal.add'] as const
type Rights = 'groups.rights.read' | 'groups.rights.save'
type Classification = {
  current: true
  profileId: string
  groupId: string
  memberId: string
  stay: string
  botId: string
} & ({ kind: 'group' } | { kind: 'personal'; ownerStay: string })

/** Bound by the trusted profile service to one live membership. Revoke lifetime on
 * changes to that binding. The stream and rights writer must check it again at commit.
 * Classification is authenticated independently of the local bot list and tool discovery. */
export interface PersonalManagementPort extends PersonalRightsPort {
  memberId: string
  stay: string
  methods: readonly string[]
  chat: Parameters<typeof personalBotStore>[0]
  stream: PersonalOwnerStream
  botAnswers?: BotAnswersLookup
  classify(botId: string, signal: AbortSignal): Promise<Classification | undefined>
}

/** A permission event can retire the reader while its own write returns.
 * Only the composition can prove continuity of the watch and native login. */
export interface PersonalRenewal {
  watch: object
  ownerKey: string
  still(): boolean
  renew(signal: AbortSignal): Promise<{
    watch: object
    ownerKey: string
    port: PersonalManagementPort
    still(): boolean
  } | undefined>
}

function check(ok: unknown, code = 'cannot_check'): asserts ok {
  if (!ok) throw new DomainRpcError(code, 'Bot permissions could not be confirmed.')
}

const id = (value: string) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

export function personalManagement(profileId: string, groupId: string, port: PersonalManagementPort,
  ordinary: GroupPermissionHandlers, renewal?: PersonalRenewal, uncapped?: () => boolean): GroupPermissionHandlers {
  const { memberId, stay, lifetime } = port
  const methods = new Set(port.methods)
  const handlers = { ...ordinary }
  for (const method of [...personalMethods, 'groups.rights.read', 'groups.rights.save'] as const) delete handlers[method]
  const bound = () => !lifetime.aborted && port.lifetime === lifetime && port.profileId === profileId &&
    port.groupId === groupId && port.memberId === memberId && port.stay === stay
  if (!profileId || !id(groupId) || !id(memberId) || typeof stay !== 'string' || !stay.trim() || !bound()) return handlers

  async function run<T>(caller: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>,
    deliver = bound) {
    const signal = caller ? AbortSignal.any([caller, lifetime]) : lifetime
    check(bound() && !signal.aborted)
    try {
      const result = await action(signal)
      check(!caller?.aborted && deliver())
      return result
    } catch (error) {
      const code = bound() && !signal.aborted && error instanceof DomainRpcError &&
        ['invalid_params', 'access_denied', 'not_available', 'stale_revision', 'id_conflict', 'uncertain', 'limit'].includes(error.code)
        ? error.code : 'cannot_check'
      throw new DomainRpcError(code, 'Bot permissions could not be confirmed.')
    }
  }

  async function classify(botId: string, signal: AbortSignal, reader = port, live = bound) {
    check(live() && !signal.aborted)
    const proof = await reader.classify(botId, signal)
    check(live() && !signal.aborted && proof?.current === true && proof.profileId === profileId &&
      proof.groupId === groupId && proof.memberId === memberId && proof.stay === stay && proof.botId === botId)
    if (proof.kind === 'personal') check(proof.ownerStay === stay, 'access_denied')
    else check(proof.kind === 'group' && !('ownerStay' in proof))
    return proof.kind
  }

  const original: PersonalRightsPort = {
    profileId, groupId, lifetime,
    async read(input, signal) {
      const snapshot = await port.read(input, signal)
      check(bound() && !signal.aborted && snapshot.memberId === memberId)
      return snapshot
    },
    async save(input, signal) {
      check(await classify(input.botId, signal) === 'personal' && port.methods.includes('groups.rights.save'))
      check(!signal.aborted && bound() && (!renewal || renewal.still()))
      return port.save(input, signal)
    }
  }
  const personal = createPersonalRightsHandlers(original, uncapped)

  // Keep the write on the original binding. Only a confirmed native receipt
  // unlocks a new reader, never a second write or a retry on an unverified bot.
  async function confirmSave(edit: GroupPermissionCalls['groups.rights.save'][0], signal: AbortSignal,
    caller: AbortSignal | undefined, scope: PersonalRenewal) {
    const { watch, ownerKey } = scope
    const request = caller ?? new AbortController().signal
    const originalLive = () => bound() && scope.still() && !signal.aborted &&
      scope.watch === watch && scope.ownerKey === ownerKey
    check(watch && ownerKey && originalLive() && port.methods.includes('groups.rights.read'))
    let committed = false
    let deliver = originalLive
    const save = createPersonalRightsHandlers({
      profileId, groupId, lifetime: request,
      async save(input) {
        check(originalLive())
        const receipt = await original.save(input, signal)
        committed = true
        return receipt
      },
      async read(input) {
        if (!committed) return original.read(input, signal)
        // A single commit may produce a rights event and a revision event.
        // Retry only a reader that expired while fetching its projection.
        for (let left = 4; left && !request.aborted; left--) {
          // Losing the lifetime alone (e.g. calendar logout) is not a permission event.
          const reader = scope.still() ? { watch, ownerKey, port, still: originalLive } : await scope.renew(request)
          check(reader && reader.watch === watch && reader.ownerKey === ownerKey)
          const next = reader.port
          const period = next.lifetime
          const abort = AbortSignal.any([request, period])
          const live = () => !abort.aborted && reader.still() && reader.watch === watch &&
            reader.ownerKey === ownerKey && reader.port === next && next.lifetime === period && next.profileId === profileId &&
            next.groupId === groupId && next.memberId === memberId && next.stay === stay &&
            [...methods].every(method => next.methods.includes(method))
          if (!reader.still()) continue
          check(live())
          try {
            check(await classify(input.botId, abort, next, live) === 'personal')
            const snapshot = await next.read(input, abort)
            check(live() && snapshot.memberId === memberId && snapshot.rolesVersion === edit.rolesVersion)
            check(await classify(input.botId, abort, next, live) === 'personal')
            deliver = live
            return snapshot
          } catch (error) {
            if (reader.still() || request.aborted) throw error
          }
        }
        throw new DomainRpcError('cannot_check', 'Bot permissions could not be confirmed.')
      }
    }, uncapped)['groups.rights.save']!
    const result = await save(edit, request)
    check(deliver())
    return { result, deliver }
  }

  function route<M extends Rights>(method: M) {
    return (input: GroupPermissionCalls[M][0], caller?: AbortSignal) => {
      let deliver = bound
      return run(caller, async signal => {
        check(validPermissionInput(method, input, method === 'groups.rights.save' ? { botText: uncapped?.() === true } : undefined) && input.groupId === groupId, 'invalid_params')
        const copy = structuredClone(input)
        const { botId } = copy
        const kind = await classify(botId, signal)
        // Only a personal save enters route after the initial classification in save().
        if (method === 'groups.rights.save') check(kind === 'personal')
        const selected = kind === 'personal' ? personal : ordinary
        if (kind === 'personal') check(methods.has(method) && port.methods.includes(method), 'not_available')
        if (kind === 'personal' && renewal && method === 'groups.rights.save') {
          check(validPermissionInput('groups.rights.save', copy, { botText: uncapped?.() === true }))
          const confirmed = await confirmSave(copy, signal, caller, renewal)
          deliver = confirmed.deliver
          return confirmed.result
        }
        const handle = selected[method] as ((p: GroupPermissionCalls[M][0], s: AbortSignal) => Promise<BotRights>) | undefined
        check(handle, 'not_available')
        const result = await handle(copy, signal)
        check(result.groupId === groupId && result.botId === botId && result.personal === (kind === 'personal'))
        check(await classify(botId, signal) === kind && (kind === 'group' || port.methods.includes(method)))
        return result
      }, () => deliver())
    }
  }
  // A Group bot's save ends the session it is sent under: its own change is told before its answer is here. The Group's
  // handler finishes the same operation under a new session and checks there who may see the result, so it is not held to
  // this one. What a bot is never changes, and an answer about a personal bot is refused by that handler.
  const saveRights = route('groups.rights.save')
  async function save(input: GroupPermissionCalls['groups.rights.save'][0], caller?: AbortSignal) {
    const copy = structuredClone(input)
    const kind = await run(caller, signal => {
      check(validPermissionInput('groups.rights.save', copy, { botText: uncapped?.() === true }) && copy.groupId === groupId, 'invalid_params')
      return classify(copy.botId, signal)
    })
    if (kind === 'personal') return saveRights(copy, caller)
    const handle = ordinary['groups.rights.save']
    check(handle, 'not_available')
    const result = await handle(copy, caller)
    check(!caller?.aborted && result.groupId === groupId && result.botId === copy.botId && result.personal === false)
    return result
  }
  if (ordinary['groups.rights.read'] || methods.has('groups.rights.read')) handlers['groups.rights.read'] = route('groups.rights.read')
  if (ordinary['groups.rights.save'] || methods.has('groups.rights.save')) handlers['groups.rights.save'] = save

  function bots(method: typeof personalMethods[number], signal: AbortSignal) {
    check(port.methods.includes(method))
    function verify(snapshot: Awaited<ReturnType<PersonalOwnerStream['list']>>) {
      check(bound() && !signal.aborted && port.methods.includes(method) && snapshot.current === true && snapshot.groupId === groupId &&
        snapshot.owner === stay && snapshot.members.some(m => m.stay === stay && m.memberId === memberId))
      return snapshot
    }
    return new GroupPersonalBots(personalBotStore(port.chat, {
      async list(group) { return verify(await port.stream.list(group)) },
      admit(key, build) {
        return port.stream.admit(key, snapshot => build(verify(snapshot)))
      }
    }, port.botAnswers))
  }
  if (methods.has('groups.personal.list')) handlers['groups.personal.list'] = (input, caller) => run(caller, signal => {
    check(validPermissionInput('groups.personal.list', input) && input.groupId === groupId, 'invalid_params')
    return bots('groups.personal.list', signal).list({ groupId })
  })
  const unconfirmed = (stage: string, error: unknown): never => {
    const code = error instanceof DomainRpcError ? error.code : 'cannot_check'
    if (code === 'cannot_check') console.warn('[groups] personal add unconfirmed', { stage, code })
    throw error
  }
  const readerFor = (reader: NonNullable<Awaited<ReturnType<PersonalRenewal['renew']>>>, request: AbortSignal) => {
    const next = reader.port
    const period = next.lifetime
    const abort = AbortSignal.any([request, period])
    const live = () => !abort.aborted && reader.still() && reader.port === next && next.lifetime === period &&
      next.profileId === profileId && next.groupId === groupId && next.memberId === memberId && next.stay === stay &&
      [...methods].every(method => next.methods.includes(method))
    return { next, period, abort, live }
  }
  // A proven pre-write `withdrawn` from the pipe queue means the add never left
  // this process. Wait for the renewed session on the same watch, login, rights
  // and methods, then run the same opId at most once (lookup runs first).
  async function renewReader(scope: PersonalRenewal, request: AbortSignal, attempts = 4) {
    const { watch, ownerKey } = scope
    for (let left = attempts; left && !request.aborted; left--) {
      let reader
      try {
        reader = await scope.renew(request)
      } catch (error) {
        if (error instanceof DomainRpcError && (error.code === 'unavailable' || error.code === 'withdrawn') && !request.aborted) continue
        throw error
      }
      check(reader && reader.watch === watch && reader.ownerKey === ownerKey)
      if (!request.aborted && (!reader.still() || reader.port.lifetime.aborted)) continue
      const boundReader = readerFor(reader, request)
      check(boundReader.live())
      return { reader, ...boundReader, left }
    }
    throw new DomainRpcError('cannot_check', 'Bot permissions could not be confirmed.')
  }
  // The new bot is itself a change of the Group, told before its answer is here: that ends the session it was added under.
  // Whether it is in is then read back once under the next session of the same watch and login, by the same operation and
  // choices. It is never sent again: an operation the client does not know as done stays unconfirmed.
  async function confirmAdd(input: GroupPermissionCalls['groups.personal.add'][0], caller: AbortSignal | undefined, scope: PersonalRenewal) {
    const request = caller ?? new AbortController().signal
    for (let left = 4; left && !request.aborted;) {
      let acquired
      try {
        acquired = await renewReader(scope, request, left)
      } catch (error) {
        return unconfirmed('confirm_renew', error)
      }
      left = acquired.left
      const { reader, next, period, abort, live } = acquired
      try {
        const result = await new GroupPersonalBots(personalBotStore(next.chat, {
          list: group => next.stream.list(group),
          admit: key => next.stream.admit(key, () => { throw new DomainRpcError('cannot_check', 'This bot was not added.') })
        })).add(input)
        check(live() && id(result.botId) && await classify(result.botId, abort, next, live) === 'personal')
        check(live())
        return { botId: result.botId, ...readPlacement(result) }
      } catch (error) {
        // PrivateSessions shares one reader lifetime per Group, so a concurrent
        // reader invalidation can abort period while next.still() stays true.
        // Safe to retry: renew re-checks watch/rights/methods/owner, live(), and classify() before returning added.
        const ended = !reader.still() || period.aborted
        if (request.aborted || !ended ||
            (error instanceof DomainRpcError && error.code !== 'cannot_check' && error.code !== 'unavailable' && error.code !== 'withdrawn'))
          return unconfirmed(ended ? 'confirm_ended' : 'confirm_lookup', error)
        left--
      }
    }
    return unconfirmed('confirm_exhausted', new DomainRpcError('cannot_check', 'Bot permissions could not be confirmed.'))
  }
  async function retryUnsentAdd(input: GroupPermissionCalls['groups.personal.add'][0], caller: AbortSignal | undefined, scope: PersonalRenewal) {
    const request = caller ?? new AbortController().signal
    let acquired
    try {
      acquired = await renewReader(scope, request)
    } catch (error) {
      return unconfirmed('retry_renew', error)
    }
    const { reader, next, period, abort, live } = acquired
    try {
      check(next.methods.includes('groups.personal.add'))
      const result = await new GroupPersonalBots(personalBotStore(next.chat, {
        list: group => next.stream.list(group),
        admit: (key, build) => next.stream.admit(key, snapshot => {
          check(live() && snapshot.current === true && snapshot.groupId === groupId &&
            snapshot.owner === stay && snapshot.members.some(m => m.stay === stay && m.memberId === memberId))
          return build(snapshot)
        })
      }, next.botAnswers)).add(input)
      check(live() && id(result.botId) && await classify(result.botId, abort, next, live) === 'personal' &&
        next.methods.includes('groups.personal.add'))
      check(live())
      return { botId: result.botId, ...readPlacement(result) }
    } catch (error) {
      const code = live() && error instanceof DomainRpcError &&
        ['invalid_params', 'access_denied', 'not_available', 'stale_revision', 'id_conflict', 'uncertain', 'limit'].includes(error.code)
        ? error.code : 'cannot_check'
      const normalized = new DomainRpcError(code, 'Bot permissions could not be confirmed.')
      // If the retried write ended the renewed session, only confirm via read-only lookup.
      if (!isUnsentAdd(error) && code === 'cannot_check' && !request.aborted && (!reader.still() || period.aborted))
        return confirmAdd(input, caller, scope)
      return unconfirmed('retry_add', normalized)
    }
  }
  const add = (input: GroupPermissionCalls['groups.personal.add'][0], caller: AbortSignal | undefined, onUnsent: () => void) =>
    run(caller, async signal => {
      check(validPermissionInput('groups.personal.add', input, { botText: uncapped?.() === true }) && input.groupId === groupId, 'invalid_params')
      const result = await bots('groups.personal.add', signal).add(input).catch(error => {
        if (isUnsentAdd(error)) onUnsent()
        throw error
      })
      const { botId } = result
      // The add has already returned a receipt. A failed disclosure check cannot
      // settle it as refused. Keep the operation ID for an exact journal retry.
      check(id(botId) && await classify(botId, signal).catch(() => undefined) === 'personal' &&
        port.methods.includes('groups.personal.add'))
      return { botId, ...readPlacement(result) }
    })
  if (methods.has('groups.personal.add')) handlers['groups.personal.add'] = async (input, caller) => {
    const asked = structuredClone(input)
    const { watch, ownerKey } = renewal ?? {}
    let unsent = false
    try {
      return await add(asked, caller, () => { unsent = true })
    } catch (error) {
      if (unsent) {
        if (!renewal || !watch || !ownerKey || caller?.aborted ||
            !(error instanceof DomainRpcError) || error.code !== 'cannot_check')
          return unconfirmed('initial_withdrawn', error)
        check(renewal.watch === watch && renewal.ownerKey === ownerKey && validPermissionInput('groups.personal.add', asked, { botText: uncapped?.() === true }))
        return retryUnsentAdd(asked, caller, renewal)
      }
      // Only the end of the session itself leaves this open. Whatever was refused while it lasted is refused.
      if (!renewal || !watch || !ownerKey || renewal.still() || caller?.aborted ||
          !(error instanceof DomainRpcError) || error.code !== 'cannot_check') {
        if (error instanceof DomainRpcError && error.code === 'cannot_check')
          return unconfirmed(renewal?.still() ? 'initial_live' : 'initial_ended', error)
        throw error
      }
      check(renewal.watch === watch && renewal.ownerKey === ownerKey && validPermissionInput('groups.personal.add', asked, { botText: uncapped?.() === true }))
      return confirmAdd(asked, caller, renewal)
    }
  }
  return handlers
}
