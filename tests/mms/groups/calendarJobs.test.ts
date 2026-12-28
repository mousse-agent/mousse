import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { fixture } from './abilities/fixture'
import { createCalendarJobs } from '../../../src/mms/groups/runtime/calendarJobs'
import { fenceFor } from '../../../src/mms/groups/abilities/execute'
import { digest } from '../../../src/mms/groups/abilities/inputs'
import { decide } from '../../../src/mms/groups/permissions/decision'
import { revisionFromValue } from '../../../src/mms/integrations/revision'

const profileId = 'desktop'
const groupId = 'a'.repeat(32)
const requestId = 'b'.repeat(32)
const isolatedProfileId = 'dedicated'
const resource = 'd'.repeat(64)

function stored(input: unknown) {
  const { opId, receipt } = input as { opId: string; receipt: { asker: string } }
  return { id: createHash('sha256').update(opId).digest('hex').slice(0, 32), receipt,
    botId: 'bot', botOwner: 'sam', groupOwner: 'ana', place: 'room', askerId: receipt.asker,
    readers: ['sam', 'pat'], visibility: 'conversation' }
}

function setup(receive = false) {
  const { snapshot } = fixture()
  const { state, request, localBot } = snapshot
  state.group = request.slip.group = request.read[0].group = groupId
  request.slip.id = requestId
  request.read[0].readers = ['pat', 'ana', 'sam']
  state.rights[2].scope = [resource]
  state.rights[2].alone = true
  delete state.abilities[2].external
  const call = { ability: 'create_event' as const, resource,
    input: { start: 1, end: 10, title: 'Meeting', invitees: [] } }
  const step = 'e'.repeat(64)
  const intent = { ability: call.ability, resource, input: digest(call) }
  const proof = { ...intent, by: 'pat', bot: localBot, request: requestId, audienceVersion: 1,
    rightsVersion: 'r1', sourceVersion: 's1', expires: 50100 }
  const confirmations = receive ? [] : [{ ...proof, do: 'act' as const, step, receivers: [] }]
  if (!receive) {
    request.slip.bot = 'origin'
    state.bots = [...state.bots, { ...state.bots[0], id: 'origin' }]
    state.places[0].bots = ['origin', localBot]
    state.abilities = [...state.abilities, { ...state.abilities[0], bot: 'origin' }]
    state.rights = [...state.rights, { ...state.rights[0], id: 'origin-answer', bot: 'origin' }]
    request.steps = [{ ...intent, kind: 'pass', id: step, previous: requestId, to: localBot,
      confirmed: [{ ...proof, do: 'pass', step: requestId, receivers: ['sam', 'ana'] }] }]
  }
  const route = decide(state, request, { do: 'act', ...intent, confirmed: confirmations })
  if (route.do !== 'go') throw new Error('Expected an authorized event')
  const fence = fenceFor(snapshot, route)
  const pin = { grantId: 'login', kind: call.ability, installationId: 'installation', profileId: isolatedProfileId,
    providerName: 'calendar_create', toolName: 'create', configRevision: 'revision',
    schemaDigest: 'input', outputDigest: 'output' }
  const selection = { installationId: pin.installationId, isolatedProfileId, resourceId: resource,
    digest: revisionFromValue(pin) }
  const signed = { kind: 'run', localBot, request, fence, call, invitees: [] }
  const projection = { groupId, requestId, signed, selection, snapshot, confirmations, expires: 50100 }
  const stop = new AbortController()
  const login = new AbortController()
  const actor = { memberId: 'sam', stay: 'sam' }
  const owner = { profileId, nativeProfile: 'native', ownerId: 'owner', groupId, epoch: 'epoch',
    lifetime: login.signal, actor, now: () => state.now,
    call: vi.fn(async (method: string, input: unknown): Promise<unknown> =>
      method === 'groups.owner.receipts.record' ? stored(input) : structuredClone(projection)) }
  const offer = { rights: true, ownerTools: true, still: () => true }
  const groups = {
    profileId,
    permissionSession: async () => offer,
    calendarSession: async () => owner,
    liveOwner: async () => ({ owner: 'owner', epoch: 'epoch', port: { ...actor, lifetime: login.signal } }),
    calendarPin: vi.fn(async () => ({ calendar: resource, pin }))
  }
  const resolve = createCalendarJobs(async () => ({ groups }))
  const job = () => resolve(profileId, groupId, requestId, stop.signal)
  return { job, groups, offer, owner, projection, pin, login, stop, fence }
}

