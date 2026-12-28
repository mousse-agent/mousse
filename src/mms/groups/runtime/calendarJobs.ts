import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { revisionFromValue } from '../../integrations/revision'
import type { GroupService } from '../GroupService'
import type { CalendarBindings, ReturnedAbility, Snapshot } from '../abilities'
import { digest, exactCall } from '../abilities/inputs'
import { freeBusy } from '../abilities/calendar'
import { fenceFor, sourceItem } from '../abilities/execute'
import { decide, deriveItem } from '../permissions/decision'
import { audience, botById, hasAuthority, member } from '../permissions/provenance'
import type { Confirmation } from '../permissions/policyTypes'
import type { CalendarJobs } from './calendarWorker'
import type { CalendarIdentity } from './calendarSettings'
import type { DelegationSource } from './delegation'
import type { OwnerSession } from './ownerSession'

type Job = NonNullable<Awaited<ReturnType<CalendarJobs>>>
type Signed = NonNullable<Awaited<ReturnType<DelegationSource['verified']>>>['signed']
type Selection = {
  resourceId: string
  isolatedProfileId: string
  installationId: string
  digest: string
}
type Session = OwnerSession & { nativeProfile: string }
type Offer = Parameters<GroupService['liveOwner']>[1]
type Services = {
  profileId: string
  permissionSession(groupId: string, signal: AbortSignal): Promise<Offer | undefined>
  liveOwner(groupId: string, offer: Offer, signal: AbortSignal): Promise<{
    owner: string
    epoch: string
    port: { stay: string; memberId: string; lifetime: AbortSignal }
  } | undefined>
  calendarSession(groupId: string, signal: AbortSignal): Promise<Session | undefined>
  calendarPin(identity: CalendarIdentity, selection: Selection, signal: AbortSignal): Promise<Job['selection'] | undefined>
}

function unavailable(): never {
  throw new Error('Calendar job unavailable')
}

function requireJob(ok: unknown): asserts ok {
  if (!ok) unavailable()
}

/** The worker never needs a model, private bot catalogue, or admission authority. */
const noModel: Job['harness'] = { titleListing: unavailable, oneShot: unavailable }
const noAdmission: Job['personal'] = { list: unavailable, admit: unavailable }

function bindPin(signed: Signed, selected: Job['selection'], current: () => boolean,
  pause: () => void): CalendarBindings {
  const { pin, calendar } = structuredClone(selected)
  const matches = (fence: Signed['fence'], kind: string, resource: string) =>
    current() && isDeepStrictEqual(fence, signed.fence) && kind === pin.kind && resource === calendar
  return {
    selected(fence, kind, resource) {
      if (matches(fence, kind, resource)) return structuredClone(pin)
    },
    assertCurrent(fence, kind, resource, actual) {
      requireJob(matches(fence, kind, resource) && isDeepStrictEqual(pin, actual))
    },
    pause(actual) {
      if (isDeepStrictEqual(pin, actual)) pause()
    }
  }
}

// receiveAbility checks the passed snapshot, then delivers on the original
// snapshot. These are the only two views of a return that may use its proofs.
function execution(snapshot: Snapshot, signed: Signed): Snapshot {
  if (signed.kind === 'run') return snapshot
  const { steps } = signed.header
  const last = steps.at(-1)
  requireJob(last?.kind === 'pass')
  return { ...snapshot, request: { ...snapshot.request, steps }, localBot: last.to }
}

