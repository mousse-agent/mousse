import { isDeepStrictEqual } from 'node:util'
import { revisionFromValue } from '../../integrations/revision'
import { exactCall } from '../abilities/inputs'
import { fenceFor } from '../abilities/execute'
import type { AbilityPorts } from './abilities'
import type { DelegationSource } from './delegation'
import { provisionIsolatedTools, type IsolatedTools, type IsolatedToolScope } from './isolatedTools'
import { nativePublication, publicationMethods } from './nativePublication'
import type { OwnerSession } from './ownerSession'
import type { DelegationWakes } from './wakes'

/** Resolved locally for one authenticated owner and membership stay. The source
 * verifies the signed job independently of the wake and revokes its lifetime on
 * expiry, cancellation or lost consent. The tools scope owns the grant lifetime. */
export interface DelegationScope extends Pick<AbilityPorts, 'work' | 'personal' | 'harness'> {
  ownerId: string
  current(ownerId: string): boolean
  tools: IsolatedToolScope
  publication: Parameters<typeof nativePublication>[1] &
    Pick<OwnerSession, 'profileId' | 'groupId' | 'ownerId' | 'epoch'>
  source: DelegationSource
}

export type ResolveDelegation = (profileId: string, groupId: string, requestId: string,
  signal: AbortSignal) => Promise<DelegationScope | undefined>

function unavailable(): never {
  throw new Error('Group delegation unavailable')
}

/** One binding per profile. The returned disposer invalidates outstanding wakes.
 * No tools are contacted until the native claim matches the local signed step. */
