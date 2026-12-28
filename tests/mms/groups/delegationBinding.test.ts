import { expect, it, vi } from 'vitest'
import { fixture } from './abilities/fixture'
import { calendarPin } from '../../../src/mms/groups/abilities'
import { digest } from '../../../src/mms/groups/abilities/inputs'
import { fenceFor } from '../../../src/mms/groups/abilities/execute'
import { decide } from '../../../src/mms/groups/permissions/decision'
import { revisionFromValue } from '../../../src/mms/integrations/revision'
import type { DelegationScope } from '../../../src/mms/groups/runtime/delegationBinding'
import { bindCalendarWorker } from '../../../src/mms/groups/runtime/calendarWorker'
import { DelegationWakes } from '../../../src/mms/groups/runtime/wakes'
import { publicationMethods } from '../../../src/mms/groups/runtime/nativePublication'
import { provisionIsolatedTools, type IsolatedTools } from '../../../src/mms/groups/runtime/isolatedTools'

// Only the MCP provisioning boundary is replaced. No network, sign-in, or live account.
vi.mock('../../../src/mms/groups/runtime/isolatedTools', () => ({ provisionIsolatedTools: vi.fn() }))

const ids = { groupId: 'a'.repeat(32), requestId: 'b'.repeat(32), wakeId: 'c'.repeat(32) }
const profileId = 'owner-profile'
const isolatedProfileId = 'worker'
const resource = 'd'.repeat(64)

function setup() {
  const { snapshot, work, oneShot } = fixture()
  const { request, state } = snapshot
  state.group = request.slip.group = ids.groupId
  request.slip.id = ids.requestId
  request.read[0].group = ids.groupId
  state.rights[2].scope = [resource]
  state.rights[2].alone = true
  delete state.abilities[2].external
  const call = { ability: 'create_event' as const, resource,
    input: { start: 10, end: 20, title: 'Meeting', invitees: [] } }
  const route = decide(state, request, { do: 'act', ability: call.ability, resource, input: digest(call) })
  if (route.do !== 'go') throw new Error('Expected an authorized local event')
  const fence = fenceFor(snapshot, route)
  const tool = {
    profileId: isolatedProfileId, id: 'tool', providerName: 'calendar_create',
    toolName: 'create', installationId: 'installation', serverId: 'server', serverName: 'Calendar',
    configRevision: 'revision',
    inputSchema: { type: 'object', properties: {
      start: { type: 'integer' }, end: { type: 'integer' }, calendarId: { type: 'string' },
      title: { type: 'string' }, invitees: { type: 'array' }
    } },
    outputSchema: { type: 'object', properties: { eventId: { type: 'string' } } }
  }
  const pin = calendarPin('create_event', tool)!
  const signed = { kind: 'run' as const, localBot: snapshot.localBot, request, fence, call, invitees: [] }
  const selection = { isolatedProfileId, resourceId: resource, installationId: pin.installationId,
    digest: revisionFromValue(pin) }
  const expires = Date.now() + 60_000
  const envelope = structuredClone({ ...ids, signed, selection, expires, snapshot, confirmations: [] as unknown[] })
  const epoch = new AbortController()
  const grant = new AbortController()
  const close = vi.fn(async () => {})
  const dispatch = vi.fn()
  let beforeDispatch = () => {}
  const bindings = { selected: () => pin, assertCurrent() {}, pause() {} }
  const provision = vi.mocked(provisionIsolatedTools).mockReset()
  const manager: IsolatedTools['manager'] = {
    lookupTool: () => tool,
    async callTool(_, args, _project, signal, _actor, expected) {
      beforeDispatch()
      expected?.assertDispatchActive?.()
      signal?.throwIfAborted()
      dispatch(args)
      return { provenance: tool, text: 'private', structuredContent: { eventId: 'created' }, isError: false, content: [] }
    }
  }
  provision.mockImplementation(async ({ lifetime }) => ({ lifetime, isolatedProfileId, manager, close, bindings }))
  let row: unknown
  const commits: unknown[] = []
  let lost = true
  const native = vi.fn(async (method: string, input: unknown) => {
    if (method === publicationMethods[0]) return row ? { record: row } : {}
    if (method === publicationMethods[1]) {
      row = (input as { next: unknown }).next
      return { accepted: true }
    }
    if (method === publicationMethods[2]) return 'absent'
    const { opId, commitment, message } = input as Record<string, unknown>
    if (lost) { lost = false; throw new Error('offline') }
    commits.push(message)
    return { opId, commitment }
  })
  const scope: DelegationScope = {
    ownerId: 'sam', current: id => id === 'sam',
    work: { ...work, confirmations: () => [] },
    personal: {} as DelegationScope['personal'],
    harness: { oneShot, titleListing: () => ({ entries: [] }) },
    publication: { profileId, ownerId: 'sam', groupId: ids.groupId, epoch: 'login',
      lifetime: epoch.signal, methods: publicationMethods, call: native },
    source: { verified: async () => ({
      lifetime: grant.signal, expires, snapshot, confirmations: [], signed: { ...signed, profileId, isolatedProfileId }
    }) },
    tools: { profileId, groupId: ids.groupId, isolatedProfileId, lifetime: epoch.signal,
      bindings, active: () => true, approvals: [{ pin, calendar: resource, providerCalendarId: 'calendar' }]
    } as unknown as DelegationScope['tools']
  }
  const wakes = new DelegationWakes(profileId)
  const take = vi.fn(async () => structuredClone(envelope))
  const offer = { ownerTools: true, rights: true, still: () => true }
  const identity = { profileId, groupId: ids.groupId, nativeProfile: 'native', owner: 'sam',
    memberId: 'sam', stay: 'stay', epoch: 'login' }
  const owner = { ...scope.publication, now: Date.now, actor: { memberId: 'sam', stay: 'stay' } }
  const worker = {
    profileId, delegationWakes: wakes, permissionSession: async () => offer,
    calendarWork: vi.fn(() => scope.tools), publicationSession: async () => scope.publication
  } as unknown as Parameters<typeof bindCalendarWorker>[0]
  const run = async () => {
    let done!: () => void
    const finished = new Promise<void>(resolve => { done = resolve })
    const unbind = bindCalendarWorker(worker, async (_, _group, _request, signal) => {
      signal.addEventListener('abort', done, { once: true })
      return { ...scope, current: id => scope.current(id), identity, owner, bindings, selection: { calendar: resource, pin } }
    })
    envelope.wakeId = (take.mock.calls.length + 1).toString(16).padStart(32, '0')
    expect(wakes.accept({ ev: 'groups.wake', ...ids, wakeId: envelope.wakeId }, take, () => true)).toBe(true)
    await finished
    unbind()
  }
  return { scope, grant, run, provision, native, dispatch, commits, oneShot, close, take, envelope, offer, owner, worker,
    before(fn: () => void) { beforeDispatch = fn } }
}