it('uses only the authenticated step and the independently discovered matching grant', async () => {
  const { job, projection, pin, stop, fence } = setup()
  const resolved = await job()
  expect(resolved?.identity).toMatchObject({ profileId, groupId, nativeProfile: 'native', stay: 'sam' })
  const result = await resolved!.source.verified(profileId, groupId, requestId, stop.signal)
  expect(projection.snapshot.state.current).toBe(true)
  expect(result?.signed).toEqual({ ...projection.signed, profileId, isolatedProfileId })
  expect(resolved!.bindings.selected(fence, pin.kind, resource)).toEqual(pin)
  expect(resolved!.bindings.selected({ ...fence, step: 'other' }, pin.kind, resource)).toBeUndefined()
  expect(resolved!.bindings.selected(fence, pin.kind, 'other')).toBeUndefined()
  expect(() => resolved!.bindings.assertCurrent(fence, pin.kind, resource, { ...pin, grantId: 'other' })).toThrow()
  resolved!.bindings.pause(pin)
  expect(resolved!.current('owner')).toBe(false)
  expect(result?.lifetime.aborted).toBe(true)
})

it('never falls back to a wake or a signed route without verified policy state', async () => {
  const { owner, job, groups, projection } = setup()
  owner.call.mockResolvedValueOnce({ groupId, requestId, signed: projection.signed, selection: projection.selection })
  expect(await job()).toBeUndefined()
  expect(owner.call).toHaveBeenCalledWith('groups.wake.verified', { groupId, requestId }, expect.any(AbortSignal))
  expect(groups.calendarPin).not.toHaveBeenCalled()
})

it('accepts a signed free/busy pass without inventing action consent and stops after read revocation', async () => {
  const { groups, owner, projection, pin, stop } = setup()
  const { state, request } = projection.snapshot
  const [pass] = request.steps
  if (pass.kind !== 'pass') throw new Error('Missing test pass')
  const ability = 'free_busy' as const
  const call = { ability, resource, input: { start: 1, end: 10 } }
  const input = digest(call)
  state.rights[1].scope = [resource]
  request.steps = [{ ...pass, ability, input,
    confirmed: pass.confirmed!.map(proof => ({ ...proof, ability, input })) }]
  const busyPin = { ...pin, kind: ability, providerName: 'calendar_busy', toolName: 'busy' }
  const selection = { ...projection.selection, digest: revisionFromValue(busyPin) }
  const signed = { ...projection.signed, call }
  owner.call.mockImplementation(async () => structuredClone({ ...projection, signed, selection, confirmations: [] }))
  const resolve = createCalendarJobs(async () => ({
    groups: { ...groups, calendarPin: async () => ({ pin: busyPin, calendar: resource }) }
  }))
  const job = await resolve(profileId, groupId, requestId, stop.signal)
  const current = await job!.work.current(requestId)
  expect(job!.work.confirmations(current)).toEqual([])
  expect(job!.bindings.selected(signed.fence, ability, resource)).toEqual(busyPin)
  state.rights[1].scope = []
  await expect(job!.work.current(requestId)).rejects.toThrow()
  expect(job!.bindings.selected(signed.fence, ability, resource)).toBeUndefined()
})

it.each(['digest', 'installation', 'step'])('requires a complete native %s before pin lookup', async reason => {
  const { projection, job, groups } = setup()
  if (reason === 'digest') projection.selection.digest = 'partial'
  if (reason === 'installation') projection.selection.installationId = ' '
  if (reason === 'step') {
    projection.snapshot.request.steps[0].id = 'short'
    projection.signed.fence.step = 'short'
    projection.confirmations[0].step = 'short'
  }
  expect(await job()).toBeUndefined()
  expect(groups.calendarPin).not.toHaveBeenCalled()
})

