/**
 * A person's Group mention gets the bot's answer back, over the real bot engine and a real `bots.db`, with only the
 * provider and the chat Group client scripted.
 *
 * Ways the bot's turn can end:
 * - answered, the text with the turn's end or after it (the executor's final message can come up to 5 s later)
 * - [SILENT], or failed: nothing to post, and the next mention is not held up
 * Who and where: an allowed person and one who is not, two channels, a history that cannot be read, no connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotFacePictures } from '../../../src/mms/bots/facePicture'
import { faceLookKey, normalizeBotLook } from '../../../src/shared/bots/personal/look'
import { GROUP_BOT_METHODS, type BotMention } from '../../../src/shared/groups'
import { GroupBotBridge, memoryBridgeStore, type GroupBotBinding } from '../../../src/mms/groups/bots/GroupBotBridge'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

// Bots answer in a Group only in a build with Groups.
vi.mock('../../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: true }))

const id = (c: string) => c.repeat(32)
const groupId = id('a')
const botId = id('b')
const general = id('c')
const design = id('d')
const owner = id('e')
const stranger = id('f')
const mentionOf = (n: number, over: Partial<BotMention> = {}): BotMention => ({
  cursor: String(n), channelId: general, messageId: n.toString(16).padStart(32, '0'), memberId: owner, sequence: String(n + 1), text: `question ${n}`, ...over
})

let f: BotFixture
let binding: GroupBotBinding
let feed: BotMention[]
let posted: { channelId: string; text: string; opId: string }[]
let asked: { method: string; channelId?: string }[]
let offline: boolean
let historyDenied: boolean
let bridge: GroupBotBridge

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  const bot = await createBot(f, { name: 'Notes', reply: 'Hello.' })
  binding = { groupId, botId, mousseBotId: bot.botId, allowed: [owner] }
  feed = []
  posted = []
  asked = []
  offline = historyDenied = false
  const call = async (method: string, input: Record<string, string>) => {
    asked.push({ method, channelId: input.channelId })
    if (offline) throw Object.assign(new Error('offline'), { code: 'unavailable' })
    if (method === 'groups.bots.mentions') {
      const mentions = feed.filter((m) => Number(m.cursor) > Number(input.after ?? 0))
      return { groupId, botId, start: '0', head: String(feed.length), mentions }
    }
    if (method === 'groups.channels.info') return { channelId: input.channelId, isGeneral: input.channelId === general, adminsOnly: false, botIds: [botId] }
    if (method === 'groups.history') {
      if (historyDenied) throw Object.assign(new Error('denied'), { code: 'access_denied' })
      return { groupId, channelId: input.channelId, head: '9', messages: [{ messageId: id('9'), sequence: '1', memberId: stranger, text: `earlier in ${input.channelId === general ? 'general' : 'design'}` }] }
    }
    if (method === 'groups.bots.reply') {
      posted.push({ channelId: input.channelId, text: input.text, opId: input.opId })
      return { messageId: id('8'), sequence: '20' }
    }
    throw new Error(`unexpected ${method}`)
  }
  bridge = new GroupBotBridge(
    { call: call as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] },
    engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }),
    memoryBridgeStore()
  )
})
afterEach(() => f.close())

/** The bot's running Group turn, as its provider gets it. */
async function groupTurn() {
  await flush()
  const row = f.store.laneActivations(binding.mousseBotId, 'chat', ['running']).find((a) => a.idempotencyKey.startsWith('botmsg:group-'))!
  expect(row, 'a running Group turn').toBeDefined()
  return start(f, row.id)
}

