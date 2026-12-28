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
const methods = [
  'groups.features', 'groups.rights.read', 'groups.owner.tools.observe',
  'groups.personal.list', 'groups.personal.add', 'groups.personal.status',
  'groups.private.channels', 'groups.private.list', 'groups.private.start',
  'groups.private.open', 'groups.private.history', 'groups.private.send',
  'groups.private.people', 'groups.private.preview', 'groups.private.status',
  record, wake, 'groups.wake.open', 'groups.wake.take'
]
const capabilities = [
  ...GROUP_CHAT_METHODS, 'groups.watch', 'groups.owner.session',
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
  const state = { beforeReply: (_op: string) => {} }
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
          const reply = (result: unknown) => receive({ re: id, result })
          switch (op) {
            case 'hello': return reply({ version: 2, capabilities: caps })
            case 'groups.watch': return reply({
              groupId, channels: [{ channelId, head: '1' }], revision: '7', watchId: '1'
            })
            case 'groups.features': return reply({ methods: offered, private: true, ownerTools: true })
            case 'groups.owner.session': return reply(identity)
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
  return { open, state, identity, frames, receive }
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
  const mixed = await setup(capabilities, methods.filter(op => op !== record))
  await expect(mixed.open()).resolves.toBeUndefined()
  expect(mixed.frames.some(f => f.op === record)).toBe(false)
  expect(frames.some(f => f.op === record)).toBe(false)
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
