import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { digest } from '../../../src/mms/groups/abilities/inputs'
import {
  nativePublication,
  publicationMethods
} from '../../../src/mms/groups/runtime/nativePublication'
import { publication } from '../../../src/mms/groups/abilities/publication'

const groupId = '1'.repeat(32)
const channelId = '2'.repeat(32)
const offer = [
  'groups.features',
  'groups.private.channels',
  'groups.private.status',
  'groups.private.preview',
  'groups.private.list',
  'groups.private.open',
  'groups.private.history',
  'groups.private.start',
  'groups.private.send',
  'groups.private.people',
  ...publicationMethods
]
const fence = {
  group: groupId,
  requestId: 'request',
  step: 'step',
  audienceVersion: 1,
  rightsVersion: 'r',
  sourceVersion: 's',
  route: {
    do: 'go' as const,
    place: channelId,
    readers: ['3'.repeat(32)],
    botIds: ['4'.repeat(32)]
  }
}
const message = {
  kind: 'answer' as const,
  result: {
    text: 'answer',
    item: {
      id: fence.requestId,
      group: groupId,
      place: channelId,
      readers: fence.route.readers,
      from: []
    }
  }
}
const opId = digest(['group-ability', groupId, 'request', 'step', 'answer'])
const commit = {
  opId,
  legacyOpId: digest(['group-ability', groupId, 'request', 'step', 'reply']),
  fence,
  message,
  commitment: digest({ fence, message })
}
const signal = new AbortController().signal
const services: GroupService[] = []
const lost = Symbol('lost')
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()))
})

function setup(caps = offer) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new Writable({
      write(bytes: Buffer, _, done) {
        const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
        done()
        queueMicrotask(() => {
          const result = reply(op, input)
          receive(result === lost ? { re: id, error: 'unavailable' } : { re: id, result })
        })
      }
    }),
    kill() {
      return child.emit('close')
    }
  })
  function receive(value: unknown) {
    child.stdout.emit('data', Buffer.from(jsonFrame(value)))
  }
  const state = {
    features: { methods: offer } as unknown,
    ack: { groupId, channels: [{ channelId, head: '1' }], revision: '7', watchId: '1' },
    operation: (_op: string, _input: unknown): unknown => 'absent'
  }
  const reply = vi.fn((op: string, input: unknown): unknown => {
    if (op === 'hello')
      return { version: 2, capabilities: [...GROUP_CHAT_METHODS, 'groups.watch', ...caps] }
    if (op === 'groups.watch') return state.ack
    if (op === 'groups.features') return state.features
    return state.operation(op, input)
  })
  const groups = new GroupService('profile', 'home', vi.fn(), () => child)
  services.push(groups)
  const watch = () => groups.watch({ groupId, channelIds: [channelId] }, 'window', vi.fn())
  return { groups, watch, state, receive, reply }
}

it('requires a tagged live watch and all desktop hello capabilities without advertising them to windows', async () => {
  const { groups, watch, reply } = setup(offer.filter((m) => m !== 'groups.owner.journal.read'))
  expect(await groups.publicationSession(groupId)).toBeUndefined()
  await watch()
  expect(await groups.publicationSession(groupId)).toBeUndefined()
  expect(reply.mock.calls.map(([op]) => op)).not.toContain('groups.features')
  const legacy = setup()
  Object.assign(legacy.state, { ack: { groupId, channels: [{ channelId, head: '1' }] } })
  await legacy.watch()
  expect(await legacy.groups.publicationSession(groupId)).toBeUndefined()
  expect((await legacy.groups.capabilities()).filter((m) => m.startsWith('groups.owner.'))).toEqual(
    []
  )
})

it.each([
  { methods: offer.slice(0, -1) },
  { methods: offer, groupId: channelId },
  { methods: offer, partial: true },
  { methods: [...offer, offer[0]] }
])(
  'withdraws earlier offers after an incomplete or mismatched Group response %#',
  async (features) => {
    const { groups, watch, state } = setup()
    await watch()
    const active = await groups.publicationSession(groupId)
    state.features = features
    expect(await groups.publicationSession(groupId)).toBeUndefined()
    expect(active?.lifetime.aborted).toBe(true)
    state.features = { methods: offer }
    expect((await groups.publicationSession(groupId))?.lifetime.aborted).toBe(false)
  }
)

