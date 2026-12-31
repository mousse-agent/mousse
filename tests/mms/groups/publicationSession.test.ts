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
const uncertain = Symbol('uncertain')
const expired = Symbol('pass_expired')
const notOwned = Symbol('not_available')
const required = Symbol('pass_required')
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()))
})

function owner() {
  return {
    profileId: 'profile',
    groupId,
    ownerId: 'owner',
    epoch: 'login',
    actor: { memberId: 'member', stay: 'stay' },
    lifetime: new AbortController().signal,
    now: Date.now,
    call: async () => {
      throw new Error('unexpected owner call')
    }
  }
}

function setup(caps = offer) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new Writable({
      write(bytes: Buffer, _, done) {
        const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
        done()
        queueMicrotask(() => {
          const result = reply(op, input)
          if (result === required) return receive({ re: id, error: 'pass_required' })
          if (result === uncertain) return receive({ re: id, error: 'uncertain' })
          if (result === expired) return receive({ re: id, error: 'pass_expired' })
          if (result === notOwned) return receive({ re: id, error: 'not_available' })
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
    ack: { groupId, channels: [{ channelId, place: 'p', head: '1' }], revision: '7', watchId: '1' },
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

// Synthetic Plus connection. Only the current Group offer grants publication.
async function hosted(methods = offer) {
  const ownerMethods = ['groups.owner.requests', 'groups.owner.commit']
  const client = setup([...offer, ...ownerMethods, 'groups.hosted.sync', 'groups.owner.session'])
  const broker = vi.fn(async () => {})
  let generation = 7
  client.groups.setPassBroker(broker, () => true, () => generation)
  client.state.features = { methods: [...methods, ...ownerMethods], private: true }
  await client.watch()
  expect(client.reply).toHaveBeenCalledWith(
    'groups.watch',
    expect.objectContaining({ groupId })
  )
  return { ...client, broker, rotate: () => generation++ }
}

async function challenged(method: string) {
  const fixture = await hosted()
  const { state, groups, reply, receive } = fixture
  const identity = {
    groupId, profileId: '6'.repeat(32), ownerId: '7'.repeat(64), epoch: '8'.repeat(64),
    actor: { memberId: '9'.repeat(32), stay: '9'.repeat(32) }
  }
  const proof = { ...owner(), ...structuredClone(identity), profileId: 'profile' }
  const session = (await groups.publicationSession(groupId, proof))!
  reply.mockClear()
  const needed = { purpose: 'open', groupId, spaceId: 'a'.repeat(32) }
  let first = true
  state.operation = op => {
    if (op === 'groups.owner.session') return identity
    if (op !== method) return lost
    if (first) {
      first = false
      receive({ ev: 'pass.needed', ...needed })
      return required
    }
    if (op === 'groups.owner.journal.read') return {}
    if (op === 'groups.owner.journal.append') return { accepted: true }
    if (op === 'groups.owner.publication.lookup') return 'absent'
    return { opId, commitment: commit.commitment }
  }
  return { ...fixture, session, proof, identity, needed }
}

it('renews the publication offer only for the original authenticated owner', async () => {
  const { groups, state, receive, reply, broker } = await hosted()
  const proof = { ...owner(), ownerId: '7'.repeat(64), epoch: '8'.repeat(64),
    actor: { memberId: '9'.repeat(32), stay: '9'.repeat(32) } }
  const offered = state.features
  state.features = required
  state.operation = op => op === 'groups.owner.session'
    ? { groupId, profileId: '6'.repeat(32), ownerId: proof.ownerId, epoch: proof.epoch, actor: proof.actor }
    : lost
  reply.mockClear()
  reply.mockImplementationOnce(() => {
    receive({ ev: 'pass.needed', purpose: 'open', groupId, spaceId: 'a'.repeat(32) })
    return required
  })
  broker.mockImplementationOnce(async () => { state.features = offered })
  expect(await groups.publicationSession(groupId, proof)).toBeDefined()
  expect(broker).toHaveBeenCalledTimes(1)
  expect(reply.mock.calls.map(([op]) => op)).toEqual(['groups.features', 'groups.owner.session', 'groups.features'])
})

const journalId = digest(['group-action', groupId, fence.requestId])
it.each([
  { op: 'groups.owner.journal.read', input: { groupId, id: journalId }, result: {} },
  { op: 'groups.owner.journal.append', input: {
    groupId, id: journalId, next: { digest: digest('action'), attempt: 'hosted' }
  }, result: { accepted: true } },
  { op: 'groups.owner.publication.lookup', input: { groupId, opId }, result: 'absent' },
  { op: 'groups.owner.publication.commit', input: commit, result: { opId, commitment: commit.commitment } }
])('rechecks Group and actor before retrying the exact $op intent once', async ({ op, input, result }) => {
  const { session, needed, broker, reply } = await challenged(op)
  const original = structuredClone(input)
  broker.mockImplementationOnce(async () => { Object.assign(original, { opId: 'changed' }) })
  await expect(session.call(op, original, signal)).resolves.toEqual(result)
  expect(broker).toHaveBeenCalledExactlyOnceWith([needed])
  expect(reply.mock.calls).toEqual([
    [op, input], ['groups.features', { groupId }], ['groups.owner.session', { groupId }], [op, input]
  ])
})

it('does not renew again when the retried publication loses its acknowledgement', async () => {
  const op = 'groups.owner.publication.commit'
  const { session, state, broker, reply } = await challenged(op)
  const operation = state.operation
  broker.mockImplementationOnce(async () => {
    state.operation = (method, input) => method === op ? lost : operation(method, input)
  })
  await expect(session.call(op, commit, signal)).rejects.toThrow()
  expect(session.lifetime.aborted).toBe(false)
  expect(broker).toHaveBeenCalledTimes(1)
  expect(reply.mock.calls.filter(([key]) => key === op)).toEqual([[op, commit], [op, commit]])
  const receipt = { opId, commitment: commit.commitment }
  state.operation = method => method === 'groups.owner.publication.lookup' ? receipt : lost
  await expect(session.call('groups.owner.publication.lookup', { groupId, opId }, signal)).resolves.toEqual(receipt)
})

it.each(['link', 'actor', 'login', 'rights', 'broker', 'offer'])(
  'blocks a publication when %s changes during pre-write renewal', async change => {
    const op = 'groups.owner.publication.commit'
    const { session, broker, reply, rotate, identity, proof, receive, state } = await challenged(op)
    broker.mockImplementationOnce(async () => {
      if (change === 'link') rotate()
      if (change === 'actor') identity.actor.stay = channelId
      if (change === 'login') proof.epoch = 'another'
      if (change === 'rights') receive({ ev: 'groups.changed', reason: 'permissions', what: 'rights', groupId, watchId: '1' })
      if (change === 'broker') throw new Error('pass unavailable')
      if (change === 'offer') state.features = { methods: offer.filter(key => key !== op), private: true }
    })
    await expect(session.call(op, commit, signal)).rejects.toThrow()
    expect(session.lifetime.aborted).toBe(true)
    expect(broker).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls.filter(([key]) => key === op)).toEqual([[op, commit]])
  }
)

it('keeps hosted journal access separate from publication permission despite a full hello', async () => {
  const { groups, reply, broker } = await hosted(
    offer.filter((method) => !method.startsWith('groups.owner.publication.'))
  )
  reply.mockClear()
  expect(await groups.publicationSession(groupId, owner())).toBeUndefined()
  expect(reply.mock.calls).toEqual([['groups.features', { groupId }]])
  expect(broker).not.toHaveBeenCalled()
})

it('uses the current hosted offer for journal transitions and a single receipted publication', async () => {
  const { groups, state, reply, broker } = await hosted()
  const session = (await groups.publicationSession(groupId, owner()))!
  const { journal, transport } = nativePublication(fence, session)
  const id = digest(['group-action', groupId, fence.requestId])
  const pending = { digest: digest('action'), attempt: 'hosted' }
  const finished = { ...pending, eventId: 'event_1' }
  const receipt = { opId, commitment: commit.commitment }
  let record: unknown
  let published = false
  state.operation = (op, input) => {
    if (op === 'groups.owner.journal.read') return record ? { record } : {}
    if (op === 'groups.owner.journal.append') {
      record = (input as { next: unknown }).next
      return { accepted: true }
    }
    if (op === 'groups.owner.publication.commit') {
      published = true
      return receipt
    }
    return published ? receipt : 'absent'
  }
  reply.mockClear()
  expect(await journal.read(id)).toBeUndefined()
  expect(await journal.append(id, undefined, pending)).toBe(true)
  expect(await journal.append(id, pending, finished)).toBe(true)
  expect(await journal.read(id)).toEqual(finished)
  await publication(transport, () => {}).publish(fence, message.result)
  expect(await transport.lookup(groupId, opId)).toEqual(receipt)
  expect(reply.mock.calls).toEqual([
    ['groups.owner.journal.read', { groupId, id }],
    ['groups.owner.journal.append', { groupId, id, next: pending }],
    ['groups.owner.journal.append', { groupId, id, expected: pending, next: finished }],
    ['groups.owner.journal.read', { groupId, id }],
    ['groups.owner.publication.lookup', { groupId, opId }],
    ['groups.owner.publication.lookup', { groupId, opId: commit.legacyOpId }],
    ['groups.owner.publication.commit', commit],
    ['groups.owner.publication.lookup', { groupId, opId }]
  ])
  expect(broker).not.toHaveBeenCalled()
})

it.each(['rights revoked', 'link replaced', 'pass needed', 'pass expired', 'bot no longer owned'])(
  'rejects a hosted commit after dispatch when %s without renewal or replay',
  async (change) => {
    const { groups, state, receive, reply, rotate, broker } = await hosted()
    const session = (await groups.publicationSession(groupId, owner()))!
    const { transport } = nativePublication(fence, session)
    state.operation = (op) => {
      if (op !== 'groups.owner.publication.commit') return 'absent'
      if (change === 'bot no longer owned') return notOwned
      if (change === 'rights revoked') {
        receive({ ev: 'groups.changed', reason: 'permissions', what: 'rights', groupId, watchId: '1' })
      } else if (change === 'link replaced') {
        rotate()
      } else {
        receive({
          ev: 'pass.needed',
          purpose: 'open',
          groupId,
          spaceId: groupId,
          devicePublicKey: '04' + '11'.repeat(64)
        })
        if (change === 'pass expired') return expired
      }
      return { opId, commitment: commit.commitment }
    }
    reply.mockClear()
    await expect(publication(transport, () => {}).publish(fence, message.result)).rejects.toThrow()
    expect(session.lifetime.aborted).toBe(true)
    await expect(transport.lookup(groupId, opId)).rejects.toThrow()
    expect(reply.mock.calls.map(([op]) => op)).toEqual([
      'groups.owner.publication.lookup',
      'groups.owner.publication.lookup',
      'groups.owner.publication.commit'
    ])
    expect(broker).not.toHaveBeenCalled()
  }
)

it('leaves an uncertain hosted write unresolved until lookup confirms the original operation', async () => {
  const { groups, state, reply, broker } = await hosted()
  const session = (await groups.publicationSession(groupId, owner()))!
  const { transport } = nativePublication(fence, session)
  const receipt = { opId, commitment: commit.commitment }
  let written = false
  let visible = false
  state.operation = (op) => {
    if (op === 'groups.owner.publication.commit') {
      written = true
      return uncertain
    }
    if (!written) return 'absent'
    return visible ? receipt : 'unknown'
  }
  reply.mockClear()
  await expect(publication(transport, () => {}).publish(fence, message.result)).rejects.toThrow(
    'Unable to verify Group delivery'
  )
  expect(reply.mock.calls.at(-1)).toEqual(['groups.owner.publication.lookup', { groupId, opId }])
  visible = true
  expect(await transport.lookup(groupId, opId)).toEqual(receipt)
  expect(reply.mock.calls.slice(2)).toEqual([
    ['groups.owner.publication.commit', commit],
    ['groups.owner.publication.lookup', { groupId, opId }],
    ['groups.owner.publication.lookup', { groupId, opId }]
  ])
  expect(broker).not.toHaveBeenCalled()
})

it('does not request an offer without a verified owner for this profile and Group', async () => {
  const { groups, watch, reply } = setup()
  await watch()
  reply.mockClear()
  for (const proof of [
    undefined,
    { ...owner(), profileId: 'other' },
    { ...owner(), groupId: undefined },
    { ...owner(), groupId: channelId },
    { ...owner(), ownerId: '' },
    { ...owner(), epoch: '' },
    { ...owner(), actor: undefined },
    { ...owner(), actor: { memberId: ' ', stay: 'stay' } },
    { ...owner(), actor: { memberId: 'member', stay: ' ' } },
    { ...owner(), lifetime: AbortSignal.abort() }
  ])
    expect(await groups.publicationSession(groupId, proof)).toBeUndefined()
  expect(reply).not.toHaveBeenCalled()
})

it('binds the authenticated owner independently of the watch and ends with that login', async () => {
  const { groups, watch, reply } = setup()
  await watch()
  const login = new AbortController()
  const proof = { ...owner(), lifetime: login.signal }
  const session = (await groups.publicationSession(groupId, proof))!
  expect(session).toMatchObject({ profileId: 'profile', groupId, ownerId: 'owner', epoch: 'login' })
  login.abort()
  expect(session.lifetime.aborted).toBe(true)
  reply.mockClear()
  await expect(
    session.call('groups.owner.publication.lookup', { groupId, opId }, signal)
  ).rejects.toThrow()
  expect(reply).not.toHaveBeenCalled()
  expect((await groups.publicationSession(groupId, { ...owner(), epoch: 'again' }))?.epoch).toBe(
    'again'
  )
})

it.each(['ownerId', 'epoch', 'stay', 'lifetime'])(
  'rejects a late receipt after replacing %s',
  async (key) => {
    const { groups, watch, state } = setup()
    await watch()
    const proof = owner()
    const session = (await groups.publicationSession(groupId, proof))!
    state.operation = () => {
      if (key === 'stay') proof.actor.stay = 'another'
      else if (key === 'lifetime') proof.lifetime = new AbortController().signal
      else Object.assign(proof, { [key]: 'another' })
      return { opId, commitment: commit.commitment }
    }
    await expect(
      session.call('groups.owner.publication.lookup', { groupId, opId }, signal)
    ).rejects.toThrow()
    expect(session.lifetime.aborted).toBe(true)
  }
)

it('requires a tagged live watch and all desktop hello capabilities without advertising them to windows', async () => {
  const { groups, watch, reply } = setup(offer.filter((m) => m !== 'groups.owner.journal.read'))
  expect(await groups.publicationSession(groupId, owner())).toBeUndefined()
  await watch()
  expect(await groups.publicationSession(groupId, owner())).toBeUndefined()
  expect(reply.mock.calls.map(([op]) => op)).not.toContain('groups.features')
  const legacy = setup()
  Object.assign(legacy.state, { ack: { groupId, channels: [{ channelId, place: 'p', head: '1' }] } })
  await legacy.watch()
  expect(await legacy.groups.publicationSession(groupId, owner())).toBeUndefined()
  expect((await legacy.groups.capabilities()).filter((m) => m.startsWith('groups.owner.'))).toEqual(
    []
  )
})

it('accepts the native ownerTools flag without adding it to publication methods', async () => {
  const methods = [...offer, 'groups.owner.tools.observe']
  const { groups, watch, state } = setup(methods)
  await watch()
  state.features = { methods, ownerTools: true }
  const session = await groups.publicationSession(groupId, owner())
  expect(session?.methods).toEqual(publicationMethods)
})

it.each([
  { methods: offer, ownerTools: 'true' },
  { methods: offer.slice(0, -1) },
  { methods: offer, groupId: channelId },
  { methods: offer, partial: true },
  { methods: [...offer, offer[0]] }
])(
  'withdraws earlier offers after an incomplete or mismatched Group response %#',
  async (features) => {
    const { groups, watch, state } = setup()
    await watch()
    const active = await groups.publicationSession(groupId, owner())
    state.features = features
    expect(await groups.publicationSession(groupId, owner())).toBeUndefined()
    expect(active?.lifetime.aborted).toBe(true)
    state.features = { methods: offer }
    expect((await groups.publicationSession(groupId, owner()))?.lifetime.aborted).toBe(false)
  }
)

it('passes the native sentinels and journal confirmations through the desktop adapter', async () => {
  const { groups, watch, state } = setup()
  await watch()
  const session = await groups.publicationSession(groupId, owner())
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
  const session = (await groups.publicationSession(groupId, owner()))!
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
  const session = (await groups.publicationSession(groupId, owner()))!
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
  const session = (await groups.publicationSession(groupId, owner()))!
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
  const session = (await groups.publicationSession(groupId, owner()))!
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
  const first = (await groups.publicationSession(groupId, owner(), controller.signal))!
  const second = (await groups.publicationSession(groupId, owner()))!
  controller.abort()
  expect(first.lifetime.aborted).toBe(true)
  expect(second.lifetime.aborted).toBe(false)
  generation++
  reply.mockClear()
  await expect(
    second.call('groups.owner.publication.lookup', { groupId, opId }, signal)
  ).rejects.toThrow()
  expect(reply).not.toHaveBeenCalled()
  const third = (await groups.publicationSession(groupId, owner()))!
  groups.forget('window')
  expect(third.lifetime.aborted).toBe(true)
})
