import { isDeepStrictEqual } from 'node:util'
import type { CalendarCall, Fence, ReturnedAbility, Snapshot } from '../abilities'
import type { Confirmation } from '../permissions/policyTypes'
import { hold } from '../abilities/execute'
import { digest, exactCall } from '../abilities/inputs'
import { groupAbilities, type AbilityPorts } from './abilities'

/** Local projections only. The verifier binds the complete slip, read set, signed steps,
 * exact call, audience and external recipients together. No field comes from a wake. */
type SignedDispatch = {
  profileId: string
  localBot: string
  request: Snapshot['request']
  fence: Fence
  call: CalendarCall
  invitees: readonly string[]
} & (
  | { kind: 'run'; isolatedProfileId: string; to?: string }
  | { kind: 'receive'; header: NonNullable<ReturnType<ReturnedAbility['verified']>> }
)

export interface DelegationSource {
  /** Authenticate locally and check expiry, replay, consent and the current membership
   * stay. End lifetime on any loss of authority, including a change of tool isolation.
   * Return a sealed handle only for a verified response to this exact outstanding pass. */
  verified(profileId: string, groupId: string, requestId: string, signal: AbortSignal): Promise<{
    lifetime: AbortSignal
    /** Required when binding a native wake to its independently verified job. */
    expires?: number
    snapshot?: Snapshot
    confirmations?: readonly Confirmation[]
    signed: SignedDispatch
    response?: ReturnedAbility
  } | undefined>
}

function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw new Error('Group dispatch unavailable')
}

function identities(ids: readonly string[]): boolean {
  return Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length &&
    Array.from(ids).every(id => typeof id === 'string' && !!id.trim())
}

/** Called by the trusted worker only. A missing proof never falls back to ordinary bot work. */
export async function dispatchDelegation(ports: AbilityPorts, source: DelegationSource,
  requestId: string, signal: AbortSignal) {
  try {
    const { profileId, groupId, isolatedProfileId } = ports
    const session = AbortSignal.any([ports.lifetime, signal])
    if (!requestId || !profileId || !groupId || session.aborted || !ports.active(profileId, groupId)) return hold
    const job = await source.verified(profileId, groupId, requestId, session)
    if (!job) return hold
    const live = AbortSignal.any([session, job.lifetime])
    const current = () => !live.aborted && ports.active(profileId, groupId)
    if (!current()) return hold

    const signed = structuredClone(job.signed)
    const { request, fence, localBot } = signed
    const { slip, steps } = request
    const call = exactCall(signed.call)
    const input = digest(call)
    const sameCall = (step: typeof steps[number]) => step.kind === 'steer' ||
      (step.kind === 'pass' && step.ability === call.ability && step.resource === call.resource &&
        step.input === input)
    if (signed.profileId !== profileId || !localBot || !slip.asker || !slip.bot || !slip.question ||
        !slip.place || slip.group !== groupId || slip.id !== requestId || request.session !== 'group' ||
        request.verified !== true || fence.group !== groupId || fence.requestId !== requestId ||
        !fence.step || fence.step !== (steps.at(-1)?.id ?? slip.id) ||
        !fence.rightsVersion || !fence.sourceVersion || !Number.isSafeInteger(fence.audienceVersion) ||
        fence.audienceVersion !== request.audienceVersion || fence.route.do !== 'go' ||
        fence.route.place !== slip.place || !identities(fence.route.readers) || !identities(fence.route.botIds) ||
        !steps.every(sameCall) || !isDeepStrictEqual(call, signed.call) ||
        !isDeepStrictEqual(signed.invitees, call.ability === 'create_event' ? call.input.invitees : [])) return hold

    const runtime = groupAbilities(ports, {
      snapshot(snapshot) {
        requireCurrent(current() && snapshot.localBot === localBot &&
          snapshot.state.rightsVersion === fence.rightsVersion &&
          snapshot.state.sourceVersion === fence.sourceVersion &&
          isDeepStrictEqual(snapshot.request, request))
      },
      destination(actual) {
        requireCurrent(current() && isDeepStrictEqual(actual, fence))
      },
      action(commitment) {
        requireCurrent(current() && commitment === digest([fence, localBot, call]))
      }
    })

    if (signed.kind === 'receive') {
      const { response } = job
      if (!response || !isDeepStrictEqual(signed.header.call, call) ||
          !signed.header.steps.every(sameCall)) return hold
      const result = await runtime.receive(requestId, live, {
        verified(snapshot) {
          const header = response.verified(snapshot)
          return current() && isDeepStrictEqual(header, signed.header) ? header : undefined
        },
        open: destination => response.open(destination)
      })
      return current() ? result : hold
    }
    if (signed.kind !== 'run' || job.response !== undefined || !isolatedProfileId ||
        isolatedProfileId === profileId || signed.isolatedProfileId !== isolatedProfileId ||
        (signed.to !== undefined && (!signed.to || !isDeepStrictEqual(fence.route.botIds, [signed.to]))))
      return hold
    const result = await runtime.run(requestId, live, call, signed.to)
    if (!current()) return result.do === 'unknown' ? result : hold
    if (result.do === 'ask' && result.confirmation.do === 'pass' &&
        !isDeepStrictEqual(result.confirmation.receivers, fence.route.readers)) return hold
    return result
  } catch {
    return hold
  }
}
