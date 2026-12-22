/**
 * What a bot said is checked once more right before it leaves: over the real Group service, with only its client process
 * scripted. A post can wait there behind another request, or be sent again by itself after a pass was renewed; what its
 * owner took back meanwhile (the person, the bot, its channel) is never written. The channel is read right before each
 * write; when that read fails the reply never left, so it is kept and goes out later, once.
 */
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { GROUP_BOT_METHODS } from '../../../src/shared/groups'
import { GroupBotBridge, memoryBridgeStore, type GroupBotBinding } from '../../../src/mms/groups/bots/GroupBotBridge'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

const hex = (c: string) => c.repeat(32)
const [groupId, botId, channelId, person] = ['a', 'b', 'c', 'e'].map(hex)
const waits = {
  'a reply': { opId: `group-reply-${hex('9')}`, text: 'The offsite is in Porto.' }
}

type Asked = { id: number; op: string; input: Record<string, unknown> }
class Child extends EventEmitter {
  requests: Asked[] = []
  stdin = new Writable({ write: (bytes: Buffer, _encoding, done) => { this.requests.push(JSON.parse(bytes.subarray(5).toString())); done(); setImmediate(() => this.asked(this.requests.at(-1)!)) } })
  stdout = new PassThrough()
  kill = () => this.emit('close')
  asked: (request: Asked) => void = () => {}
  say(value: unknown) { this.stdout.emit('data', Buffer.from(jsonFrame(value))) }
  posts = () => this.requests.filter((r) => r.op === 'groups.bots.reply')
}

function setup(what: keyof typeof waits) {
  const child = new Child()
  const groups = new GroupService('one', 'home', () => {}, () => child as never)
  let binding: GroupBotBinding | undefined = { groupId, botId, mousseBotId: 'bot-1', allowed: [person] }
  const bound = binding
  const store = memoryBridgeStore()
  store.save(bound, {
    cursor: '1', caughtUp: true, handled: [],
    pending: [{ ...waits[what], channelId, memberId: person, dispatched: false }]
  } as never)
  child.asked = ({ id, op }) => {
    if (op === 'hello') child.say({ re: id, result: { version: 2, capabilities: ['groups.list', 'groups.info', 'groups.channels.info', ...GROUP_BOT_METHODS] } })
    // Read right before a post, to see that the bot is still in the channel.
    if (op === 'groups.channels.info') child.say({ re: id, result: { groupId, channelId, name: 'general', isGeneral: true, unread: 0, revision: '1', memberIds: [person], botIds: [botId], canManage: false, adminsOnly: false, muted: false } })
    if (op === 'groups.bots.mentions') child.say({ re: id, result: { groupId, botId, start: '1', head: '1', mentions: [] } })
    if (op === 'groups.bots.reply') child.say({ re: id, result: { messageId: hex('d'), sequence: '2' } })
  }
  const bridge = new GroupBotBridge(groups, { mention: async () => ({}) }, store, () => binding)
  return { child, groups, bridge, bound, store, change: (next: GroupBotBinding | undefined) => void (binding = next) }
}
const taken = {
  'the person is taken off': (b: GroupBotBinding) => ({ ...b, allowed: [] }),
  'the bot is unbound': () => undefined
} as const
const cases = (Object.keys(waits) as (keyof typeof waits)[]).flatMap((what) => (Object.keys(taken) as (keyof typeof taken)[]).map((why) => [what, why] as const))