it.each(['offer', 'stay'])('leaves the wake untouched after changing %s', async reason => {
  const f = setup()
  if (reason === 'offer') f.offer.ownerTools = false
  else f.owner.actor.stay = 'new'
  await f.run()
  expect(f.worker.calendarWork).not.toHaveBeenCalled()
  expect(f.take).not.toHaveBeenCalled()
  expect(f.dispatch).not.toHaveBeenCalled()
})

it('recovers a failed sealed publication from the owner journal without repeating the effect', async () => {
  const f = setup()
  await f.run()
  expect(f.commits).toEqual([])
  expect(f.dispatch).toHaveBeenCalledTimes(1)
  await f.run()
  expect(f.dispatch).toHaveBeenCalledTimes(1)
  expect(f.commits).toMatchObject([{ kind: 'result', data: { eventId: 'created' } }])
  expect(JSON.stringify(f.commits)).not.toContain('private')
  expect(f.oneShot).not.toHaveBeenCalled()
  expect(f.close).toHaveBeenCalledTimes(2)
})

it.each(['step', 'reader', 'selection', 'input', 'earlier expiry', 'later expiry', 'policy', 'confirmation', 'clock'])('rejects changed %s before provisioning', async field => {
  const f = setup()
  if (field === 'policy') f.envelope.snapshot.state.rightsVersion = 'other'
  if (field === 'confirmation') f.envelope.confirmations.push({})
  if (field === 'clock') f.envelope.snapshot.state.now--
  if (field === 'earlier expiry') f.envelope.expires -= 1000
  if (field === 'later expiry') f.envelope.expires += 1000
  if (field === 'step') f.envelope.signed.fence.step = 'next'
  if (field === 'reader') f.envelope.signed.fence.route.readers.push('kim')
  if (field === 'selection') f.envelope.selection.digest = 'e'.repeat(64)
  if (field === 'input') f.envelope.signed.call.input.title = 'changed'
  await f.run()
  expect(f.take).toHaveBeenCalledOnce()
  expect(f.provision).not.toHaveBeenCalled()
  expect(f.native).not.toHaveBeenCalled()
})

it('never consumes a claim for a different owner session', async () => {
  const f = setup()
  f.scope.publication.ownerId = 'someone-else'
  await f.run()
  expect(f.take).not.toHaveBeenCalled()
  expect(f.provision).not.toHaveBeenCalled()
})

it('rejects stale rights before connecting the isolated manager', async () => {
  const f = setup()
  const snapshot = await f.scope.work.current(ids.requestId)
  snapshot.state.rightsVersion = 'r2'
  await f.run()
  expect(f.take).toHaveBeenCalledOnce()
  expect(f.provision).not.toHaveBeenCalled()
  expect(f.native).not.toHaveBeenCalled()
})

it('disposes a manager that finishes starting after revocation', async () => {
  const f = setup()
  const start = f.provision.getMockImplementation()!
  f.provision.mockImplementationOnce(async scope => {
    const manager = await start(scope)
    f.grant.abort()
    expect(scope.lifetime.aborted).toBe(true)
    return manager
  })
  await f.run()
  expect(f.close).toHaveBeenCalledOnce()
  expect(f.native).not.toHaveBeenCalled()
  expect(f.dispatch).not.toHaveBeenCalled()
})

it.each(['revoked', 'owner', 'consent'])('stops at final dispatch on a changed grant or login (%s)', async reason => {
  const f = setup()
  f.before(() => {
    if (reason === 'revoked') f.grant.abort()
    else if (reason === 'consent') f.scope.current = () => false
    else f.scope.publication.epoch = 'replacement'
  })
  await f.run()
  expect(f.provision).toHaveBeenCalledOnce()
  expect(f.dispatch).not.toHaveBeenCalled()
  expect(f.commits).toEqual([])
  expect(f.close).toHaveBeenCalledOnce()
})