it('passes the native sentinels and journal confirmations through the desktop adapter', async () => {
  const { groups, watch, state } = setup()
  await watch()
  const session = await groups.publicationSession(groupId)
  const { journal, transport } = nativePublication(fence, session!)
  const id = digest(['group-action', groupId, 'request'])
  state.operation = (op) => (op.endsWith('read') ? {} : { accepted: true })
  expect(await journal.read(id)).toBeUndefined()
  expect(await journal.append(id, undefined, { attempt: 'one', digest: digest('action') })).toBe(
    true
  )
  for (const value of ['unknown', 'absent']) {
    state.operation = () => value
    expect(await transport.lookup(groupId, opId)).toBe(value)
  }
  state.operation = () => 'stale'
  expect(await transport.commit(commit)).toBe('stale')
})

it('recovers a lost sealed publication through the original operation without resending', async () => {
  const { groups, watch, state } = setup()
  await watch()
  const session = (await groups.publicationSession(groupId))!
  const { transport } = nativePublication(fence, session)
  let writes = 0
  state.operation = (op, input) => {
    if (op === 'groups.owner.publication.commit') {
      writes++
      return lost
    }
    return writes && (input as { opId: string }).opId === opId
      ? { opId, commitment: commit.commitment }
      : 'absent'
  }
  await publication(transport, () => {}).publish(fence, message.result)
  expect(writes).toBe(1)
})

it('keeps an older watch end separate and cancels a queued write on the current revision', async () => {
  const { groups, watch, state, receive, reply } = setup()
  await watch()
  const session = (await groups.publicationSession(groupId))!
  receive({ ev: 'groups.changed', groupId, reason: 'ended', watchId: '99', error: 'access_denied' })
  expect(session.lifetime.aborted).toBe(false)
  state.operation = () => {
    receive({ ev: 'groups.changed', groupId, reason: 'revision', watchId: '1', revision: '8' })
    return 'absent'
  }
  const lookup = session.call('groups.owner.publication.lookup', { groupId, opId }, signal)
  const write = session.call('groups.owner.publication.commit', commit, signal)
  expect((await Promise.allSettled([lookup, write])).map((r) => r.status)).toEqual([
    'rejected',
    'rejected'
  ])
  expect(reply.mock.calls.map(([op]) => op)).not.toContain('groups.owner.publication.commit')
})

it('rejects cross-Group, changed-step and unrelated operations before they reach the client', async () => {
  const { groups, watch, reply } = setup()
  await watch()
  const session = (await groups.publicationSession(groupId))!
  reply.mockClear()
  await expect(
    session.call('groups.owner.publication.lookup', { groupId: channelId, opId }, signal)
  ).rejects.toThrow()
  await expect(
    session.call(
      'groups.owner.publication.commit',
      { ...commit, fence: { ...fence, step: 'different' } },
      signal
    )
  ).rejects.toThrow()
  await expect(session.call('groups.send', { groupId }, signal)).rejects.toThrow()
  expect(reply).not.toHaveBeenCalled()
})

it('drops a late journal acknowledgement and revokes the publisher on a rights change', async () => {
  const { groups, watch, state, receive } = setup()
  await watch()
  const session = (await groups.publicationSession(groupId))!
  state.operation = () => {
    receive({ ev: 'groups.changed', reason: 'permissions', what: 'rights', groupId, watchId: '1' })
    return { accepted: true }
  }
  const { journal } = nativePublication(fence, session)
  await expect(
    journal.append(digest(['group-action', groupId, 'request']), undefined, {
      attempt: 'one',
      digest: digest('action')
    })
  ).rejects.toThrow()
  expect(session.lifetime.aborted).toBe(true)
})

it('never transfers a session to a new profile generation, a closed window, or a cancelled worker', async () => {
  const { groups, watch, reply } = setup()
  let generation = 1
  groups.setPassBroker(undefined, undefined, () => generation)
  await watch()
  const controller = new AbortController()
  const first = (await groups.publicationSession(groupId, controller.signal))!
  const second = (await groups.publicationSession(groupId))!
  controller.abort()
  expect(first.lifetime.aborted).toBe(true)
  expect(second.lifetime.aborted).toBe(false)
  generation++
  reply.mockClear()
  await expect(
    second.call('groups.owner.publication.lookup', { groupId, opId }, signal)
  ).rejects.toThrow()
  expect(reply).not.toHaveBeenCalled()
  const third = (await groups.publicationSession(groupId))!
  groups.forget('window')
  expect(third.lifetime.aborted).toBe(true)
})
