/**
 * What a bot said is checked once more right before it leaves: over the real Group service, with only its client process
 * scripted. A post can wait there behind another request, or be sent again by itself after a pass was renewed; what its
 * owner took back meanwhile (the person, the bot, the memory it rests on, its channel) is never written. The channel is read right before each
 * write; when that read fails the reply never left, so it is kept and goes out later, once.
 */
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { groupQuestionText, groupSettlementText } from '../../../src/shared/groupQuestions'
import { GROUP_BOT_METHODS } from '../../../src/shared/groups'
import { GroupBotBridge, memoryBridgeStore, type GroupBotBinding } from '../../../src/mms/groups/bots/GroupBotBridge'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

const hex = (c: string) => c.repeat(32)
const [groupId, botId, channelId, person] = ['a', 'b', 'c', 'e'].map(hex)
/** The owner's choice that let the bot use its memory there (`GROUP_TOOL_MEMORY`), as it was when it read it. */
const MEMORY = 'memory:local:1'
const questionId = hex('7')
const question = { question: 'Shall I book it?', choices: [{ label: 'Yes' }, { label: 'No' }], other: false }
const waits = {
  'a question': { opId: `group-question-${questionId}`, text: groupQuestionText(question) },
  'a question from memory': { opId: `group-question-${questionId}`, text: groupQuestionText(question), needs: [MEMORY] },
  'a reply': { opId: `group-reply-${hex('9')}`, text: 'The offsite is in Porto.' },
  'a reply from memory': { opId: `group-reply-${hex('9')}`, text: 'The offsite is in Porto.', needs: [MEMORY] }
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
  let binding: GroupBotBinding | undefined = { groupId, botId, mousseBotId: 'bot-1', allowed: [person], tools: [MEMORY] }
  const bound = binding
  const store = memoryBridgeStore()
  store.save(bound, {
    cursor: '1', caughtUp: true, handled: [],
    ...(what.startsWith('a question') ? { questions: [{ questionId, key: 'k', since: '1', mousseBotId: 'bot-1', channelId, asker: person, text: { ...question, asked: 'hi' } }] } : {}),
    pending: [{ ...waits[what], channelId, memberId: person, mousseBotId: 'bot-1', dispatched: false }]
  } as never)
  child.asked = ({ id, op }) => {
    if (op === 'hello') child.say({ re: id, result: { version: 2, capabilities: ['groups.list', 'groups.info', 'groups.channels.info', ...GROUP_BOT_METHODS] } })
    // Read right before a post, to see that the bot is still in the channel.
    if (op === 'groups.channels.info') child.say({ re: id, result: { groupId, channelId, name: 'general', isGeneral: true, unread: 0, revision: '1', memberIds: [person], botIds: [botId], canManage: false, adminsOnly: false, muted: false } })
    if (op === 'groups.bots.mentions') child.say({ re: id, result: { groupId, botId, start: '1', head: '1', mentions: [] } })
    if (op === 'groups.bots.reply') child.say({ re: id, result: { messageId: hex('d'), sequence: '2' } })
  }
  const call = groups.call.bind(groups)
  /** The bridge gave the service its reply to post; the service answered. */
  const post = { given: false, over: false }
  groups.call = ((...args: Parameters<typeof call>) => {
    if (args[0] !== 'groups.bots.reply') return call(...args)
    post.given = true
    return call(...args).finally(() => (post.over = true))
  }) as typeof groups.call
  const bridge = new GroupBotBridge(groups, { mention: async () => ({}) }, store, () => binding)
  const handed = async () => {
    await expect.poll(() => post.given).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { child, groups, bridge, bound, store, post, handed, change: (next: GroupBotBinding | undefined) => void (binding = next) }
}
const taken = {
  'the person is taken off': (b: GroupBotBinding) => ({ ...b, allowed: [] }),
  'the bot is unbound': () => undefined,
  'another bot is bound': (b: GroupBotBinding) => ({ ...b, mousseBotId: 'bot-2' }),
  'memory is switched off': (b: GroupBotBinding) => ({ ...b, tools: [] }),
  'memory is switched off and on again': (b: GroupBotBinding) => ({ ...b, tools: ['memory:local:2'] })
} as const
const memoryOnly = (why: keyof typeof taken) => why.startsWith('memory')
const cases = (Object.keys(waits) as (keyof typeof waits)[]).flatMap((what) => (Object.keys(taken) as (keyof typeof taken)[])
  .filter((why) => what.endsWith('from memory') || !memoryOnly(why)).map((why) => [what, why] as const))

describe('what waits to leave is not written once it was taken back', () => {
  it.each(cases)('%s behind another request, when %s', async (what, why) => {
    const { child, groups, bridge, bound, store, change, handed } = setup(what)
    await groups.capabilities()
    const other = groups.call('groups.list', {})
    await expect.poll(() => child.requests.at(-1)?.op).toBe('groups.list')
    const poll = bridge.poll(bound)
    // Handed to the service, which holds it until the client answered.
    await handed()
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

it('a reply that rests on no memory goes out though memory was switched off', async () => {
  const { child, groups, bridge, bound, change } = setup('a reply')
  change(taken['memory is switched off'](bound))
  await bridge.poll(bound)
  expect(child.posts()).toHaveLength(1)
  await groups.close()
})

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
    const { child, groups, bridge, bound, store, change } = setup('a reply from memory')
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
  const { child, groups, bridge, bound, store, handed } = setup('a reply')
  await groups.capabilities()
  const other = groups.call('groups.list', {}).catch(() => undefined)
  await expect.poll(() => child.requests.at(-1)?.op).toBe('groups.list')
  const poll = bridge.poll(bound).catch(() => undefined)
  await handed()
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
    const { child, groups, bridge, bound, store, post } = setup('a reply')
    let failed = false
    groups.setGate(() => {
      if (failed || !post.given) return undefined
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
    const { child, groups, bridge, bound, store, post } = setup('a reply')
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
    await expect.poll(() => post.over).toBe(true)
    expect(store.load(bound).pending).toMatchObject([{ dispatched: false }])
    await groups.close()
    await poll
    expect(child.posts()).toEqual([])
  }, 3_000)
})

describe('a stop of Mousse', () => {
  type State = ReturnType<ReturnType<typeof memoryBridgeStore>['load']>
  type Run = ReturnType<typeof setup>
  /**
   * Starts of Mousse over one Group client, which saves each reply it gets, as the real one does before sending it.
   * `until` says when Mousse stops: only what was saved by then is there at the next start.
   */
  function starts(what: keyof typeof waits) {
    const got = new Map<string, number>()
    let saved: State | undefined
    return {
      posted: () => got.size,
      times: () => [...got.values()],
      state: () => saved!,
      async start(until?: (run: Run, stop: () => void) => void) {
        const run = setup(what)
        const { child, groups, bridge, bound, store } = run
        if (saved) store.save(bound, saved)
        const answer = child.asked
        child.asked = (r) => {
          const opId = String(r.input.opId)
          if (r.op === 'groups.bots.reply') got.set(opId, (got.get(opId) ?? 0) + 1)
          if (r.op !== 'groups.bots.reply.status') return answer(r)
          child.say(got.has(opId) ? { re: r.id, result: { state: 'committed', messageId: hex('d'), sequence: '2' } } : { re: r.id, error: 'unknown_operation' })
        }
        let cut: State | undefined
        until?.(run, () => void (cut ??= store.load(bound)))
        const poll = bridge.poll(bound).catch(() => undefined)
        if (until) await expect.poll(() => cut).toBeDefined()
        else await poll
        saved = cut ?? store.load(bound)
        await groups.close()
      }
    }
  }
  /** Stops when that request reaches the client, which never answers it. */
  const at = (op: string) => ({ child }: Run, stop: () => void) => {
    const answer = child.asked
    child.asked = (r) => (r.op === op ? stop() : answer(r))
  }
  /** Refused for want of a pass; stops while it is renewed. */
  const renewing = ({ child, groups }: Run, stop: () => void) => {
    const answer = child.asked
    child.asked = (r) => (r.op === 'groups.bots.reply' ? needsPass(child, r.id) : answer(r))
    groups.setPassBroker(() => new Promise(() => stop()))
  }
  /** Stops with the reply behind another request, before anything of it is written. */
  const queued = ({ groups }: Run, stop: () => void) => {
    void groups.call('groups.list', {}).catch(() => undefined)
    setTimeout(stop, 40)
  }

  it.each(Object.keys(waits).flatMap((what) => ([['in the queue', queued], ['at its channel read', at('groups.channels.info')], ['at a new pass', renewing]] as const).map(([where, until]) => [what as keyof typeof waits, where, until] as const)))(
    '%s that waited %s is posted once at last, however often Mousse stopped there', async (what, _where, until) => {
      const mousse = starts(what)
      for (let i = 0; i < 3; i++) await mousse.start(until)
      expect(mousse.posted()).toBe(0)
      await mousse.start()
      expect(mousse.times()).toEqual([1])
      expect(mousse.state().pending).toEqual([])
    })

  it('never posts again a reply that was written, once the client lost its record of it', async () => {
    const mousse = starts('a reply')
    // Posted, but Mousse stopped before the answer. The client's record was pruned, or its storage put back, since.
    await mousse.start(at('groups.bots.reply'))
    expect(mousse.state().pending).toMatchObject([{ dispatched: true }])
    await mousse.start()
    await mousse.start()
    expect(mousse.posted()).toBe(0)
    expect(mousse.state()).toMatchObject({ pending: [], uncertain: [waits['a reply'].opId] })
  })

  it.each(['unavailable', 'storage_unavailable', 'trust_failed', 'update_required'])('is posted once later when the client answers %s and never saved it', async (error) => {
    const mousse = starts('a reply')
    let refused = 0
    await mousse.start(({ child, store, bound }, stop) => {
      const answer = child.asked
      child.asked = (r) => {
        if (r.op === 'groups.bots.reply') return void (refused++, child.say({ re: r.id, error }))
        if (r.op === 'groups.bots.mentions' && !store.load(bound).pending[0]?.dispatched) stop()
        answer(r)
      }
    })
    expect(refused).toBe(1)
    expect(mousse.state().pending).toMatchObject([{ dispatched: false }])
    await mousse.start()
    expect(mousse.times()).toEqual([1])
  })

  it('is not posted again when an old reply was posted at last and its record went with that', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    store.save(bound, { ...store.load(bound), pending: [{ ...store.load(bound).pending[0]!, dispatched: true }] })
    const answer = child.asked
    child.asked = (r) => {
      // Saved long ago and never posted, so it is sent. The client forgets the oldest first, and its answer is lost.
      if (r.op === 'groups.bots.reply.status') return child.say(child.posts().length ? { re: r.id, error: 'unknown_operation' } : { re: r.id, result: { state: 'not_committed', messageId: hex('d') } })
      if (r.op === 'groups.bots.reply') return child.say({ re: r.id, error: 'unavailable' })
      answer(r)
    }
    for (let i = 0; i < 3; i++) await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    expect(store.load(bound)).toMatchObject({ pending: [], uncertain: [waits['a reply'].opId] })
    await groups.close()
  })

  it('keeps in mind that the client saved it, when it says at once that it was not posted', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const answer = child.asked
    child.asked = (r) => {
      if (r.op === 'groups.bots.reply.status') return child.say(child.posts().length > 1 ? { re: r.id, error: 'unknown_operation' } : { re: r.id, result: { state: 'not_committed', messageId: hex('d') } })
      if (r.op === 'groups.bots.reply') return child.say({ re: r.id, error: 'unavailable' })
      answer(r)
    }
    await bridge.poll(bound)
    expect(store.load(bound).pending).toMatchObject([{ dispatched: false, again: true }])
    for (let i = 0; i < 3; i++) await bridge.poll(bound)
    expect(child.posts()).toHaveLength(2)
    expect(store.load(bound)).toMatchObject({ pending: [], uncertain: [waits['a reply'].opId] })
    await groups.close()
  })

  it.each([false, true])('drops a reply an older version kept, which does not say whose it is (handed over: %s)', async (dispatched) => {
    const { child, groups, bridge, bound, store, change } = setup('a reply')
    store.save(bound, { ...store.load(bound), pending: [{ ...waits['a reply'], channelId, dispatched }] })
    const answer = child.asked
    child.asked = (r) => (r.op === 'groups.bots.reply.status' ? child.say({ re: r.id, result: { state: 'not_committed', messageId: hex('d') } }) : answer(r))
    change({ ...bound, mousseBotId: 'bot-2', allowed: [] })
    await bridge.poll(bound)
    expect(child.posts()).toEqual([])
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('is posted once later after a mark that could not be saved, then a client that could not save it', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const save = store.save.bind(store)
    let failed = false
    store.save = (binding, state) => {
      if (failed || !state.pending[0]?.dispatched) return save(binding, state)
      failed = true
      throw new Error('disk full')
    }
    const answer = child.asked
    child.asked = (r) => {
      if (r.op === 'groups.bots.reply.status') return child.say({ re: r.id, error: 'unknown_operation' })
      if (r.op === 'groups.bots.reply' && child.posts().length === 1) return child.say({ re: r.id, error: 'unavailable' })
      answer(r)
    }
    await bridge.poll(bound)
    expect(child.posts()).toEqual([])
    await bridge.poll(bound)
    expect(store.load(bound).pending).toMatchObject([{ dispatched: false }])
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(2)
    expect(store.load(bound)).toEqual(expect.not.objectContaining({ uncertain: expect.anything() }))
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('does not write a reply it cannot note as written, and posts it once later', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const save = store.save.bind(store)
    let failed = false
    store.save = (binding, state) => {
      if (!failed && state.pending[0]?.dispatched) {
        failed = true
        throw new Error('disk full')
      }
      save(binding, state)
    }
    await bridge.poll(bound)
    expect(failed).toBe(true)
    expect(child.posts()).toEqual([])
    expect(store.load(bound).pending).toMatchObject([{ dispatched: false }])
    await bridge.poll(bound)
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('is posted once later when its new pass is not given, whatever the reason', async () => {
    for (const code of ['stale_generation', 'unavailable', 'not_linked']) {
      const mousse = starts('a reply')
      await mousse.start((run, stop) => {
        const answer = run.child.asked
        run.child.asked = (r) => (r.op === 'groups.bots.reply' ? needsPass(run.child, r.id) : answer(r))
        run.groups.setPassBroker(() => Promise.reject(Object.assign(new Error('no pass'), { code })))
        const save = run.store.save.bind(run.store)
        run.store.save = (binding, state) => (save(binding, state), void (run.post.over && stop()))
      })
      expect(mousse.state().pending, code).toMatchObject([{ dispatched: false }])
      await mousse.start()
      expect(mousse.times(), code).toEqual([1])
    }
  })

  it('is posted once later when Mousse stopped while it asked why the reply was refused', async () => {
    const mousse = starts('a reply')
    await mousse.start((run, stop) => {
      const answer = run.child.asked
      run.child.asked = (r) => {
        if (r.op === 'groups.info') return stop()
        if (r.op === 'groups.bots.reply') return run.child.say({ re: r.id, error: 'access_denied' })
        answer(r)
      }
    })
    expect(mousse.state().pending).toMatchObject([{ dispatched: false }])
    await mousse.start()
    expect(mousse.times()).toEqual([1])
  })

  it('does not post again what the client got, though Mousse stopped before its answer', async () => {
    const mousse = starts('a reply')
    await mousse.start((run, stop) => {
      const answer = run.child.asked
      run.child.asked = (r) => {
        const { say } = run.child
        if (r.op === 'groups.bots.reply') run.child.say = () => {}
        answer(r)
        run.child.say = say
        if (r.op === 'groups.bots.reply') stop()
      }
    })
    expect(mousse.times()).toEqual([1])
    await mousse.start()
    await mousse.start()
    expect(mousse.times()).toEqual([1])
    expect(mousse.state().pending).toEqual([])
  })

  it('keeps what waits when it cannot be saved right then, and posts it once later', async () => {
    const { child, groups, bridge, bound, store } = setup('a reply')
    const save = store.save.bind(store)
    store.save = () => { throw new Error('disk full') }
    await expect(bridge.poll(bound)).rejects.toThrow('disk full')
    expect(child.posts()).toEqual([])
    store.save = save
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    await groups.close()
  })
})

describe("a question's settlement", () => {
  /** Whose answer counted, kept to be told; the server answers posting it with this. */
  function settling(refuses: () => string | undefined, adminsOnly: () => boolean) {
    const all = setup('a reply')
    const { child, store, bound } = all
    const text = groupSettlementText({ question: question.question, by: { name: 'Mina', answer: 'Yes' } })
    store.save(bound, { ...store.load(bound), pending: [{ opId: `group-settled-${questionId}`, channelId, text, dispatched: false }] })
    const answer = child.asked
    child.asked = (request) => {
      const { id, op } = request
      if (op === 'groups.info') return child.say({ re: id, result: { groupId, name: 'Atlas', revision: '1', myMemberId: person, role: 'owner', membersCanAddChannels: true, membersCanInvite: false, retentionDays: 30, channels: [{ channelId, name: 'general', isGeneral: true, unread: 0 }], members: [{ memberId: person, name: 'Mina', role: 'owner' }], bots: [{ botId, name: 'Notes', ownerMemberId: person, online: true }] } })
      if (op === 'groups.channels.info') return child.say({ re: id, result: { groupId, channelId, name: 'general', isGeneral: true, unread: 0, revision: '1', memberIds: [person], botIds: [botId], canManage: false, adminsOnly: adminsOnly(), muted: false } })
      const code = op === 'groups.bots.reply' ? refuses() : undefined
      return code ? child.say({ re: id, error: code }) : answer(request)
    }
    return all
  }

  it('waits while only admins may post, and is told once everyone may again', async () => {
    let closed = true
    const { groups, bridge, bound, store, child } = settling(() => (closed ? 'access_denied' : undefined), () => closed)
    await bridge.poll(bound)
    expect(store.load(bound).pending).toMatchObject([{ opId: `group-settled-${questionId}`, dispatched: false }])
    closed = false
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(2)
    expect(store.load(bound).pending).toEqual([])
    await groups.close()
  })

  it('still goes out when the person it was for is taken off while it waits', async () => {
    const { groups, bridge, bound, child, change } = settling(() => undefined, () => false)
    change({ ...bound, allowed: [] })
    await bridge.poll(bound)
    expect(child.posts()).toHaveLength(1)
    await groups.close()
  })
})
