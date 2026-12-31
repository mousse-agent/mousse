import { isDeepStrictEqual } from 'node:util'
import type { GroupPermissionCalls, GroupRequest } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { exactCall, fields } from '../abilities/inputs'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'

type List = GroupPermissionCalls['groups.requests.list'][0]
type Mutation = 'groups.requests.cancel' | 'groups.requests.confirm' | 'groups.requests.mine'
type Operation = { [K in Mutation]: { method: K; input: GroupPermissionCalls[K][0] } }[Mutation]
type Actor = { memberId: string; stay: string }
type Prompt = NonNullable<GroupRequest['confirm']>

function field(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

function exactInputs(p: Prompt, pass: boolean) {
  const input = Array.from(p.input, ({ label, value }) => {
    if (!field(label) || !field(value)) fail()
    return { label, value }
  })
  if (!input.length) fail()
  // Calendar recipients are repeated Invite fields. Reconstruct the same canonical
  // projection used at authorization, including every recipient in signed order.
  if (p.ability === 'create_event' || p.ability === 'free_busy') {
    if (!pass && p.ability === 'free_busy') fail()
    const resource = input[0].value
    const time = { start: Date.parse(input[1]?.value), end: Date.parse(input[2]?.value) }
    const call = exactCall(p.ability === 'create_event'
      ? { ability: p.ability, resource, input: { ...time, title: input[3]?.value, invitees: input.slice(4).map(i => i.value) } }
      : { ability: p.ability, resource, input: time })
    if (!isDeepStrictEqual(input, fields(call))) fail()
  } else if (p.ability === 'deploy') {
    if (!input.some(i => i.label === 'target')) fail()
  } else if (!pass || !['calendar_details', 'files', 'project_status'].includes(p.ability)) fail()
  return input
}

/** Keep every signed input and destination. No reconstruction from a cached roster. */
function exactPrompt(p: Prompt, pass: boolean): Prompt {
  if (!field(p.ability) || typeof p.digest !== 'string' || !/^[a-f0-9]{64}$/.test(p.digest) ||
      !Array.isArray(p.input) || !Array.isArray(p.receivers) ||
      (p.as !== 'asker' && p.as !== 'resource_owner') ||
      (pass ? !field(p.toBotId) || p.as !== 'asker' || !p.receivers.length
        : p.toBotId !== undefined)) fail()
  const seen = new Set<string>()
  return {
    digest: p.digest, ability: p.ability, as: p.as, expires: p.expires,
    ...(pass ? { toBotId: p.toBotId } : {}),
    input: exactInputs(p, pass),
    receivers: Array.from(p.receivers, ({ memberId, name, why, botId }) => {
      if (!field(memberId) || seen.has(memberId) || !field(name) ||
          !['you', 'started', 'chosen', 'member', 'bot_owner', 'runs_computer', 'group_owner'].includes(why) ||
          (botId !== undefined && (!field(botId) || (pass && botId !== p.toBotId)))) fail()
      seen.add(memberId)
      return { memberId, name, why, ...(botId === undefined ? {} : { botId }) }
    })
  }
}

type Status =
  | { state: 'waiting' | 'working' | 'done' | 'cancelled' }
  | { notice: 'answered_privately'; opens?: string }
  | { notice: 'confirm_passing_on' | 'confirm_action'; approver: string; prompt: Prompt }
  | { notice: 'steered_without_right'; actionDigest: string; allowed: readonly string[] }
  | { notice: 'may_have_run'; resourceOwner: string; opens?: string }
  | { notice: 'waiting_for_owner'; owner: string }
  | { notice: 'refused' | 'no_answer' | 'too_many'; owner?: string }
  | { notice: 'other_reader_not_allowed' | 'cannot_check' | 'bot_away' }

/** A verified projection for one reader. People are identified by membership stay except on the UI fields.
 * Include status.owner only for a visible bot owner (member ID), never a downstream
 * resource owner. Include status.opens only for a private conversation in this Group
 * whose current readers include this actor. Revoke the snapshot on loss of either proof.
 * A private draft has only waiting_for_owner until the owner decides or it expires. No draft outcome here. */
export type RequestRecord = Pick<
  GroupRequest,
  'groupId' | 'channelId' | 'conversationId' | 'requestId' | 'version' | 'messageId' | 'botId'
> & {
  asker: Actor
  answerReaders: readonly string[]
  status: Status
}

type Identity = { actor: Actor; operation: Operation }
type Snapshot = {
  groupId: string
  actor: Actor
  revision: string
  lifetime: AbortSignal
  records: readonly RequestRecord[]
  /** This actor's committed intent under the supplied operation ID, even after the request leaves the list. */
  receipt?: Identity
}

export type RequestWrite = Identity & {
  revision: string
  requestVersion: number
  decision:
    | { kind: 'cancel' }
    | { kind: 'confirm'; digest: string; yes: boolean; expires: number; as: Prompt['as'] }
    | { kind: 'mine'; actionDigest: string; newRequestId: string }
}

/**
 * Profile-local verified source only. No server or renderer may supply a snapshot. Confirm current
 * membership, rights, device and reader proofs before reading. Filter before sync. Invalidate lifetime
 * on access loss. A prompt digest binds the exact signed step, inputs, receivers, actor, versions and expiry.
 * A steered request ID names one immutable action forever. Do not offer mine otherwise.
 */
export interface RequestSource {
  /** Pinned at trusted profile resolution. A late answer from a different login is unusable. */
  readonly actor: Actor
  current(query: List | Operation['input'], signal?: AbortSignal): Promise<Snapshot | undefined>
  now(): number
  /** Atomically recheck actor, authority, revision, request version, exact step and expiry. Consume once
   * with the receipt. Mine starts a new signed slip as actor without any inherited steering or approval.
   * Return the committed write, or nothing on conflict. Never retry an uncertain external action. */
  commit(write: RequestWrite, signal: AbortSignal): Promise<RequestWrite | undefined>
}

function fail(code = 'cannot_check'): never {
  throw new DomainRpcError(code, 'Group request unavailable')
}

function project(row: RequestRecord, actor: Actor, now: number, declining = false): GroupRequest | undefined {
  if (!Array.isArray(row.answerReaders) || !row.answerReaders.includes(actor.stay)) return
  if (!Number.isSafeInteger(row.version) || row.version < 0) fail()
  const { groupId, channelId, conversationId, requestId, version, messageId, botId, status } = row
  const asker = actor.stay === row.asker.stay && actor.memberId === row.asker.memberId
  const view: GroupRequest = {
    groupId,
    channelId,
    ...(conversationId === undefined ? {} : { conversationId }),
    requestId,
    version,
    messageId,
    botId,
    askerId: row.asker.memberId,
    can: [],
    state: 'notice'
  }
  if ('state' in status) {
    if (!['waiting', 'working', 'done', 'cancelled'].includes(status.state)) fail()
    view.state = status.state
    if (asker && (status.state === 'waiting' || status.state === 'working')) view.can.push('cancel')
    return view
  }
  view.notice = status.notice
  switch (status.notice) {
    case 'confirm_action':
    case 'confirm_passing_on': {
      const p = status.prompt
      if (actor.stay !== status.approver || (p.as === 'asker' && !asker)) return
      if (![row.asker.memberId, row.asker.stay, row.requestId, row.channelId, row.messageId, row.botId].every(field) ||
          (actor.stay === row.asker.stay) !== (actor.memberId === row.asker.memberId) ||
          (conversationId !== undefined && !field(conversationId))) fail()
      if (!Number.isSafeInteger(p.expires) || now >= p.expires) return
      // Declining never grants access or forwards inputs. A previously shown
      // step can still be refused if its display fields are no longer available.
      if (declining) {
        if ((p.as !== 'asker' && p.as !== 'resource_owner') ||
            (status.notice === 'confirm_passing_on' && p.as !== 'asker')) fail()
        view.confirm = p
      } else view.confirm = exactPrompt(p, status.notice === 'confirm_passing_on')
      view.can.push('confirm')
      break
    }
    case 'steered_without_right':
      if (status.allowed.includes(actor.stay) && /^[a-f0-9]{64}$/.test(status.actionDigest))
        view.can.push('do_this_myself')
      break
    case 'answered_privately':
    case 'may_have_run':
      if (!asker && (status.notice !== 'may_have_run' || actor.stay !== status.resourceOwner)) return
      if (
        status.opens &&
        validPermissionInput('groups.private.open', { groupId, conversationId: status.opens })
      ) {
        view.opens = status.opens
        view.can.push('open_place')
      }
      break
    default:
      if (!asker) return
      switch (status.notice) {
        case 'waiting_for_owner':
          view.owner = status.owner
          view.can.push('cancel')
          break
        case 'bot_away':
          view.can.push('cancel')
          break
        case 'other_reader_not_allowed':
          view.can.push('ask_privately')
          break
        case 'cannot_check':
          break
        case 'too_many':
        case 'refused':
        case 'no_answer':
          if (typeof status.owner === 'string' && status.owner.trim() && status.owner !== actor.memberId)
            view.owner = status.owner
          break
        default:
          fail()
      }
  }
  return view
}

export function requestHandlers(
  source: RequestSource
): Required<Pick<GroupPermissionHandlers, Mutation | 'groups.requests.list'>> {
  const principal = structuredClone(source.actor)
  async function run<T>(
    query: List | Operation['input'],
    signal: AbortSignal | undefined,
    action: (snapshot: Snapshot, now: number, lifetime: AbortSignal) => Promise<T>
  ): Promise<T> {
    try {
      if (signal?.aborted) fail()
      const snapshot = await source.current(structuredClone(query), signal)
      if (
        !snapshot ||
        snapshot.groupId !== query.groupId ||
        !isDeepStrictEqual(snapshot.actor, principal) ||
        !field(snapshot.revision) ||
        !field(snapshot.actor.memberId) ||
        !field(snapshot.actor.stay)
      )
        fail()
      const lifetime = signal ? AbortSignal.any([signal, snapshot.lifetime]) : snapshot.lifetime
      const now = source.now()
      if (lifetime.aborted || !Number.isSafeInteger(now) || now < 0) fail()
      const result = await action({ ...snapshot, actor: structuredClone(snapshot.actor) }, now, lifetime)
      if (lifetime.aborted) fail()
      return result
    } catch (error) {
      if (
        error instanceof DomainRpcError &&
        ['stale_revision', 'not_available', 'id_conflict'].includes(error.code)
      )
        fail(error.code)
      fail()
    }
  }

  async function change(params: Operation, signal?: AbortSignal) {
    if (!validPermissionInput(params.method, params.input)) fail()
    const operation = structuredClone(params)
    const { input } = operation
    return run(input, signal, async ({ actor, revision, receipt, records }, now, lifetime) => {
      const identity = { actor, operation }
      if (receipt) {
        if (!isDeepStrictEqual(actor, receipt.actor)) fail('not_available')
        if (!isDeepStrictEqual(identity, receipt)) fail('id_conflict')
        return {}
      }
      const [row, duplicate] = records.filter(
        (r) => r.groupId === input.groupId && r.requestId === input.requestId
      )
      if (!row || duplicate) fail('not_available')
      const view = project(row, actor, now, operation.method === 'groups.requests.confirm' && !operation.input.yes)
      if (!view) fail('not_available')
      let decision: RequestWrite['decision']
      switch (operation.method) {
        case 'groups.requests.cancel':
          if (!view.can.includes('cancel')) fail('not_available')
          decision = { kind: 'cancel' }
          break
        case 'groups.requests.confirm': {
          const prompt = view.confirm
          if (!prompt) fail('not_available')
          if (prompt.digest !== operation.input.digest) fail('stale_revision')
          decision = {
            kind: 'confirm',
            digest: prompt.digest,
            yes: operation.input.yes,
            expires: prompt.expires,
            as: prompt.as
          }
          break
        }
        case 'groups.requests.mine':
          if (
            !view.can.includes('do_this_myself') ||
            !('actionDigest' in row.status) ||
            input.opId === input.requestId
          )
            fail('not_available')
          decision = {
            kind: 'mine',
            actionDigest: row.status.actionDigest,
            newRequestId: input.opId
          }
          break
      }
      const write = { ...identity, revision, requestVersion: row.version, decision }
      async function commit(active: AbortSignal) {
        if (active.aborted) fail()
        const committed = await source.commit(structuredClone(write), active)
        if (!committed) fail('stale_revision')
        if (!isDeepStrictEqual(write, committed)) fail()
        return {}
      }
      if (decision.kind !== 'confirm' || !decision.yes) return commit(lifetime)

      // Re-read under both lifetimes before granting authority. The native commit
      // must still compare this revision and digest atomically with consumption.
      const selected = structuredClone(row)
      return run(input, lifetime, async (fresh, time, active) => {
        if (time < now) fail()
        if (fresh.receipt) {
          if (!isDeepStrictEqual(actor, fresh.receipt.actor)) fail('not_available')
          if (!isDeepStrictEqual(identity, fresh.receipt)) fail('id_conflict')
          return {}
        }
        const matching = fresh.records.filter(r => r.groupId === input.groupId && r.requestId === input.requestId)
        if (fresh.revision !== revision || matching.length !== 1 ||
            !isDeepStrictEqual(selected, matching[0])) fail('stale_revision')
        const current = project(matching[0], fresh.actor, time)
        if (!current?.confirm || !isDeepStrictEqual(current, view)) fail('not_available')
        return commit(active)
      })
    })
  }

  return {
    'groups.requests.list': async (params, signal) => {
      if (!validPermissionInput('groups.requests.list', params)) fail()
      const input = structuredClone(params)
      return run(input, signal, async ({ actor, records }, now) => {
        const requests: GroupRequest[] = []
        for (const row of records) {
          if (
            row.groupId !== input.groupId ||
            row.channelId !== input.channelId ||
            row.conversationId !== input.conversationId
          )
            continue
          const view = project(row, actor, now)
          if (view) requests.push(view)
        }
        return { requests }
      })
    },
    'groups.requests.cancel': (input, signal) =>
      change({ method: 'groups.requests.cancel', input }, signal),
    'groups.requests.confirm': (input, signal) =>
      change({ method: 'groups.requests.confirm', input }, signal),
    'groups.requests.mine': (input, signal) =>
      change({ method: 'groups.requests.mine', input }, signal)
  }
}
