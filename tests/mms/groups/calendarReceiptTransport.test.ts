import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { digest } from '../../../src/mms/groups/abilities/inputs'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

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
              groupId, channels: [{ channelId, head: '1' }], revision: '7', watchId: '1'
            })
            case 'groups.features': return reply({ methods: offered, private: true, ownerTools: true })
            case owner: return reply(identity)
            case supply: return reply({})
            case wake: return reply({ groupId, requestId })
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

it.each(['access_denied', 'pass_required'])('never renews or repeats a refused receipt (%s)', async code => {
  const { open, frames, state, broker, challenge } = await hosted()
  const session = (await open())!
  state.refuse = op => op === record ? (code === 'pass_required' ? challenge() : code) : undefined
  await expect(session.call(record, input, signal)).rejects.toMatchObject({ code })
  expect(session.lifetime.aborted).toBe(true)
  await expect(session.call(record, input, signal)).rejects.toThrow()
  expect(broker).toHaveBeenCalledTimes(1)
  expect(frames.filter(f => f.op === record)).toEqual([{ op: record, input }])
})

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