function checkSnapshot(snapshot: Snapshot, identity: CalendarIdentity, requestId: string, signed: Signed,
  confirmed: readonly Confirmation[], expires: number) {
  const { state, request, localBot } = snapshot
  const { slip } = request
  const bot = botById(state, localBot)
  const place = state.places.find(p => p.id === slip.place)
  const readers = place && audience(state, place)
  const [question] = request.read
  // handoff::request_json projects just the slip's original human question.
  // A broader or incomplete read set must never become a fresh grant.
  requireJob(request.read.length === 1 && readers && Array.isArray(question.readers) &&
    isDeepStrictEqual([...question.readers].sort(), [...readers].sort()) &&
    isDeepStrictEqual(question, { id: slip.question, wordsBy: slip.asker, group: slip.group,
      place: slip.place, readers: question.readers, from: [] }))
  // Native caps a handoff at 24 hours from issuance and at its earliest proof expiry.
  const coversJob = (proof: Confirmation) => Number.isSafeInteger(proof.expires) && proof.expires >= expires
  requireJob(Number.isSafeInteger(state.now) && state.now >= 0 && state.now < expires &&
    expires - state.now <= 24 * 60 * 60 * 1000 && confirmed.every(coversJob))
  requireJob(hasAuthority(state) && state.group === identity.groupId &&
    member(state, identity.stay)?.memberId === identity.memberId &&
    bot && bot.paused === false && (bot.owner === identity.stay ||
      (bot.owner === undefined && bot.operators?.includes(identity.stay))) &&
    request.verified === true && request.session === 'group' && slip.id === requestId &&
    slip.group === state.group &&
    signed.localBot === localBot && isDeepStrictEqual(request, signed.request) &&
    signed.fence.route.do === 'go' && signed.fence.route.place === slip.place &&
    isDeepStrictEqual(signed.fence, fenceFor(snapshot, signed.fence.route)))
  // Do not probe the installation for a request that lost the right. The
  // delegated worker repeats this decision at the actual effect and delivery.
  const { ability, resource } = signed.call
  const use = { ability, resource, input: digest(signed.call), confirmed }
  let target = slip.bot
  for (const step of request.steps) {
    requireJob(typeof step.id === 'string' && /^[0-9a-f]{64}$/.test(step.id))
    if (step.kind !== 'pass') continue
    requireJob(step.ability === ability && step.resource === resource && step.input === use.input &&
      (!step.confirmed || step.confirmed.every(coversJob)))
    target = step.to
  }
  requireJob(target === localBot)
  if (signed.kind === 'run' && signed.to === undefined) {
    const last = request.steps.at(-1)
    requireJob(last?.kind === 'pass' && last.to === localBot && last.id === signed.fence.step)
  }
  if (signed.kind === 'receive') {
    const { steps, item, call, content } = signed.header
    const prefix = request.steps.length
    requireJob(localBot === slip.bot && isDeepStrictEqual(call, signed.call) &&
      /^[0-9a-f]{64}$/.test(content) && steps.length > prefix &&
      isDeepStrictEqual(steps.slice(0, prefix), request.steps) &&
      steps.slice(prefix).every(step => step.kind === 'pass' && /^[0-9a-f]{64}$/.test(step.id) &&
        step.ability === ability &&
        step.resource === resource && step.input === use.input &&
        (!step.confirmed || step.confirmed.every(coversJob))))
    const passed = execution(snapshot, signed)
    const destination = decide(state, passed.request, { do: ability === 'free_busy' ? 'use' : 'act', ...use })
    requireJob(destination.do === 'go' && destination.place === slip.place)
    const source = sourceItem(passed, destination, call)
    requireJob(source && isDeepStrictEqual(item, deriveItem({
      id: source.id, group: state.group, place: destination.place, readers: destination.readers
    }, [...request.read, source])))
  }
  const route = decide(state, request, signed.kind === 'receive'
    ? { do: 'read', item: signed.header.item }
    : signed.to !== undefined
      ? { do: 'pass', to: signed.to, ...use }
      : { do: ability === 'free_busy' ? 'use' : 'act', ...use })
  requireJob(route.do === 'go' && isDeepStrictEqual(route, signed.fence.route))
}

type NativeSigned = Omit<Extract<Signed, { kind: 'run' }>, 'profileId' | 'isolatedProfileId'> |
  Omit<Extract<Signed, { kind: 'receive' }>, 'profileId'>
type Projection = {
  groupId: string
  requestId: string
  expires: number
  signed: NativeSigned
  selection: Selection
  snapshot: Snapshot
  confirmations: readonly Confirmation[]
}

type Key = { groupId: string; requestId: string }

// Only the local authenticated session may read this projection. Neither a wake
// nor the publication fence supplies rights, confirmations or source provenance.
async function lookup(owner: Session, key: Key, signal: AbortSignal): Promise<Projection> {
  signal.throwIfAborted()
  const value = await owner.call('groups.wake.verified', { ...key }, signal)
  signal.throwIfAborted()
  requireJob(value && typeof value === 'object' && !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(),
      ['confirmations', 'expires', 'groupId', 'requestId', 'selection', 'signed', 'snapshot']))
  return structuredClone(value) as Projection
}

async function openSealed(owner: Session, key: Key, signed: Extract<Signed, { kind: 'receive' }>,
  signal: AbortSignal): ReturnType<ReturnedAbility['open']> {
  signal.throwIfAborted()
  const reply = await owner.call('groups.wake.open', { ...key, fence: structuredClone(signed.fence) }, signal)
  signal.throwIfAborted()
  requireJob(reply && typeof reply === 'object' && !Array.isArray(reply) &&
    'data' in reply && 'item' in reply && Object.keys(reply).length === 2 &&
    isDeepStrictEqual(reply.item, signed.header.item))
  const result = reply.data
  requireJob(result && typeof result === 'object' && !Array.isArray(result) && Object.keys(result).length === 1)
  if (signed.call.ability === 'create_event') {
    requireJob('eventId' in result && typeof result.eventId === 'string' &&
      /^[A-Za-z0-9_-]{1,256}$/.test(result.eventId))
    return { eventId: result.eventId }
  }
  requireJob('slots' in result && Array.isArray(result.slots))
  const slots = freeBusy(signed.call.input, result.slots.filter(slot => slot.state === 'busy'))
  requireJob(isDeepStrictEqual(slots, result.slots))
  return { slots }
}