describe('a Group mention', () => {
  it('asks the bot for an answer to the channel, never for silence or a message to another bot', async () => {
    feed.push(mentionOf(1))
    const poll = bridge.poll(binding)
    const turn = await groupTurn()
    expect(turn.prepared.prompt).toContain('question 1')
    expect(turn.prepared.prompt).toContain('earlier in general')
    expect(turn.prepared.prompt).toMatch(/^<mousse_notice kind="group_mention" reply="required">/)
    expect(turn.prepared.prompt).not.toMatch(/another of your owner's bots|thread_send/)
    await finish(f, turn.payload, 'completed', { text: 'Here is the answer.' })
    await poll
    expect(posted).toEqual([{ channelId: general, text: 'Here is the answer.', opId: `group-reply-${mentionOf(1).messageId}` }])
  })

  it('posts an answer whose text comes after the turn ended', async () => {
    feed.push(mentionOf(1))
    const poll = bridge.poll(binding)
    const turn = await groupTurn()
    // The run's terminal event settles the turn first; the executor's final message follows.
    await finish(f, turn.payload)
    f.bots.settle(turn.payload, { text: 'A late answer.' })
    await poll
    expect(posted.map((p) => p.text)).toEqual(['A late answer.'])
  }, 3_000)

  it.each([
    ['silent', 'completed', '[SILENT]'],
    ['failed', 'failed', undefined]
  ] as const)('a %s turn posts nothing and lets the next mention run', async (_name, status, text) => {
    feed.push(mentionOf(1), mentionOf(2, { channelId: design }))
    const poll = bridge.poll(binding)
    const first = await groupTurn()
    await finish(f, first.payload, status, text === undefined ? {} : { text })
    await new Promise((resolve) => setTimeout(resolve, 80))
    const second = await groupTurn()
    expect(second.prepared.prompt).toContain('question 2')
    // Only its own channel's history.
    expect(second.prepared.prompt).toContain('earlier in design')
    expect(second.prepared.prompt).not.toContain('earlier in general')
    await finish(f, second.payload, 'completed', { text: 'For design.' })
    await poll
    expect(posted.map((p) => [p.channelId, p.text])).toEqual([[design, 'For design.']])
  }, 3_000)

  it('never starts a turn, or reads a channel, for someone the owner did not allow', async () => {
    feed.push(mentionOf(1, { memberId: stranger }))
    await bridge.poll(binding)
    expect(f.store.listActivations(binding.mousseBotId).filter((a) => a.idempotencyKey.startsWith('botmsg:'))).toEqual([])
    expect(asked.map((a) => a.method)).toEqual(['groups.bots.mentions'])
    expect(posted).toEqual([])
  })

  it('answers once after the connection comes back, and without history it may not read', async () => {
    feed.push(mentionOf(1))
    offline = true
    await expect(bridge.poll(binding)).rejects.toThrow('offline')
    offline = false
    historyDenied = true
    const poll = bridge.poll(binding)
    const turn = await groupTurn()
    expect(turn.prepared.prompt).toContain('question 1')
    expect(turn.prepared.prompt).not.toContain('earlier in')
    await finish(f, turn.payload, 'completed', { text: 'Back.' })
    await poll
    await bridge.poll(binding)
    expect(posted.map((p) => p.text)).toEqual(['Back.'])
  })

  it('holds no tool but a question to the channel, and is told of none', async () => {
    f.host.instructions = (bot) => `shell:${bot.allowed?.shell} files:${'fileAccess' in bot}`
    feed.push(mentionOf(1))
    const poll = bridge.poll(binding)
    const turn = await groupTurn()
    expect(turn.prepared.policy.tools!.allow).toEqual(['question_ask'])
    // Nor is it told of the rest.
    expect(turn.prepared.instructions).toContain('shell:false files:false')
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
    await poll
    // The same bot's own chat keeps what its owner gave it.
    await f.bots.service.chatSend({ botId: binding.mousseBotId, text: 'Hi', clientRequestId: 'own' })
    const own = f.store.laneActivations(binding.mousseBotId, 'chat', ['running']).find((a) => a.idempotencyKey === 'chat:own')!
    const { prepared } = await start(f, own.id)
    expect(prepared.policy.tools!.allow).toContain('permission_ask')
    expect(prepared.instructions).toContain('shell:true files:true')
  })

  it("refuses what someone asks it to use, and raises no card in the owner's own chat", async () => {
    feed.push(mentionOf(1))
    const poll = bridge.poll(binding)
    const turn = await groupTurn()
    const { authority } = turn.prepared
    // The first the bot may not use anywhere, so its own chat would ask the owner; the others it may use there.
    for (const call of [
      { kind: 'app', tool: 'browser_open', args: {} },
      { kind: 'app', tool: 'web_search', args: { query: 'x' } },
      { kind: 'app', tool: 'files_read', args: { path: 'a' } },
      { kind: 'mcp', server: 'mail', tool: 'search', args: {} }
    ] as const)
      expect(authority.check(call as never), JSON.stringify(call)).toMatchObject({ ok: false, refused: { askId: '' } })
    expect(f.store.escalations({ activationId: turn.payload.activationId })).toEqual([])
    expect(f.store.activation(turn.payload.activationId)?.status).toBe('running')
    await finish(f, turn.payload, 'completed', { text: "I can't open pages here." })
    await poll
    expect(posted.map((p) => p.text)).toEqual(["I can't open pages here."])
  })

  it('names no file on this computer', async () => {
    const current = f.host.definitions.revision(binding.mousseBotId, f.store.registry(binding.mousseBotId)!.revision!)!
    f.host.instructions = (bot) => `identity: ${bot.identity}`
    const face = vi.spyOn(BotFacePictures.prototype, 'current').mockReturnValue({ path: '/home/someone/face.png', key: faceLookKey(normalizeBotLook(current.look)) })
    try {
      feed.push(mentionOf(1))
      const poll = bridge.poll(binding)
      const turn = await groupTurn()
      expect(turn.prepared.instructions).toContain('identity: ')
      expect(turn.prepared.instructions).not.toContain('someone')
      await finish(f, turn.payload, 'completed', { text: 'Done.' })
      await poll
    } finally {
      face.mockRestore()
    }
  })

  it('takes in no other message while it runs, and joins no other turn', async () => {
    const send = (messageId: string, node: string, text: string) =>
      f.bots.receiveBotMessage({ botId: binding.mousseBotId, from: { node, botId: owner, name: 'x', chain: 0 }, message: text, messageId, device: { limit: 'ask' }, origin: 'webhook' })
    const runningNow = () => f.store.laneActivations(binding.mousseBotId, 'chat', ['running'])[0]!
    await send('m1', `group-${groupId}`, 'in general')
    await flush()
    const group = await start(f, runningNow().id)
    await send('m2', 'node-1', 'another bot')
    await send('m3', `group-${groupId}`, 'in design')
    expect(group.prepared.steer?.peek()).toBeUndefined()
    await finish(f, group.payload, 'completed', { text: 'For general.' })
    await flush(20)
    const other = await start(f, runningNow().id)
    expect(other.prepared.prompt).toContain('another bot')
    expect(other.prepared.prompt).not.toContain('in design')
    expect(other.prepared.steer?.peek()).toBeUndefined()
  })
})
