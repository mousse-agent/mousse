import type { ExactInput } from '../../../shared/groupPermissions'
import { decide, deriveItem, type Confirmation, type Decision, type Item, type Next } from '../permissions/decision'
import { grantFor, operators } from '../permissions/provenance'
import { freeBusy, type Slot } from './calendar'
import { digest, exactCall, fields, type CalendarCall, type EventInput } from './inputs'
import {
  done, fenceFor, hold, Operation, refused, routeFor, sourceItem,
  type AnswerWork, type Fence, type GroupWork, type Outcome, type Snapshot
} from './execute'

type Confirm = Extract<Decision, { do: 'ask' }> & {
  input: ExactInput
  confirmation: Omit<Confirmation, 'expires'>
}
type Result = Exclude<Outcome, { do: 'ask' }> | Confirm | { do: 'unknown' }
type Data = { slots: Slot[] } | { eventId: string }
type ActionKey = { group: string; requestId: string; digest: string }

export interface AbilityWork extends GroupWork {
  busy: AnswerWork['busy']
  /** Verified signatures from human app decisions only, never model arguments. */
  confirmations(snapshot: Snapshot): readonly Confirmation[]
  /** Atomically persist pending BEFORE returning new. A restart sees pending as unknown. */
  reserve(key: ActionKey): Promise<'new' | 'unknown' | 'conflict' | { eventId: string }>
  /** The adapter must enforce this fence, including the exact approved calendar and recipients. */
  create(fence: Fence, calendar: string, input: EventInput, signal: AbortSignal): Promise<{ eventId: string }>
  finish(key: ActionKey, eventId: string): Promise<void>
  /** Attach the signed chain and pass confirmations, never the original message or model context. */
  pass(fence: Fence, to: string, call: CalendarCall, confirmed: readonly Confirmation[]): Promise<void>
  /** Atomic sealed delivery to the preceding bot or the direct asker. Never directly to a channel on a pass. */
  deliver(fence: Fence, data: Data, item: Item): Promise<void>
}

function lastBot({ request }: Snapshot) {
  let bot = request.slip.bot
  for (const step of request.steps) if (step.kind === 'pass') bot = step.to
  return bot
}

function authorize(work: AbilityWork, snapshot: Snapshot, call: CalendarCall, to?: string) {
  const { localBot, state, request } = snapshot
  const target = to ?? localBot
  const grant = grantFor(state, target, call.ability)
  const action = call.ability === 'create_event'
  if (!request.read.some(item => item.id === request.slip.question && item.wordsBy === request.slip.asker) ||
      lastBot(snapshot) !== localBot || !target || grant?.spec.version !== 1 ||
      grant.spec.kind !== (action ? 'act' : 'read') || !grant.right.scope.includes(call.resource) ||
      (action && call.input.invitees.length && grant.spec.external !== 'send')) return refused
  const input = digest(call)
  const { ability, resource } = call
  const confirmed = work.confirmations(snapshot)
  const next: Next = to !== undefined
    ? { do: 'pass', to, ability, resource, input, confirmed }
    : { do: action ? 'act' : 'use', ability, resource, input, confirmed }
  const decision = routeFor(decide(state, request, next))
  if (decision.do !== 'ask') return decision
  const receivers = to === undefined ? [] : operators(state, grant.source)
  if (!receivers || decision.what === 'answer') return hold
  const confirmation: Omit<Confirmation, 'expires'> = {
    by: decision.approver, request: request.slip.id, step: request.steps.at(-1)?.id ?? request.slip.id,
    do: to === undefined ? 'act' : 'pass', bot: target, ability, resource, input, receivers,
    audienceVersion: request.audienceVersion, rightsVersion: state.rightsVersion, sourceVersion: state.sourceVersion
  }
  return { ...decision, input: fields(call), confirmation }
}

function eventId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw new Error('Invalid event ID')
  return value
}

/**
 * Send one fixed call or run it locally. The receiving machine invokes this with its own
 * verified projection of the chain. An unanswered effect may never be dispatched again.
 */
export async function runAbility(work: AbilityWork, requestId: string, signal: AbortSignal,
  proposal: CalendarCall, to?: string): Promise<Result> {
  const op = new Operation(work, requestId, signal)
  let attempted = false
  try {
    const call = exactCall(proposal)
    const snapshot = await op.check()
    if (!snapshot) return hold
    const route = authorize(work, snapshot, call, to)
    if (route.do !== 'go') {
      if (route.do === 'refuse') work.record(requestId, call.ability, 'refused')
      return route
    }
    const fence = fenceFor(snapshot, route)
    if (to !== undefined) {
      const confirmations = work.confirmations(snapshot).filter(c => c.do === 'pass' &&
        c.request === requestId && c.step === fence.step && c.bot === to && c.input === digest(call))
      await work.pass(fence, to, call, confirmations)
      return done
    }
    const source = sourceItem(snapshot, route, call)
    if (!source) return refused
    const item = deriveItem({ id: source.id, group: fence.group, place: route.place, readers: route.readers },
      [...snapshot.request.read, source])
    const stillAllowed = async () => {
      const current = await op.check()
      if (!current) return false
      const next = authorize(work, current, call)
      return next.do === 'go' && digest(next) === digest(route)
    }
    let data: Data
    if (call.ability === 'free_busy') {
      if (!snapshot.request.steps.some(step => step.kind === 'pass')) return refused
      const events = await work.busy(fence, call.resource, { ...call.input }, signal)
      work.record(requestId, call.ability, 'read')
      data = { slots: freeBusy(call.input, events) }
    } else {
      const key = { group: fence.group, requestId, digest: digest([fence, snapshot.localBot, call]) }
      const prior = await work.reserve(key)
      if (prior === 'conflict') return refused
      if (prior === 'unknown') return { do: 'unknown' }
      if (prior === 'new') {
        if (!await stillAllowed()) return hold
        attempted = true
        const created = await work.create(fence, call.resource, structuredClone(call.input), signal)
        data = { eventId: eventId(created.eventId) }
        await work.finish(key, data.eventId)
        attempted = false
        work.record(requestId, call.ability, 'done')
      } else data = { eventId: eventId(prior.eventId) }
    }
    if (!await stillAllowed()) return hold
    await work.deliver(fence, data, item)
    return done
  } catch {
    if (!attempted) return hold
    work.record(requestId, 'create_event', 'unknown')
    return { do: 'unknown' }
  }
}