function dispatch(projection: Projection, identity: CalendarIdentity, requestId: string): Signed {
  const { signed, selection, snapshot, confirmations } = projection
  const { profileId, groupId, nativeProfile } = identity
  const { isolatedProfileId } = selection
  requireJob(projection.groupId === groupId && projection.requestId === requestId &&
    Array.isArray(confirmations) && typeof isolatedProfileId === 'string' && isolatedProfileId.trim() &&
    isolatedProfileId !== profileId && isolatedProfileId !== nativeProfile &&
    typeof selection.installationId === 'string' && selection.installationId.trim() &&
    typeof selection.digest === 'string' && /^[0-9a-f]{64}$/.test(selection.digest) &&
    selection.resourceId === signed.call.resource && /^[0-9a-f]{64}$/.test(selection.resourceId) &&
    !Object.hasOwn(signed, 'profileId') && !Object.hasOwn(signed, 'isolatedProfileId') &&
    (signed.kind === 'run' || signed.kind === 'receive') &&
    isDeepStrictEqual(exactCall(signed.call), signed.call) &&
    isDeepStrictEqual(signed.invitees, signed.call.ability === 'create_event' ? signed.call.input.invitees : []))
  const job: Signed = signed.kind === 'run'
    ? { ...signed, profileId, isolatedProfileId }
    : { ...signed, profileId }
  checkSnapshot(snapshot, identity, requestId, job, confirmations, projection.expires)
  return job
}

