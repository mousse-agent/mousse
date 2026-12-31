import type { ExactInput } from '../../../shared/groupPermissions'
import { decide, deriveItem, type Confirmation, type Decision, type Item, type Next, type Step } from '../permissions/decision'
import { grantFor, operators } from '../permissions/provenance'
import { freeBusy, type Slot } from './calendar'
import { digest, exactCall, fields, type CalendarCall, type EventInput } from './inputs'
import {
  done, fenceFor, hold, Operation, record, refused, routeFor, sourceItem,
  type AnswerWork, type Fence, type GroupWork, type Outcome, type Snapshot
} from './execute'

type Confirm = Extract<Decision, { do: 'ask' }> & {
  input: ExactInput
  confirmation: Omit<Confirmation, 'expires'>
}
type Result = Exclude<Outcome, { do: 'ask' }> | Confirm | { do: 'unknown' }
type Data = { slots: Slot[] } | { eventId: string }
type ActionKey = { group: string; requestId: string; digest: string }

export interface ReturnedAbility {
  /** Local verification binds the signed response, original request, steps, resource and version commitments. */
  verified(snapshot: Snapshot): {
    steps: readonly Step[]
    call: CalendarCall
    item: Item
    content: string
  } | undefined
  /** Open the body only once authorized. */
  open(fence: Fence): Promise<Data>
}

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

function projected(call: CalendarCall, data: Data): Data {
  if (call.ability === 'create_event' && 'eventId' in data) return { eventId: eventId(data.eventId) }
  if (call.ability !== 'free_busy' || !('slots' in data) || !Array.isArray(data.slots))
    throw new Error('Unexpected result')
  const slots = freeBusy(call.input, data.slots.filter(s => s.state === 'busy'))
  if (digest(slots) !== digest(data.slots)) throw new Error('Invalid availability')
  return { slots }
}

/** Back on the original computer, verify the signed chain and the exact source again before delivery. */
export async function receiveAbility(work: AbilityWork, requestId: string, signal: AbortSignal,
  response: ReturnedAbility): Promise<Outcome> {
  const op = new Operation(work, requestId, signal)
  try {
    const original = await op.check()
    if (!original || original.localBot !== original.request.slip.bot) return hold
    const result = structuredClone(response.verified(original))
    if (!result) return refused
    const { steps, item, content } = result
    const call = exactCall(result.call)
    const prefix = original.request.steps
    if (digest(steps.slice(0, prefix.length)) !== digest(prefix) || steps.length === prefix.length ||
        steps.slice(prefix.length).some(s => s.kind !== 'pass')) return refused
    let data: Data | undefined
    let initial: string | undefined
    for (const stage of ['read', 'send'] as const) {
      const snapshot = stage === 'read' ? original : await op.check()
      if (!snapshot) return hold
      const { state, request } = snapshot
      const passed = { ...snapshot, request: { ...request, steps } }
      passed.localBot = lastBot(passed)
      const route = authorize(work, passed, call)
      if (route.do !== 'go') return route.do === 'hold' ? hold : refused
      const source = sourceItem(passed, route, call)
      if (!source) return refused
      const expected = deriveItem({ id: source.id, group: state.group, place: route.place, readers: route.readers },
        [...request.read, source])
      if (digest(item) !== digest(expected)) return refused
      const next = stage === 'read'
        ? decide(state, request, { do: 'read', item })
        : decide(state, { ...request, read: [...request.read, item] }, { do: 'send', content })
      const destination = routeFor(next)
      if (destination.do !== 'go') return destination
      initial ??= digest(destination)
      if (initial !== digest(destination)) return hold
      const fence = fenceFor(snapshot, destination)
      if (stage === 'read') {
        data = projected(call, await response.open(fence))
        if (digest(data) !== content) return refused
        await record(work, passed, call.ability, 'read')
      } else if (data) {
        await work.deliver(fence, data, expected)
        return done
      }
    }
    return hold
  } catch {
    return hold
  }
}

/**
 * Send one fixed call or run it locally. The receiving machine invokes this with its own
 * verified projection of the chain. An unanswered effect may never be dispatched again.
 */
export async function runAbility(work: AbilityWork, requestId: string, signal: AbortSignal,
  proposal: CalendarCall, to?: string): Promise<Result> {
  const op = new Operation(work, requestId, signal)
  let attempted: Snapshot | undefined
  try {
    const call = exactCall(proposal)
    const snapshot = await op.check()
    if (!snapshot) return hold
    const route = authorize(work, snapshot, call, to)
    if (route.do !== 'go') {
      if (route.do === 'refuse') await record(work, snapshot, call.ability, 'refused')
      return route
    }
    const fence = fenceFor(snapshot, route)
    if (to !== undefined) {
      // A stale proof can name previous receivers. Send only the one the policy needs now.
      const { ability, resource } = call
      const input = digest(call)
      const permits = (confirmed: readonly Confirmation[]) => decide(snapshot.state, snapshot.request,
        { do: 'pass', to, ability, resource, input, confirmed }).do === 'go'
      const required = !permits([])
      const proof = required ? work.confirmations(snapshot).find(c => permits([c])) : undefined
      if (required && !proof) return hold
      await work.pass(fence, to, call, proof ? [proof] : [])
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
      await record(work, snapshot, call.ability, 'read')
      data = { slots: freeBusy(call.input, events) }
    } else {
      const key = { group: fence.group, requestId, digest: digest([fence, snapshot.localBot, call]) }
      const prior = await work.reserve(key)
      if (prior === 'conflict') return refused
      if (prior === 'unknown') return { do: 'unknown' }
      if (prior === 'new') {
        if (!await stillAllowed()) return hold
        attempted = snapshot
        const created = await work.create(fence, call.resource, structuredClone(call.input), signal)
        data = { eventId: eventId(created.eventId) }
        await work.finish(key, data.eventId)
        attempted = undefined
      } else data = { eventId: eventId(prior.eventId) }
      await record(work, snapshot, call.ability, 'done')
    }
    if (!await stillAllowed()) return hold
    await work.deliver(fence, data, item)
    return done
  } catch {
    if (!attempted) return hold
    // Revocation can close the receipt stream while the provider is still executing.
    // The pending reservation remains authoritative even without the diagnostic receipt.
    try { await record(work, attempted, 'create_event', 'unknown') } catch { /* owner stream unavailable */ }
    return { do: 'unknown' }
  }
}