describe('what waits to leave is not written once it was taken back', () => {
  it.each(cases)('%s behind another request, when %s', async (what, why) => {
    const { child, groups, bridge, bound, store, change } = setup(what)
    await groups.capabilities()
    const other = groups.call('groups.list', {})
    await expect.poll(() => child.requests.at(-1)?.op).toBe('groups.list')
    const poll = bridge.poll(bound)
    // Handed to the service, which holds it until the client answered.
    await expect.poll(() => store.load(bound).pending[0]?.dispatched).toBe(true)
    change(taken[why](bound))
    child.say({ re: child.requests.at(-1)!.id, result: { groups: [] } })
    await other
    await poll
    expect(child.posts()).toEqual([])
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it.each(cases)('%s refused for want of a pass, when %s while it is renewed', async (what, why) => {
    const { child, groups, bridge, bound, store, change } = setup(what)
    const answer = child.asked
    child.asked = (request) => {
      if (request.op !== 'groups.bots.reply' || child.posts().length > 1) return answer(request)
      child.say({ ev: 'pass.needed', purpose: 'open', groupId, spaceId: hex('5') })
      child.say({ re: request.id, error: 'pass_required' })
    }
    groups.setPassBroker(async () => { change(taken[why](bound)) })
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })
})

it.each(Object.keys(waits) as (keyof typeof waits)[])('%s goes out once when nothing was taken back, though it waited and its pass was renewed', async (what) => {
  const { child, groups, bridge, bound, store } = setup(what)
  const answer = child.asked
  child.asked = (request) => {
    if (request.op !== 'groups.bots.reply' || child.posts().length > 1) return answer(request)
    child.say({ ev: 'pass.needed', purpose: 'open', groupId, spaceId: hex('5') })
    child.say({ re: request.id, error: 'pass_required' })
  }
  groups.setPassBroker(async () => {})
  await bridge.poll(bound)
  expect(child.posts()).toHaveLength(2)
  expect(new Set(child.posts().map((r) => JSON.stringify(r.input))).size).toBe(1)
  expect(store.load(bound).pending).toEqual([])
  await groups.close()
})

const channel = (over: object = {}) => ({ groupId, channelId, name: 'design', isGeneral: false, unread: 0, revision: '1', memberIds: [person], botIds: [botId], canManage: false, adminsOnly: false, muted: false, ...over })
const needsPass = (child: Child, id: number) => {
  child.say({ ev: 'pass.needed', purpose: 'open', groupId, spaceId: hex('5') })
  child.say({ re: id, error: 'pass_required' })
}

describe('the channel is read right before each write', () => {
  it('holds a reply back when the bot left the channel while it waited behind another request', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const answer = child.asked
    child.asked = (r) => (r.op === 'groups.channels.info' ? child.say({ re: r.id, result: channel({ botIds: [] }) }) : answer(r))
    await bridge.poll(bound)
    expect(child.posts()).toEqual([])
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('reads it again before a resend, and holds that back when the bot left while the pass was renewed', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const answer = child.asked
    let botIds = [botId]
    child.asked = (r) => {
      if (r.op === 'groups.channels.info') return child.say({ re: r.id, result: channel({ botIds }) })
      if (r.op === 'groups.bots.reply') return needsPass(child, r.id)
      answer(r)
    }
    groups.setPassBroker(async () => void (botIds = []))
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it.each(Object.keys(taken) as (keyof typeof taken)[])('asks again after that read: %s meanwhile', async (why) => {
    const { child, groups, bridge, bound, store, change } = setup('a reply')
    const answer = child.asked
    child.asked = (r) => {
      if (r.op === 'groups.channels.info') change(taken[why](bound))
      answer(r)
    }
    await bridge.poll(bound)
    expect(child.posts()).toEqual([])
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('writes the reply directly after the read, even when another request comes in between', async () => {
    const { child, groups, bridge, bound } = setup('a reply')
    const answer = child.asked
    let other: Promise<unknown> | undefined
    child.asked = (r) => {
      if (r.op === 'groups.channels.info') other = groups.call('groups.list', {})
      if (r.op === 'groups.list') return child.say({ re: r.id, result: { groups: [] } })
      answer(r)
    }
    await bridge.poll(bound)
    await other
    const ops = child.requests.map((r) => r.op)
    expect(ops[ops.indexOf('groups.channels.info') + 1]).toBe('groups.bots.reply')
    await groups.close()
  })

  it.each(['unavailable', 'busy', 'pass_required', 'access_denied'])('keeps a reply when that read fails with %s, and sends it once later', async (error) => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const answer = child.asked
    child.asked = (r) => (r.op === 'groups.channels.info' || r.op === 'groups.info' ? child.say({ re: r.id, error }) : answer(r))
    await bridge.poll(bound)
    expect(child.posts()).toEqual([])
    expect(store.load(bound).pending).toMatchObject([{ dispatched: false }])
    child.asked = answer
    await bridge.poll(bound)
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('goes out in one poll when both that read and the reply need a new pass', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const answer = child.asked
    const refused = new Set<string>()
    child.asked = (r) => {
      if ((r.op !== 'groups.channels.info' && r.op !== 'groups.bots.reply') || refused.has(r.op)) return answer(r)
      refused.add(r.op)
      needsPass(child, r.id)
    }
    groups.setPassBroker(async () => {})
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(2)
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })
})

it('keeps a reply that still waited when the client stopped', async () => {
  const { child, groups, bridge, bound, store } = setup('a reply')
  await groups.capabilities()
  const other = groups.call('groups.list', {}).catch(() => undefined)
  await expect.poll(() => child.requests.at(-1)?.op).toBe('groups.list')
  const poll = bridge.poll(bound).catch(() => undefined)
  await expect.poll(() => store.load(bound).pending[0]?.dispatched).toBe(true)
  await new Promise((resolve) => setImmediate(resolve))
  child.kill()
  await Promise.all([other, poll])
  expect(child.posts()).toEqual([])
  expect(store.load(bound).pending).toMatchObject([{ dispatched: false }])
})

describe('what goes wrong before the reply is written', () => {
  it.each(['says no', 'cannot tell'])('drops the reply for good when the check %s only as its channel is read', async (how) => {
    const { child, groups, bound, store } = setup('a reply')
    let asked = 0
    const bridge = new GroupBotBridge(groups, { mention: async () => ({}) }, store, () => {
      if (++asked !== 2) return bound
      if (how === 'says no') return undefined
      throw new Error('unreadable')
    })
    await bridge.poll(bound)
    await bridge.poll(bound)
    expect(child.posts()).toEqual([])
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('keeps the reply when the wait for a change of account fails, and sends it once later', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    let failed = false
    groups.setGate(() => {
      if (failed || !store.load(bound).pending[0]?.dispatched) return undefined
      failed = true
      return Promise.reject(new Error('not cleared'))
    })
    await bridge.poll(bound)
    expect(child.posts()).toEqual([])
    expect(store.load(bound)).toMatchObject({ pending: [{ dispatched: false }] })
    await bridge.poll(bound)
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('keeps the reply, and ends the poll, when the client breaks as its channel is asked for', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    await groups.capabilities()
    let broke = false
    const write = child.stdin.write.bind(child.stdin) as (bytes: Buffer) => boolean
    child.stdin.write = ((bytes: Buffer) => {
      if (bytes.includes('groups.channels.info')) {
        broke = true
        throw new Error('broken pipe')
      }
      return write(bytes)
    }) as never
    const poll = bridge.poll(bound).catch(() => undefined)
    await expect.poll(() => broke).toBe(true)
    await expect.poll(() => store.load(bound).pending[0]?.dispatched).toBe(false)
    await groups.close()
    await poll
    expect(child.posts()).toEqual([])
  }, 3_000)
})