export function createCalendarJobs(resolve: (profileId: string) => Promise<{ groups: Services }>): CalendarJobs {
  return async (profileId, groupId, requestId, signal) => {
    if (!profileId || !groupId || !requestId || signal.aborted) return
    try {
      const { groups } = await resolve(profileId)
      if (groups.profileId !== profileId || signal.aborted) return
      const offer = await groups.permissionSession(groupId, signal)
      if (!offer?.ownerTools || !offer.rights || !offer.still() || signal.aborted) return
      const owner = await groups.calendarSession(groupId, signal)
      if (!owner?.actor || owner.profileId !== profileId || owner.groupId !== groupId ||
          !owner.ownerId || !owner.nativeProfile || !owner.epoch || !owner.actor.memberId ||
          !owner.actor.stay || owner.lifetime.aborted || signal.aborted || !offer.still()) return
      const identity: CalendarIdentity = {
        profileId, groupId, nativeProfile: owner.nativeProfile, owner: owner.ownerId,
        epoch: owner.epoch, memberId: owner.actor.memberId, stay: owner.actor.stay
      }
      const stop = new AbortController()
      const login = owner.lifetime
      const lifetime = AbortSignal.any([signal, login, stop.signal])
      const live = await groups.liveOwner(groupId, offer, lifetime)
      if (!live || live.owner !== identity.owner || live.epoch !== identity.epoch ||
          live.port.stay !== identity.stay || live.port.memberId !== identity.memberId) return
      const period = AbortSignal.any([lifetime, live.port.lifetime])
      const current = () => !period.aborted && offer.still() && groups.profileId === profileId &&
        owner.profileId === profileId && owner.groupId === groupId && owner.lifetime === login &&
        owner.ownerId === identity.owner && owner.nativeProfile === identity.nativeProfile &&
        owner.epoch === identity.epoch && owner.actor?.memberId === identity.memberId &&
        owner.actor?.stay === identity.stay
      requireJob(current())
      const key = { groupId, requestId }
      const first = await lookup(owner, key, period)
      requireJob(current() && Number.isSafeInteger(first.expires) && owner.now() < first.expires)
      const signed = dispatch(first, identity, requestId)
      const { call, fence } = signed
      const approved = await groups.calendarPin({ ...identity }, structuredClone(first.selection), period)
      requireJob(current() && approved && approved.calendar === call.resource && approved.pin.grantId &&
        approved.pin.profileId === first.selection.isolatedProfileId && approved.pin.kind === call.ability &&
        approved.pin.installationId === first.selection.installationId &&
        revisionFromValue(approved.pin) === first.selection.digest)
      const remaining = first.expires - owner.now()
      requireJob(Number.isSafeInteger(remaining) && remaining > 0 && remaining <= 2_147_483_647)
      const active = AbortSignal.any([period, AbortSignal.timeout(remaining)])
      const valid = () => !active.aborted && current() && owner.now() < first.expires
      const check = () => requireJob(valid())
      let latest = first
      const refresh = async (abort: AbortSignal) => {
        check()
        try {
          const next = await lookup(owner, key, abort)
          check()
          requireJob(!abort.aborted && next.expires === first.expires &&
            isDeepStrictEqual(first.selection, next.selection) &&
            isDeepStrictEqual(first.confirmations, next.confirmations) &&
            isDeepStrictEqual(dispatch(next, identity, requestId), signed) &&
            next.snapshot.state.now >= latest.snapshot.state.now)
          latest = next
          return structuredClone(next.snapshot)
        } catch {
          stop.abort()
          unavailable()
        }
      }
      const selection = structuredClone(approved)
      let opened = false
      return {
        identity: { ...identity }, owner, selection,
        current: id => id === identity.owner && valid(),
        personal: noAdmission, harness: noModel,
        bindings: bindPin(signed, selection, valid, () => stop.abort()),
        source: {
          async verified(profile, group, request, abort) {
            if (profile !== profileId || group !== groupId || request !== requestId || abort.aborted || !valid()) return
            const scope = AbortSignal.any([active, abort])
            await refresh(scope)
            const job = {
              signed: structuredClone(signed), lifetime: scope, expires: first.expires,
              snapshot: structuredClone(latest.snapshot), confirmations: structuredClone(first.confirmations)
            }
            if (signed.kind === 'run') return job
            const header = signed.header
            let verified = false
            const response: ReturnedAbility = {
              verified(snapshot) {
                verified = !opened && !scope.aborted && valid() && isDeepStrictEqual(snapshot, latest.snapshot)
                if (verified) return structuredClone(header)
              },
              async open(actual) {
                requireJob(verified && !opened && !scope.aborted && isDeepStrictEqual(actual, fence))
                opened = true
                await refresh(scope)
                const data = await openSealed(owner, key, signed, scope)
                requireJob(!scope.aborted && valid() && digest(data) === header.content)
                await refresh(scope)
                return data
              }
            }
            return { ...job, response }
          }
        },
        work: {
          prompt: unavailable,
          async current(id) {
            requireJob(id === requestId)
            return refresh(active)
          },
          confirmations(snapshot) {
            check()
            requireJob(isDeepStrictEqual(snapshot, execution(latest.snapshot, signed)))
            return structuredClone(latest.confirmations)
          },
          // A retry after a lost acknowledgement must address the original row.
          // The action journal independently prevents repeating a provider write.
          record(receipt) {
            check()
            const { slip, steps } = execution(latest.snapshot, signed).request
            const botIds = [slip.bot, ...steps.flatMap(step => step.kind === 'pass' ? [step.to] : [])]
            const { result } = receipt
            requireJob((result === 'refused' || (signed.kind === 'receive' || call.ability === 'free_busy'
              ? result === 'read' : result === 'done' || result === 'unknown')) &&
              isDeepStrictEqual(receipt, {
                group: groupId, requestId, step: steps.at(-1)?.id ?? slip.id,
                asker: slip.asker, botIds, ability: call.ability, result,
                rightsVersion: fence.rightsVersion, sourceVersion: fence.sourceVersion,
                audienceVersion: fence.audienceVersion
              }))
            const saved = structuredClone(receipt)
            const groupOwner = latest.snapshot.state.groupOwner
            const opId = digest(['group-ability-receipt-v1', saved])
            const id = createHash('sha256').update(opId).digest('hex').slice(0, 32)
            return owner.call('groups.owner.receipts.record', { groupId, opId, receipt: saved }, active).then(row => {
              check()
              requireJob(row && typeof row === 'object' && 'id' in row && row.id === id &&
                'receipt' in row && isDeepStrictEqual(row.receipt, saved) &&
                'botId' in row && row.botId === signed.localBot &&
                'botOwner' in row && row.botOwner === identity.memberId &&
                'groupOwner' in row && row.groupOwner === groupOwner &&
                'place' in row && row.place === slip.place &&
                'askerId' in row && row.askerId === slip.asker &&
                'readers' in row && Array.isArray(row.readers) && row.readers.every(id => typeof id === 'string') &&
                'visibility' in row && row.visibility === (row.readers.includes(slip.asker) ? 'conversation' : 'owner_only'))
            })
          }
        }
      }
    } catch {
      return undefined
    }
  }
}