it.each(['missing', 'duplicate', 'place', 'author', 'readers', 'broader', 'source'])(
  'rejects a partial signed question before tool discovery (%s)', async reason => {
    const { projection, job, groups } = setup()
    const { request } = projection.snapshot
    const [question] = request.read
    if (reason === 'missing') request.read = []
    if (reason === 'duplicate') request.read = [question, question]
    if (reason === 'place') delete question.place
    if (reason === 'author') question.wordsBy = 'sam'
    if (reason === 'readers') question.readers = 'everyone'
    if (reason === 'broader') question.readers = ['pat', 'ana', 'sam', 'kim']
    if (reason === 'source') question.from = [{ right: 'grant-create_event', ability: 'create_event', resource }]
    expect(await job()).toBeUndefined()
    expect(groups.calendarPin).not.toHaveBeenCalled()
  })

it.each(['absent', 'previous', 'resource', 'confirmation', 'expiry', 'step', 'steer'])(
  'rejects an incomplete native pass without reconstructing its %s proof', async reason => {
    const { projection, job, groups, fence } = setup()
    const { request } = projection.snapshot
    const [pass] = request.steps
    if (pass.kind !== 'pass') throw new Error('Missing test pass')
    if (reason === 'absent') {
      request.steps = []
      fence.step = requestId
    }
    if (reason === 'previous') pass.previous = 'c'.repeat(64)
    if (reason === 'resource') pass.resource = 'a'.repeat(64)
    if (reason === 'confirmation') delete pass.confirmed
    if (reason === 'expiry') pass.confirmed![0].expires--
    if (reason === 'step') fence.step = requestId
    if (reason === 'steer') {
      fence.step = 'f'.repeat(64)
      request.steps = [pass, { kind: 'steer', previous: pass.id, id: fence.step, by: 'pat' }]
    }
    expect(await job()).toBeUndefined()
    expect(groups.calendarPin).not.toHaveBeenCalled()
  })

it.each(['grant', 'clock', 'expires', 'confirmation', 'readers', 'step', 'selection'])(
  'retires the job if the post-wake projection changes (%s)', async reason => {
    const { job, projection, stop, pin, fence } = setup()
    const resolved = await job()
    const { state, request } = projection.snapshot
    if (reason === 'grant') state.rights[2].scope = []
    if (reason === 'clock') state.now--
    if (reason === 'expires') projection.expires--
    if (reason === 'confirmation') projection.confirmations[0].expires++
    if (reason === 'readers') request.read[0].readers = 'everyone'
    if (reason === 'step') request.steps[0].id = 'f'.repeat(64)
    if (reason === 'selection') projection.selection.digest = '0'.repeat(64)
    await expect(resolved!.source.verified(profileId, groupId, requestId, stop.signal)).rejects.toThrow()
    expect(resolved!.current('owner')).toBe(false)
    expect(resolved!.bindings.selected(fence, pin.kind, resource)).toBeUndefined()
  })

async function sealedReturn() {
  const { owner, job, projection, fence, stop, login } = setup(true)
  const data = { eventId: 'confirmed-event' }
  const { call, request } = projection.signed
  const { state } = projection.snapshot
  state.bots = [...state.bots, { id: 'target', owner: 'sam', operators: ['sam'], paused: false }]
  state.abilities = [...state.abilities, { ...state.abilities[2], bot: 'target' }]
  state.rights = [...state.rights, { ...state.rights[2], bot: 'target', id: 'target-calendar' }]
  const step = 'f'.repeat(64)
  const proof = { by: 'pat', request: requestId, bot: 'target', ability: call.ability, resource,
    input: digest(call), audienceVersion: 1, rightsVersion: 'r1', sourceVersion: 's1', expires: projection.expires }
  projection.confirmations = [{ ...proof, do: 'act', receivers: [], step }]
  const header = {
    call, content: digest(data),
    steps: [{ kind: 'pass', previous: requestId, id: step, to: 'target',
      confirmed: [{ ...proof, do: 'pass', step: requestId, receivers: ['sam', 'ana'] }],
      ability: call.ability, input: digest(call), resource }],
    item: { id: digest([requestId, 'target', call]), group: groupId, place: request.slip.place, readers: fence.route.readers,
      from: [{ right: 'target-calendar', ability: call.ability, resource }] }
  }
  const returned = { ...projection, signed: { ...projection.signed, kind: 'receive', header } }
  const open = vi.fn(async (): Promise<unknown> => ({ data, item: header.item }))
  owner.call.mockImplementation(async (op, input) => {
    if (op === 'groups.wake.verified') return structuredClone(returned)
    if (op === 'groups.owner.receipts.record') return stored(input)
    if (op === 'groups.wake.open' && digest(input) === digest({ groupId, requestId, fence })) return open()
    throw new Error('Unexpected owner call')
  })
  const resolved = await job()
  const result = await resolved!.source.verified(profileId, groupId, requestId, stop.signal)
  const response = result!.response!
  return { response, projection, header, fence, open, data, login, work: resolved!.work }
}

