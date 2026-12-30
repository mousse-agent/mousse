import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'

/**
 * What a person may do in a Group is asked by many parts of the app at once when it changes. A question that still waits its
 * turn is asked once for all of them, never with an answer older than their own would be.
 */
const groupId = 'a'.repeat(32)
const other = 'b'.repeat(32)
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

class Client extends EventEmitter {
  readonly sent: { id: number; op: string; input: Record<string, unknown> }[] = []
  readonly stdin = new Writable({ write: (bytes: Buffer, _encoding, done) => (this.sent.push(JSON.parse(bytes.subarray(5).toString())), done()) })
  readonly stdout = new PassThrough()
  readonly kill = vi.fn(() => this.emit('close'))
  /** Answers the one request the client has. */
  async reply(answer: { result: unknown } | { error: string }) {
    await flush()
    const request = this.sent.at(-1)!
    this.stdout.emit('data', Buffer.from(jsonFrame({ re: request.id, ...answer })))
    await flush()
  }
  asked = () => this.sent.filter(({ op }) => op === 'groups.features').map(({ input }) => input.groupId)
}

const reads = ['groups.bots.list', 'groups.bots.mentions'] as const
const changes = ['groups.rights.save', 'groups.hosted.sync', 'groups.personal.add', 'groups.personal.status'] as const

/** The client is busy with another request, so what is asked now waits. */
async function busy() {
  const client = new Client()
  const groups = new GroupService('p', 'home', vi.fn(), () => client)
  const ready = groups.capabilities()
  await client.reply({ result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, 'groups.features', ...reads, ...changes] } })
  await ready
  const before = groups.managed('groups.features', { groupId: other })
  await flush()
  const ask = (still: () => boolean = () => true) => groups.managed('groups.features', { groupId }, { still })
  return { client, groups, before, ask }
}
const offer = (...methods: string[]) => ({ result: { groupId, methods } })

it('is asked once for all who ask while it waits, and each gets an answer of its own', async () => {
  const { client, before, ask } = await busy()
  const all = [ask(), ask(), ask()]
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  await client.reply(offer('one'))
  const [a, b, c] = await Promise.all(all)
  expect(client.asked()).toEqual([other, groupId])
  expect([a, b, c]).toEqual([offer('one').result, offer('one').result, offer('one').result])
  expect(b).not.toBe(a)
})

it('is asked again by who asks once the client has it: that answer may be older than the question', async () => {
  const { client, before, ask } = await busy()
  const first = ask()
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  await flush()
  expect(client.asked()).toEqual([other, groupId])
  const second = ask()
  await client.reply(offer('before'))
  await client.reply(offer('after'))
  expect(await first).toMatchObject({ methods: ['before'] })
  expect(await second).toMatchObject({ methods: ['after'] })
})

it.each(changes)('is asked again after a change that waits in between: %s', async (change) => {
  const { client, groups, before, ask } = await busy()
  const first = ask()
  const between = groups.managed(change, { groupId })
  const after = ask()
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  await client.reply(offer('before'))
  await client.reply({ result: {} })
  await between
  await client.reply(offer('after'))
  expect(client.sent.slice(2).map(({ op }) => op)).toEqual(['groups.features', change, 'groups.features'])
  expect(await first).toMatchObject({ methods: ['before'] })
  expect(await after).toMatchObject({ methods: ['after'] })
})

it('is asked once with only reads in between', async () => {
  const { client, groups, before, ask } = await busy()
  const first = ask()
  const between = reads.map((op) => groups.managed(op, { groupId }))
  const after = ask()
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  await client.reply(offer('one'))
  expect(await Promise.all([first, after])).toEqual([offer('one').result, offer('one').result])
  for (const _ of reads) await client.reply({ result: {} })
  await Promise.all(between)
  expect(client.asked()).toEqual([other, groupId])
})

it('leaves the pass that a hosted Group needs to who asked first', async () => {
  const { client, groups, before, ask } = await busy()
  const broker = vi.fn(async () => undefined)
  groups.setPassBroker(broker)
  const first = ask()
  const second = ask()
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  await flush()
  client.stdout.emit('data', Buffer.from(jsonFrame({ ev: 'pass.needed', purpose: 'open', groupId, spaceId: 'd'.repeat(32) })))
  await client.reply({ error: 'pass_required' })
  await client.reply(offer('one'))
  await client.reply(offer('one'))
  expect(await Promise.all([first, second])).toEqual([offer('one').result, offer('one').result])
  expect(broker).toHaveBeenCalledTimes(1)
})

it('shares nothing between Groups', async () => {
  const { client, groups, before, ask } = await busy()
  const mine = ask()
  const theirs = groups.managed('groups.features', { groupId: 'c'.repeat(32) })
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  await client.reply(offer('mine'))
  await client.reply({ result: { groupId: 'c'.repeat(32), methods: ['theirs'] } })
  expect(await mine).toMatchObject({ methods: ['mine'] })
  expect(await theirs).toMatchObject({ methods: ['theirs'] })
})

it('gives nothing to who may not have it any more when it comes', async () => {
  const { client, before, ask } = await busy()
  let allowed = true
  const first = ask()
  const second = ask(() => allowed)
  void second.catch(() => undefined)
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  allowed = false
  await client.reply(offer('one'))
  expect(await first).toMatchObject({ methods: ['one'] })
  await expect(second).rejects.toMatchObject({ code: 'withdrawn' })
  expect(client.asked()).toEqual([other, groupId])
})

it.each(['taken back before it is asked', 'refused'])('asks for itself when the first one is %s', async (how) => {
  const { client, before, ask } = await busy()
  let allowed = true
  const first = ask(() => allowed)
  void first.catch(() => undefined)
  const second = ask()
  if (how === 'taken back before it is asked') allowed = false
  await client.reply({ result: { groupId: other, methods: [] } })
  await before
  if (how === 'refused') await client.reply({ error: 'unavailable' })
  await expect(first).rejects.toMatchObject({ code: how === 'refused' ? 'unavailable' : 'withdrawn' })
  await client.reply(offer('own'))
  expect(await second).toMatchObject({ methods: ['own'] })
})

it('ends for all of them when the client stops', async () => {
  const { client, before, ask } = await busy()
  const all = [before, ask(), ask()].map((one) => one.then(() => 'answered', (error: { code?: string }) => error.code))
  await flush()
  client.emit('close')
  expect(await Promise.all(all)).toEqual(['unavailable', 'unavailable', 'unavailable'])
})