export function bindDelegation(wakes: DelegationWakes, profileId: string, resolve: ResolveDelegation) {
  return wakes.bind(async ({ groupId, requestId }, signal) => {
    if (!profileId || signal.aborted) return
    const scope = await resolve(profileId, groupId, requestId, signal)
    if (!scope || signal.aborted) return
    const { ownerId, tools, publication, source } = scope
    const { isolatedProfileId, bindings } = tools
    const { epoch, lifetime: login } = publication
    const grant = tools.lifetime
    const stop = new AbortController()
    const session = AbortSignal.any([signal, stop.signal, login, grant])
    const current = () => {
      return !session.aborted && !!ownerId && !!epoch && !!isolatedProfileId &&
        isolatedProfileId !== profileId && tools.profileId === profileId && tools.groupId === groupId &&
        tools.isolatedProfileId === isolatedProfileId && tools.lifetime === grant && tools.bindings === bindings &&
        scope.ownerId === ownerId && publication.profileId === profileId && publication.groupId === groupId &&
        publication.ownerId === ownerId && publication.epoch === epoch && publication.lifetime === login &&
        publicationMethods.every(method => publication.methods.includes(method)) &&
        scope.current(ownerId) === true && tools.active(profileId, groupId, isolatedProfileId) === true
    }
    if (!current()) return
    const job = await source.verified(profileId, groupId, requestId, session)
    if (!job || !current() || job.lifetime.aborted) return
    const expires = job.expires
    if (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= Date.now()) return
    if (!job.snapshot || !Array.isArray(job.confirmations)) return
    const snapshot = structuredClone(job.snapshot)
    const confirmations = structuredClone(job.confirmations)
    const lifetime = AbortSignal.any([session, job.lifetime])
    const signed = structuredClone(job.signed)
    const { request, fence, call } = signed
    if (signed.profileId !== profileId || request.verified !== true || request.session !== 'group' ||
        request.slip.group !== groupId || request.slip.id !== requestId || fence.group !== groupId ||
        fence.requestId !== requestId || fence.step !== (request.steps.at(-1)?.id ?? requestId) ||
        fence.audienceVersion !== request.audienceVersion || fence.route.place !== request.slip.place ||
        !isDeepStrictEqual(call, exactCall(call)) ||
        !isDeepStrictEqual(signed.invitees, call.ability === 'create_event' ? call.input.invitees : []) ||
        (signed.kind === 'run' ? signed.isolatedProfileId !== isolatedProfileId || job.response !== undefined
          : signed.kind !== 'receive' || !job.response)) return

    const pin = structuredClone(bindings.selected(fence, call.ability, call.resource))
    if (!pin || pin.profileId !== isolatedProfileId || pin.kind !== call.ability) return
    const approved = tools.approvals.filter(row =>
      row.calendar === call.resource && isDeepStrictEqual(row.pin, pin))
    if (approved.length !== 1) return
    const approval = structuredClone(approved[0])
    const selection = {
      isolatedProfileId, resourceId: call.resource, installationId: pin.installationId,
      digest: revisionFromValue(pin)
    }
    let isolated: IsolatedTools | undefined
    function active(profile: string, group: string) {
      if (profile !== profileId || group !== groupId) return false
      try {
        if (!lifetime.aborted && current() && !isolated?.lifetime.aborted &&
            tools.approvals.some(row => isDeepStrictEqual(row, approval)) &&
            isDeepStrictEqual(bindings.selected(fence, call.ability, call.resource), pin)) {
          bindings.assertCurrent(fence, call.ability, call.resource, pin!)
          if (!lifetime.aborted) return true
        }
      } catch { /* A failed grant lookup revokes this job. */ }
      stop.abort()
      return false
    }
    function check() {
      if (!active(profileId, groupId)) unavailable()
    }
    check()
    const delivery = nativePublication(fence, {
      lifetime, methods: publication.methods,
      async call(method, input, abort) {
        check()
        const reply = await publication.call(method, input, abort)
        check()
        return reply
      }
    })
    const ports: AbilityPorts = {
      profileId, groupId, isolatedProfileId, lifetime, active, ...delivery,
      work: scope.work, harness: scope.harness, personal: scope.personal,
      manager: {
        lookupTool(name) {
          check()
          return isolated?.manager.lookupTool(name)
        },
        callTool(...args) {
          check()
          if (!isolated) unavailable()
          return isolated.manager.callTool(...args)
        }
      },
      bindings: {
        selected(actual, kind, resource) {
          check()
          if (!isDeepStrictEqual(actual, fence) || kind !== call.ability || resource !== call.resource) return
          return isolated ? isolated.bindings.selected(actual, kind, resource) : structuredClone(pin)
        },
        assertCurrent(...args) {
          check()
          if (!isolated) unavailable()
          isolated.bindings.assertCurrent(...args)
        },
        pause(changed) { isolated?.bindings.pause(changed) }
      }
    }
    return {
      ports,
      async open(value, abort) {
        // DelegationWakes has already checked the envelope's Group, request and wake IDs.
        const envelope = value as {
          signed: unknown; selection: unknown; expires: unknown; snapshot: typeof snapshot; confirmations: unknown
        }
        if (envelope.expires !== expires || expires <= Date.now()) return
        // Separate native reads may advance the clock, but must agree on all policy evidence.
        const now = envelope.snapshot?.state?.now
        if (!Number.isSafeInteger(now) || now < snapshot.state.now || now >= expires ||
            !isDeepStrictEqual(envelope.confirmations, confirmations) ||
            !isDeepStrictEqual(envelope.snapshot, { ...snapshot, state: { ...snapshot.state, now } })) return
        const { profileId: _profile, ...native } = signed
        if (native.kind === 'run') Reflect.deleteProperty(native, 'isolatedProfileId')
        if (abort.aborted || !isDeepStrictEqual(envelope.signed, native) ||
            !isDeepStrictEqual(envelope.selection, selection)) return
        check()
        if (signed.kind === 'run' && signed.to === undefined) {
          const snapshot = await scope.work.current(requestId)
          check()
          if (abort.aborted || !snapshot.state.current || snapshot.localBot !== signed.localBot ||
              !isDeepStrictEqual(snapshot.request, request) ||
              !isDeepStrictEqual(fenceFor(snapshot, fence.route), fence)) return
          isolated = await provisionIsolatedTools({
            ...tools, approvals: [approval], lifetime,
            active: (profile, group, id) => id === isolatedProfileId && active(profile, group)
          })
          if (!isolated || isolated.isolatedProfileId !== isolatedProfileId) return
          isolated.lifetime.addEventListener('abort', () => stop.abort(), { once: true, signal: lifetime })
        }
        check()
        return { signed, lifetime, response: job.response }
      },
      async close() {
        stop.abort()
        await isolated?.close()
      }
    }
  })
}
