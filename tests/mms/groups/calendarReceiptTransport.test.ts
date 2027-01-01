import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { revisionFromValue } from '../../../src/mms/integrations/revision'
import type { AbilityPorts } from '../../../src/mms/groups/runtime/abilities'
import type { CalendarSettingsScope } from '../../../src/mms/groups/runtime/calendarSettings'
import { digest } from '../../../src/mms/groups/abilities/inputs'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

// The wake resolver needs a live owner binding, but no provider or credential storage.
vi.mock('../../../src/mms/groups/runtime/calendarSettings', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/mms/groups/runtime/calendarSettings')>(),
  calendarSettings: () => ({ signIn: {}, close() {} })
}))

const groupId = '1'.repeat(32)
const channelId = '2'.repeat(32)
const requestId = '3'.repeat(32)
const memberId = '4'.repeat(32)
const botId = '5'.repeat(32)
const record = 'groups.owner.receipts.record'
const wake = 'groups.wake.verified'
const owner = 'groups.owner.session'
const supply = 'groups.pass.supply'
const worker = [record, wake, 'groups.wake.open', 'groups.wake.take']
const methods = [
  'groups.features', 'groups.rights.read', 'groups.owner.tools.observe',
  'groups.personal.list', 'groups.personal.add', 'groups.personal.status',
  'groups.private.channels', 'groups.private.list', 'groups.private.start',
  'groups.private.open', 'groups.private.history', 'groups.private.send',
  'groups.private.people', 'groups.private.preview', 'groups.private.status',
  ...worker
]
const capabilities = [
  ...GROUP_CHAT_METHODS, 'groups.watch', owner, supply,
  'groups.owner.publication.lookup', 'groups.owner.publication.commit',
  'groups.owner.receipts', 'groups.owner.current', 'groups.owner.verified',
  'groups.rights.answer', 'groups.bots.reply.checked', ...methods
]
const receipt = {
  group: groupId, requestId, step: requestId, asker: memberId, botIds: [botId],
  ability: 'free_busy', result: 'read', rightsVersion: 'r', sourceVersion: 's', audienceVersion: 4
}
const opId = digest(['group-ability-receipt-v1', receipt])
const input = { groupId, opId, receipt }
const stored = {
  id: createHash('sha256').update(opId).digest('hex').slice(0, 32),
  at: 1000, position: 7, botId, botOwner: memberId, groupOwner: memberId, place: channelId,
  readers: [memberId], visibility: 'conversation', askerId: memberId, receipt
}
const signal = new AbortController().signal
const services: GroupService[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()))
})

// Only the child is synthetic. Run the real hello, watch, feature negotiation,
// owner authentication and serialized frame queue, including reauthentication.
async function setup(caps = capabilities, offered = methods) {
  const identity = {
    groupId, profileId: '6'.repeat(32), ownerId: '7'.repeat(64), epoch: '8'.repeat(64),
    actor: { memberId, stay: memberId }
  }
  const frames: { op: string; input: unknown }[] = []
  const state = {
    beforeReply: (_op: string) => {},
    refuse: (_op: string): string | undefined => undefined
  }
  function receive(value: unknown) {
    child.stdout.emit('data', Buffer.from(jsonFrame(value)))
  }
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new Writable({
      write(bytes: Buffer, _, done) {
        const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
        frames.push({ op, input })
        done()
        // Let all calls awaiting the preceding frame reach the queue before
        // the next native response. No timer or polling determines the race.
        setImmediate(() => {
          state.beforeReply(op)
          const error = state.refuse(op)
          if (error) return receive({ re: id, error })
          const reply = (result: unknown) => receive({ re: id, result })
          switch (op) {
            case 'hello': return reply({ version: 2, capabilities: caps })
            case 'groups.watch': return reply({
              groupId, channels: [{ channelId, place: 'p', head: '1' }], revision: '7', watchId: '1'
            })
            case 'groups.features': return reply({ methods: offered, private: true, ownerTools: true })
            case owner: return reply(identity)
            case supply: return reply({})
            case wake: return reply({ groupId, requestId })
            case 'groups.wake.open': return reply({ data: {}, item: {} })
            case 'groups.wake.take': return receive({ re: id, error: 'not_available' })
            case record: return reply(stored)
            default: receive({ re: id, error: 'unavailable' })
          }
        })
      }
    }),
    kill() { return child.emit('close') }
  })
  const groups = new GroupService('desktop', 'home', vi.fn(), () => child)
  services.push(groups)
  groups.setPersonalProfile({
    chat: { list: () => ({ bots: [] }) },
    choices: async () => ({ skills: [], calendars: [], enabled: ['answer'] })
  })
  await groups.watch({ groupId, channelIds: [channelId] }, 'window', vi.fn())
  const open = () => groups.calendarSession(groupId, signal)
  return { groups, open, state, identity, frames, receive }
}