it('reuses the receipt intent after a lost reply and refuses mismatched acknowledgements', async () => {
  const { job, projection, fence, login, owner } = setup()
  const resolved = await job()
  const { work } = resolved!
  const receipt = {
    group: groupId, requestId, step: fence.step, asker: 'pat', botIds: ['origin', 'bot'],
    ability: 'create_event', result: 'done' as const, audienceVersion: 1, sourceVersion: 's1', rightsVersion: 'r1'
  }
  owner.call.mockRejectedValueOnce(new Error('lost'))
  await expect(work.record(receipt)).rejects.toThrow()
  const first = owner.call.mock.calls.at(-1)!
  expect(first[0]).toBe('groups.owner.receipts.record')
  await expect(work.record(receipt)).resolves.toBeUndefined()
  expect(owner.call.mock.calls.at(-1)![1]).toEqual(first[1])
  for (const mismatch of [{ id: 'wrong' }, { botId: 'origin' }, { botOwner: 'pat' }, { groupOwner: 'sam' },
    { place: 'elsewhere' }, { askerId: 'sam' }, { readers: ['sam'] }, { visibility: 'owner_only' }]) {
    owner.call.mockResolvedValueOnce({ ...stored(first[1]), ...mismatch })
    await expect(work.record(receipt)).rejects.toThrow()
  }
  owner.call.mockResolvedValueOnce({ ...stored(first[1]), readers: ['sam'], visibility: 'owner_only' })
  await expect(work.record(receipt)).resolves.toBeUndefined()
  expect(owner.call.mock.calls.at(-1)![1]).toEqual(first[1])
  expect(work.confirmations(projection.snapshot)).toEqual(projection.confirmations)
  expect(() => work.confirmations({ ...projection.snapshot, localBot: 'origin' })).toThrow()
  for (const change of [{ step: requestId }, { botIds: ['bot'] }, { asker: 'sam' },
    { sourceVersion: 'other' }, { title: 'private' }, { result: 'read' as const }]) {
    expect(() => work.record({ ...receipt, ...change })).toThrow()
  }
  login.abort()
  expect(() => work.record(receipt)).toThrow()
})

it('uses the passed step for the read receipt while opening on the original fence', async () => {
  const { work, header, fence, response, projection } = await sealedReturn()
  expect(response.verified(projection.snapshot)).toEqual(header)
  await response.open(fence)
  const receipt = {
    group: groupId, requestId, step: header.steps[0].id, asker: 'pat', botIds: ['bot', 'target'],
    ability: 'create_event', result: 'read' as const, audienceVersion: 1, sourceVersion: 's1', rightsVersion: 'r1'
  }
  await expect(work.record(receipt)).resolves.toBeUndefined()
  expect(() => work.record({ ...receipt, step: fence.step })).toThrow()
})

it.each(['source', 'pass', 'action', 'call'])('discards a changed return %s before opening', async reason => {
  const { response, projection, header, fence, open } = await sealedReturn()
  expect(response.verified(projection.snapshot)).toEqual(header)
  if (reason === 'source') header.item.from = []
  if (reason === 'pass') header.steps[0].confirmed = []
  if (reason === 'action') projection.confirmations[0].expires = 0
  if (reason === 'call') header.call.input.title = 'other'
  await expect(response.open(fence)).rejects.toThrow()
  expect(open).not.toHaveBeenCalled()
})

it('opens the verified sealed return once at its signed destination', async () => {
  const { response, projection, header, fence, open, data } = await sealedReturn()
  expect(response.verified({ ...projection.snapshot, localBot: 'other' })).toBeUndefined()
  await expect(response.open(fence)).rejects.toThrow()
  expect(response.verified(projection.snapshot)).toEqual(header)
  await expect(response.open({ ...fence, step: 'another' })).rejects.toThrow()
  expect(open).not.toHaveBeenCalled()
  await expect(response.open(fence)).resolves.toEqual(data)
  await expect(response.open(fence)).rejects.toThrow()
  expect(open).toHaveBeenCalledTimes(1)
})

