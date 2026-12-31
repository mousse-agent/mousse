import type { Harness } from '../../harness/gateway'
import { decide, deriveItem, type Decision, type Item, type PolicyRequest, type PolicyState } from '../permissions/decision'
import { grantFor } from '../permissions/provenance'
import { freeBusy, type Interval, type Slot } from './calendar'
import { digest, exactCall, type CalendarCall } from './inputs'
import { isolatedReply, type GroupModel } from './model'

type Route = Extract<Decision, { do: 'go' }>
export type Outcome = Exclude<Decision, Route> | { do: 'private'; readers: string[]; botIds: string[] } | { do: 'done' }
export type Snapshot = { state: PolicyState; request: PolicyRequest; localBot: string }
type Question = { messageId: string; version: string; text: string }

export function questionDigest(group: string, asker: string, { messageId, version, text }: Question): string {
  if (!messageId || !version) throw new Error('Missing message revision')
  return digest({ group, asker, messageId, version, text })
}
export type Fence = {
  group: string
  requestId: string
  step: string
  audienceVersion: number
  sourceVersion: string
  rightsVersion: string
  route: Route
}

export type AbilityReceipt = Omit<Fence, 'route'> & {
  asker: string
  botIds: string[]
  ability: string
  result: 'read' | 'refused' | 'done' | 'unknown'
}

export interface GroupWork {
  /** Local verification of the complete signed chain and source commitments, including revocation and replay. */
  current(requestId: string): Promise<Snapshot>
  /** Content-free receipt in the owner's stream. */
  record(receipt: AbilityReceipt): void | Promise<void>
}

export interface AnswerWork extends GroupWork {
  /** An isolated profile route and the current signed question. No prior messages or private instructions. */
  prompt(fence: Fence): { profile: GroupModel; question: Question }
  harness: Pick<Harness, 'oneShot'>
  /** Read only the chosen calendar. Fail on incomplete pages or provider errors. */
  busy(fence: Fence, resource: string, window: Interval, signal: AbortSignal): Promise<readonly Interval[]>
  /** Seal and publish once, checking the fence atomically. Resolve lost receipts under requestId. */
  publish(fence: Fence, result: { text: string; item: Item }): Promise<void>
}

export const refused = { do: 'refuse', code: 'refused' } as const
export const hold = { do: 'hold' } as const
export const done = { do: 'done' } as const

export function routeFor(decision: Decision): Outcome | Route {
  if (decision.do !== 'go' || decision.place !== 'new private') return decision
  return { do: 'private', readers: decision.readers, botIds: decision.botIds }
}

function versions({ state, request }: Snapshot) {
  return {
    group: state.group, requestId: request.slip.id, step: request.steps.at(-1)?.id ?? request.slip.id,
    audienceVersion: request.audienceVersion, sourceVersion: state.sourceVersion,
    rightsVersion: state.rightsVersion
  }
}

export function fenceFor(snapshot: Snapshot, route: Route): Fence {
  return { ...versions(snapshot), route }
}

export function record(work: GroupWork, snapshot: Snapshot, ability: string, result: AbilityReceipt['result']) {
  const { slip, steps } = snapshot.request
  const botIds = [slip.bot, ...steps.flatMap(step => step.kind === 'pass' ? [step.to] : [])]
  return work.record({ ...versions(snapshot), asker: slip.asker, botIds, ability, result })
}

/** One operation per instance. A new snapshot can invalidate work, never silently retarget it. */
export class Operation {
  private binding?: string

  constructor(private readonly work: GroupWork, private readonly id: string, private readonly signal: AbortSignal) {}

  async check(): Promise<Snapshot | undefined> {
    const snapshot = structuredClone(await this.work.current(this.id))
    const { state, request, localBot } = snapshot
    if (this.signal.aborted || state.current !== true || !state.rightsVersion || !state.sourceVersion ||
        !localBot || !this.id || request.slip.id !== this.id || request.verified !== true || request.session !== 'group')
      return
    const binding = digest({ request, localBot, rights: state.rightsVersion, sources: state.sourceVersion })
    this.binding ??= binding
    if (this.binding === binding) return snapshot
  }
}

export function sourceItem(snapshot: Snapshot, route: Route, call: CalendarCall): Item | undefined {
  const { state, request, localBot } = snapshot
  const grant = grantFor(state, localBot, call.ability)
  if (grant?.spec.version !== 1 || !grant.right.scope.includes(call.resource)) return
  return {
    id: digest([request.slip.id, localBot, call]), group: state.group,
    readers: grant.right.to.includes('everyone') && state.places.some(p => p.id === route.place && p.kind === 'open')
      ? 'everyone' : route.readers,
    from: [{ right: grant.right.id, ability: call.ability, resource: call.resource }]
  }
}

/** Only direct questions enter the model. Passed calls return structured data through the ability transport. */
export async function answerGroup(work: AnswerWork, requestId: string, signal: AbortSignal,
  proposal?: Extract<CalendarCall, { ability: 'free_busy' }>): Promise<Outcome> {
  const op = new Operation(work, requestId, signal)
  try {
    const call = proposal && exactCall(proposal)
    if (call && call.ability !== 'free_busy') return refused
    let source: Item | undefined
    let slots: Slot[] | undefined
    let initial: string | undefined
    let text = ''
    for (const stage of ['source', 'model', 'send'] as const) {
      if (stage === 'source' && !call) continue
      const snapshot = await op.check()
      if (!snapshot) return hold
      const { state, request, localBot } = snapshot
      const answer = grantFor(state, localBot, 'answer')?.spec
      if (localBot !== request.slip.bot || request.steps.some(s => s.kind === 'pass') ||
          answer?.version !== 1 || answer.kind !== 'answer') return refused
      const read = source ? [...request.read, source] : request.read
      const question = request.read.find(i => i.id === request.slip.question && i.wordsBy === request.slip.asker)
      if (!question) return refused
      const route = routeFor(decide(state, { ...request, read }, call
        ? { do: 'use', ability: call.ability, resource: call.resource, input: digest(call) }
        : { do: 'read', item: question }))
      if (route.do !== 'go') {
        if (route.do === 'refuse') await record(work, snapshot, call?.ability ?? 'answer', 'refused')
        return route
      }
      initial ??= digest(route)
      if (digest(route) !== initial) return hold
      const fence = fenceFor(snapshot, route)
      if (stage === 'source' && call) {
        source = sourceItem(snapshot, route, call)
        if (!source) return refused
        const events = await work.busy(fence, call.resource, { ...call.input }, signal)
        await record(work, snapshot, call.ability, 'read')
        slots = freeBusy(call.input, events)
      } else if (stage === 'model') {
        const { profile, question } = work.prompt(fence)
        if (questionDigest(state.group, request.slip.asker, question) !== request.slip.question) return refused
        text = await isolatedReply(work.harness, profile, question.text, slots, signal)
      } else {
        const final = routeFor(decide(state, { ...request, read }, { do: 'send', content: digest(text) }))
        if (final.do !== 'go') return final
        if (!text || digest(final) !== initial) return hold
        const item = deriveItem({ id: requestId, group: state.group, place: route.place, readers: route.readers }, read)
        await work.publish(fence, { text, item })
        return done
      }
    }
    return hold
  } catch {
    return hold
  }
}