// Model the existing Plus pass exchange. Only the Group's own feature reply
// can offer worker operations, independently of the pipe and member pass.
async function hosted(offered = methods) {
  const fixture = await setup(capabilities, offered)
  const { groups, state, receive } = fixture
  const spaceId = 'a'.repeat(32)
  const needed = { purpose: 'open', groupId, spaceId, devicePublicKey: '04' + 'c'.repeat(128) }
  const link = { generation: 1, supplied: false }
  const broker = vi.fn(async () => {
    await groups.managed(supply, {
      spaceId, purpose: 'open', origin: 'https://node.example',
      serverKey: '04' + '2'.repeat(128), pass: 'aa', expires: Date.now() + 60_000
    })
    link.supplied = true
  })
  groups.setPassBroker(broker, undefined, () => link.generation)
  function challenge() {
    receive({ ev: 'pass.needed', ...needed })
    return 'pass_required'
  }
  state.refuse = op => op === owner && !link.supplied ? challenge() : undefined
  return { ...fixture, broker, needed, challenge, link }
}

it('sends only a Group-bound receipt through a verified native owner session', async () => {
  const { open, frames, identity } = await setup()
  const session = (await open())!
  expect(session).toMatchObject({
    profileId: 'desktop', nativeProfile: identity.profileId, ownerId: identity.ownerId,
    epoch: identity.epoch, actor: identity.actor, groupId
  })
  for (const bad of [{ ...input, groupId: channelId }, { ...input, opId: 'short' },
    { ...input, receipt: { ...receipt, group: channelId } }, { ...input, token: 'extra' }]) {
    await expect(session.call(record, bad, signal)).rejects.toMatchObject({ code: 'access_denied' })
  }
  const sent = structuredClone(input)
  const result = session.call(record, sent, signal)
  sent.receipt.group = channelId
  await expect(result).resolves.toEqual(stored)
  expect(frames.filter(f => f.op === record)).toEqual([{ op: record, input }])
})

it('requires private operations at hello and on the Group offer, and the owner session at hello', async () => {
  for (const missing of ['groups.private.status', 'groups.owner.session']) {
    const { open } = await setup(capabilities.filter(op => op !== missing))
    await expect(open()).resolves.toBeUndefined()
  }
  const { open } = await setup(capabilities, methods.filter(op => op !== 'groups.private.people'))
  await expect(open()).resolves.toBeUndefined()
})

it('never writes a receipt absent from native hello even with an otherwise usable owner offer', async () => {
  const { open, frames } = await setup(capabilities.filter(op => op !== record))
  await expect(open()).resolves.toBeUndefined()
  expect(frames.some(f => f.op === record)).toBe(false)
})

it.each([...worker, 'groups.owner.tools.observe', 'groups.rights.read'])(
  'keeps a full hello closed when this Group omits %s', async missing => {
    const { open, frames, broker } = await hosted(methods.filter(op => op !== missing))
    await expect(open()).resolves.toBeUndefined()
    expect(frames).toContainEqual({ op: 'groups.features', input: { groupId } })
    expect(frames.filter(f => f.op === owner || worker.includes(f.op))).toEqual([])
    expect(broker).not.toHaveBeenCalled()
  }
)

it('renews a Plus owner read and verifies the owner around a single offered receipt', async () => {
  const { open, frames, broker, needed, identity } = await hosted()
  const session = (await open())!
  expect(session).toMatchObject({
    nativeProfile: identity.profileId, ownerId: identity.ownerId, actor: identity.actor, epoch: identity.epoch
  })
  await expect(session.call(record, input, signal)).resolves.toEqual(stored)
  expect(broker).toHaveBeenCalledExactlyOnceWith([needed])
  const read = { op: owner, input: { groupId } }
  expect(frames.filter(f => [owner, supply, record].includes(f.op))).toEqual([
    read, { op: supply, input: expect.objectContaining({ spaceId: needed.spaceId, purpose: 'open' }) },
    read, read, { op: record, input }, read
  ])
})