it.each(['raw', 'source', 'content', 'extra', 'revoked', 'late'])('drops a %s sealed reply', async reason => {
  const { response, projection, header, fence, open, data, login } = await sealedReturn()
  expect(response.verified(projection.snapshot)).toEqual(header)
  open.mockImplementationOnce(async () => {
    const { item } = header
    if (reason === 'raw') return data
    if (reason === 'source') return { data, item: { ...item, from: [] } }
    if (reason === 'content') return { data: { eventId: 'different-event' }, item }
    if (reason === 'extra') return { data, item, private: true }
    if (reason === 'revoked') {
      projection.snapshot.state.rights = projection.snapshot.state.rights.filter(r => r.id !== 'target-calendar')
      return { data, item }
    }
    login.abort()
    return { data, item }
  })
  await expect(response.open(fence)).rejects.toThrow()
  expect(open).toHaveBeenCalledTimes(1)
})

it('does not discover a tool for an unverified, stale, cross-request or reassigned job', async () => {
  for (const change of [
    (s: ReturnType<typeof setup>) => { s.projection.snapshot.state.current = false },
    (s: ReturnType<typeof setup>) => { s.projection.snapshot.state.rights[2].scope = [] },
    (s: ReturnType<typeof setup>) => { s.projection.confirmations = [] },
    (s: ReturnType<typeof setup>) => { s.projection.snapshot.request.verified = false },
    (s: ReturnType<typeof setup>) => { s.projection.requestId = 'other' },
    (s: ReturnType<typeof setup>) => { s.projection.signed.fence.sourceVersion = 'changed' },
    (s: ReturnType<typeof setup>) => { s.projection.snapshot.state.bots[0].owner = 'kim' },
    (s: ReturnType<typeof setup>) => { s.projection.expires = s.owner.now() },
    (s: ReturnType<typeof setup>) => { s.offer.ownerTools = false }
  ]) {
    const s = setup()
    change(s)
    expect(await s.job()).toBeUndefined()
    expect(s.groups.calendarPin).not.toHaveBeenCalled()
  }
})

it('rejects a native lifetime longer than one day even if the attached confirmations last longer', async () => {
  const { projection, job, groups } = setup()
  const [pass] = projection.snapshot.request.steps
  if (pass.kind !== 'pass') throw new Error('Missing test pass')
  projection.expires = projection.snapshot.state.now + 86_400_001
  pass.confirmed![0].expires = projection.confirmations[0].expires = projection.expires
  expect(await job()).toBeUndefined()
  expect(groups.calendarPin).not.toHaveBeenCalled()
})

it('rechecks authority after discovery and never manufactures a replacement pin after login rotation', async () => {
  const { groups, job, pin, login } = setup()
  pin.grantId = 'changed'
  expect(await job()).toBeUndefined()
  pin.grantId = 'login'
  groups.calendarPin.mockImplementationOnce(async () => {
    login.abort()
    return { pin, calendar: resource }
  })
  expect(await job()).toBeUndefined()
})

it('can resolve a fresh wake after a lost lookup but does not reuse a changed step', async () => {
  const { job, owner, projection } = setup()
  owner.call.mockRejectedValueOnce(new Error('offline'))
  expect(await job()).toBeUndefined()
  const resolved = await job()
  expect(resolved?.current('owner')).toBe(true)
  projection.signed.call.input.title = 'Changed'
  await expect(resolved!.work.current(requestId)).rejects.toThrow()
  expect(resolved!.current('owner')).toBe(false)
})

it('drops a delayed reply on cancellation, epoch loss or expiry', async () => {
  for (const change of [
    (s: ReturnType<typeof setup>) => s.stop.abort(),
    (s: ReturnType<typeof setup>) => { s.owner.epoch = 'new' },
    (s: ReturnType<typeof setup>) => { s.projection.snapshot.state.now = s.projection.expires }
  ]) {
    const s = setup()
    const resolved = await s.job()
    s.owner.call.mockImplementationOnce(async () => {
      change(s)
      return structuredClone(s.projection)
    })
    await expect(resolved!.work.current(requestId)).rejects.toThrow()
    expect(resolved!.current('owner')).toBe(false)
  }
})