it('cannot substitute a supplied member pass for an authenticated owner', async () => {
  const { open, frames, state, link, challenge } = await hosted()
  state.refuse = op => {
    if (op === owner) return link.supplied ? 'access_denied' : challenge()
    return undefined
  }
  await expect(open()).rejects.toMatchObject({ code: 'access_denied' })
  expect(frames.filter(f => [owner, supply, record].includes(f.op)).map(f => f.op)).toEqual([owner, supply, owner])
})

it('discards a successful receipt accompanied by a new pass demand', async () => {
  const { open, frames, state, broker, challenge } = await hosted()
  const session = (await open())!
  state.beforeReply = op => {
    if (op === record) challenge()
  }
  await expect(session.call(record, input, signal)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(session.lifetime.aborted).toBe(true)
  expect(broker).toHaveBeenCalledTimes(1)
  expect(frames.filter(f => f.op === record)).toEqual([{ op: record, input }])
})

it.each(['access_denied', 'not_available', 'cannot_check', 'uncertain', 'pass_expired'])('never repeats a receipt without pre-write proof (%s)', async code => {
  const { open, frames, state, broker, challenge } = await hosted()
  const session = (await open())!
  state.refuse = op => {
    if (op !== record) return undefined
    challenge()
    return code
  }
  await expect(session.call(record, input, signal)).rejects.toMatchObject({ code })
  expect(session.lifetime.aborted).toBe(true)
  await expect(session.call(record, input, signal)).rejects.toThrow()
  expect(broker).toHaveBeenCalledTimes(1)
  expect(frames.filter(f => f.op === record)).toEqual([{ op: record, input }])
})

it.each([
  { op: record, payload: input, result: stored },
  { op: wake, payload: { groupId, requestId }, result: { groupId, requestId } },
  { op: 'groups.wake.open', payload: { groupId, requestId, fence: { group: groupId, requestId, step: 'b'.repeat(64) } },
    result: { data: {}, item: {} } }
])('renews a pre-write $op challenge once with the captured input', async ({ op, payload, result }) => {
  const { open, frames, state, broker, challenge, needed } = await hosted()
  const session = (await open())!
  broker.mockClear()
  frames.length = 0
  const sent = structuredClone(payload)
  state.refuse = method => {
    if (method !== op || broker.mock.calls.length) return undefined
    sent.groupId = channelId
    return challenge()
  }
  await expect(session.call(op, sent, signal)).resolves.toEqual(result)
  expect(broker).toHaveBeenCalledExactlyOnceWith([needed])
  expect(frames.map(f => f.op)).toEqual([owner, op, supply, 'groups.features', owner, op, owner])
  expect(frames.filter(f => f.op === op).map(f => f.input)).toEqual([payload, payload])
})

it('retries only the original wake handle and stops on not_available', async () => {
  const { groups, state, frames, receive, identity, broker, challenge } = await hosted()
  const key = revisionFromValue({
    profileId: 'desktop', groupId, nativeProfile: identity.profileId, owner: identity.ownerId,
    epoch: identity.epoch, memberId, stay: memberId
  })
  const bound = groups.bindCalendarOwner({
    profileId: 'desktop', groupId, ownerId: identity.ownerId, isolatedProfileId: 'isolated',
    lifetime: signal, active: () => true
  } as unknown as CalendarSettingsScope, key)
  expect(bound).toBeDefined()
  const take = 'groups.wake.take'
  const wakeId = 'b'.repeat(32)
  state.refuse = op => op === take && !broker.mock.calls.length ? challenge() : undefined
  const ports = {
    profileId: 'desktop', groupId, lifetime: signal, active: () => true
  } as unknown as AbilityPorts
  await new Promise<void>(resolve => {
    groups.delegationWakes.bind(async () => ({
      ports, open: async () => undefined, close: async () => resolve()
    }))
    receive({ ev: 'groups.wake', groupId, requestId, wakeId })
  })
  expect(broker).toHaveBeenCalledTimes(1)
  expect(frames.filter(f => f.op === take).map(f => f.input)).toEqual([{ wakeId }, { wakeId }])
})

it.each(['missing', 'other Group', 'bot', 'mixed', 'repeated', 'rights', 'generation', 'stay', 'offer'])(
  'bounds receipt renewal when the challenge or authorization changes (%s)', async change => {
    const offered = [...methods]
    const { open, frames, state, broker, challenge, receive, needed, link, identity } = await hosted(offered)
    const session = (await open())!
    broker.mockClear()
    state.refuse = op => {
      if (op !== record) return undefined
      if (change === 'missing') return 'pass_required'
      if (change === 'other Group') receive({ ev: 'pass.needed', ...needed, groupId: channelId })
      else if (change === 'bot') receive({ ev: 'pass.needed', purpose: 'bot', groupId,
        spaceId: needed.spaceId, botKeyHash: 'a'.repeat(64), botPublicKey: needed.devicePublicKey })
      else {
        if (change === 'mixed') challenge()
        challenge()
      }
      return 'pass_required'
    }
    state.beforeReply = op => {
      if (op !== supply) return
      if (change === 'rights') receive({ ev: 'groups.changed', reason: 'permissions', what: 'rights', groupId, watchId: '1' })
      if (change === 'generation') link.generation++
      if (change === 'stay') identity.actor.stay = channelId
      if (change === 'offer') offered.splice(offered.indexOf(record), 1)
    }
    await expect(session.call(record, input, signal)).rejects.toThrow()
    expect(session.lifetime.aborted).toBe(true)
    expect(broker).toHaveBeenCalledTimes(['missing', 'other Group', 'bot', 'mixed'].includes(change) ? 0 : 1)
    expect(frames.filter(f => f.op === record)).toHaveLength(change === 'repeated' ? 2 : 1)
  }
)

it('leaves a lost acknowledgement for explicit same-opId recovery on a fresh owner session', async () => {
  const { open, frames, state } = await hosted()
  const session = (await open())!
  // The child accepted the write but could not confirm it on the live pipe.
  state.refuse = op => op === record ? 'unavailable' : undefined
  await expect(session.call(record, input, signal)).rejects.toMatchObject({ code: 'unavailable' })
  expect(session.lifetime.aborted).toBe(true)
  state.refuse = () => undefined
  const fresh = (await open())!
  expect(frames.filter(f => f.op === record)).toEqual([{ op: record, input }])
  await expect(fresh.call(record, structuredClone(input), signal)).resolves.toEqual(stored)
  expect(frames.filter(f => f.op === record).map(f => f.input)).toEqual([input, input])
})

it('withdraws the pending owner read when the linked account changes during pass supply', async () => {
  const { open, frames, state, link } = await hosted()
  state.beforeReply = op => {
    if (op === supply) link.generation++
  }
  await expect(open()).rejects.toThrow()
  expect(frames.filter(f => [owner, supply, record].includes(f.op)).map(f => f.op)).toEqual([owner, supply])
})

it.each(['link', 'owner'])('drops a late Plus receipt after %s replacement', async change => {
  const { open, frames, state, link, identity } = await hosted()
  const session = (await open())!
  state.beforeReply = op => {
    if (op !== record) return
    if (change === 'link') link.generation++
    else identity.ownerId = 'b'.repeat(64)
  }
  await expect(session.call(record, input, signal)).rejects.toThrow()
  expect(session.lifetime.aborted).toBe(true)
  await expect(session.call(record, input, signal)).rejects.toThrow()
  expect(frames.filter(f => f.op === record)).toEqual([{ op: record, input }])
})

it('withdraws the queued receipt when rights change before the wake reply', async () => {
  const { open, frames, state, receive } = await setup()
  const session = (await open())!
  state.beforeReply = op => {
    if (op === wake) receive({ ev: 'groups.changed', reason: 'permissions', what: 'rights', groupId, watchId: '1' })
  }
  const results = await Promise.allSettled([
    session.call(wake, { groupId, requestId }, signal),
    session.call(record, input, signal)
  ])
  expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
  expect(session.lifetime.aborted).toBe(true)
  expect(frames.filter(f => f.op === wake || f.op === record).map(f => f.op)).toEqual([wake])
})

it.each(['login', 'rights'])('discards a late acknowledgement after a %s change and requires a fresh session', async change => {
  const { open, frames, state, identity, receive } = await setup()
  const prior = (await open())!
  state.beforeReply = op => {
    if (op !== record) return
    if (change === 'login') identity.epoch = '9'.repeat(64)
    else receive({ ev: 'groups.changed', reason: 'permissions', what: 'rights', groupId, watchId: '1' })
  }
  await expect(prior.call(record, input, signal)).rejects.toThrow()
  expect(prior.lifetime.aborted).toBe(true)
  await expect(prior.call(record, input, signal)).rejects.toThrow()
  expect(frames.filter(f => f.op === record)).toHaveLength(1)
  state.beforeReply = () => {}
  const fresh = (await open())!
  expect(fresh.epoch).toBe(identity.epoch)
  await expect(fresh.call(record, input, signal)).resolves.toEqual(stored)
  expect(frames.filter(f => f.op === record).map(f => f.input)).toEqual([input, input])
})
