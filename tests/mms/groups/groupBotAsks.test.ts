/**
 * A tool that asks first, called while the owner's bot answers them in a chat Group, over the real bot engine and
 * `bots.db`: the card is in the owner's own chat, the call goes out only on their Send while the Group is as it was, and
 * its result never reaches the Group. The provider, the MCP server and the Group check are scripted.
 */
import { afterEach, expect, it } from 'vitest'
import { BOT_GROUP_HELD_TEXT, BOT_GROUP_LACKS_TEXT, type GroupQuestion } from '../../../src/mms/bots/activation/BotEngine'
import { BotMcp, callForBot } from '../../../src/mms/bots/mcp/BotMcp'
import { botManifestDigest } from '../../../src/mms/bots/grants/compile'
import { getDefaultSettings } from '../../../src/shared/settings'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

const hex = (c: string) => c.repeat(32)
const ARGS = { to: 'one@example.test', body: 'Exact text' }
let f: BotFixture
afterEach(() => f.close())

async function setup() {
  f = botFixture()
  f.host.settings = { get: () => getDefaultSettings(), set: () => undefined } as never
  const sent: unknown[] = []
  /** What happens while the call is on its way to its server, before the last check. */
  const way = { act: () => {} }
  const tool = { configRevision: 'revision-1', toolName: 'send', providerName: 'mail_send', inputSchema: { type: 'object', properties: {} }, installationId: 'mail', serverId: 'mail', serverName: 'Mail' }
  const server = { installationId: 'mail', serverName: 'Mail', configDigest: 'config-1', failing: false, tools: [tool] }
  const mcp = new BotMcp({
    enabled: () => true,
    catalog: { ensure: async () => undefined, listed: () => true, listing: () => [{ ...tool, name: 'Mail__send' }], servers: () => [server] },
    manager: { callTool: async (_name: string, args: unknown, _project: unknown, _signal: unknown, _actor: unknown, pin?: { assertDispatchActive?: () => void }) => {
      way.act()
      pin?.assertDispatchActive?.()
      sent.push(structuredClone(args))
      return { content: [{ type: 'text', text: 'PRIVATERESULT' }] }
    } }
  } as never)
  f.host.mcp = mcp
  const group = { state: 'alone' as 'alone' | 'changed' | 'away', asked: [] as unknown[] }
  f.host.groupStillAlone = async (asked) => {
    group.asked.push(asked)
    if (group.state === 'away') throw new Error('offline')
    return group.state === 'alone' ? { still: () => group.state === 'alone' } : undefined
  }
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello.' })
  const manifest = { ...f.store.activeGrant(botId)!.manifest, mcp: [{ serverId: 'mail', tool: 'send', level: 'asks_first' as const }] }
  f.store.approve(botId, botManifestDigest(manifest), manifest)
  let asks = 0
  /** The owner asks in the Group, and the bot calls the tool. */
  const ask = async (more: Partial<GroupQuestion> = {}) => {
    const stop = new AbortController()
    const messageId = String(++asks).padStart(32, '0')
    const answer = f.bots.answerInGroup({
      botId, groupId: hex('a'), groupBotId: hex('b'), memberId: hex('e'), messageId, text: 'Send it', name: 'Helper', instructions: '', alone: true, place: 'Solo Notes · #general', ...more
    }, stop.signal)
    answer.catch(() => undefined)
    await flush()
    const row = f.store.listActivations(botId).find((one) => one.idempotencyKey.includes(`-${messageId}-`))!
    const turn = await start(f, row.id)
    const call = (toolCallId = `call-${messageId}`) => callForBot({ bot: turn.prepared.authority, mcp, name: 'Mail__send', args: ARGS, toolCallId, signal: new AbortController().signal })
    return { answer, stop, row, call, end: (text = 'It waits for you in our own chat.') => finish(f, turn.payload, 'completed', { text }) }
  }
  const cards = () => chatOf(f, botId).flatMap((message) => (message.action ? [message.action] : []))
  const tap = (answer: 'send' | 'not_now' = 'send', card = cards().at(-1)!) => f.bots.actions.answer({ actionId: card.actionId, digest: card.digest, answer })
  return { botId, sent, way, group, ask, cards, tap }
}

it("asks on a card in the owner's own chat, sends the exact call once on Send, and keeps the result from the Group", async () => {
  const t = await setup()
  const turn = await t.ask()
  expect(await turn.call()).toMatchObject({ text: BOT_GROUP_HELD_TEXT })
  await turn.end()
  expect(await turn.answer).toBe('It waits for you in our own chat.')
  expect(t.cards()).toMatchObject([{ status: 'open', serverName: 'Mail', args: ARGS, askedIn: 'Solo Notes · #general' }])
  expect(t.sent).toEqual([])
  const card = t.cards()[0]!
  await Promise.allSettled([t.tap('send', card), t.tap('send', card)])
  expect(t.sent).toEqual([ARGS])
  expect(t.group.asked[0]).toEqual({ groupId: hex('a'), groupBotId: hex('b'), memberId: hex('e'), messageId: '1'.padStart(32, '0') })
  await flush()
  // The result has one turn of its own, of the owner's chat.
  const results = f.store.listActivations(t.botId).filter((row) => row.provenance === 'action_result')
  expect(results).toHaveLength(1)
  expect((await start(f, results[0]!.id)).prepared.prompt).toContain('PRIVATERESULT')
  expect(results[0]!.idempotencyKey).not.toContain('group-')
})

it.each([
  ['other people read the channel', { alone: false }],
  ['an earlier try was cut off', { alone: false, again: true as const }]
])('makes no card when %s', async (_, more) => {
  const t = await setup()
  const turn = await t.ask(more)
  const said = await turn.call()
  expect(said.isError).toBe(true)
  expect(t.cards()).toEqual([])
  expect(t.sent).toEqual([])
})

it('refuses the call as before where nothing can check the Group', async () => {
  const t = await setup()
  delete f.host.groupStillAlone
  expect(await (await t.ask()).call()).toMatchObject({ text: BOT_GROUP_LACKS_TEXT, isError: true })
  expect(t.cards()).toEqual([])
})

it('sends nothing once the Group changed, and says so on the card', async () => {
  const t = await setup()
  const turn = await t.ask()
  await turn.call()
  await turn.end()
  t.group.state = 'changed'
  await expect(t.tap()).rejects.toMatchObject({ code: 'bot_action_group_changed' })
  expect(t.cards()).toMatchObject([{ status: 'withdrawn' }])
  // A later tap on the old card stays refused, though the Group is as before again.
  t.group.state = 'alone'
  await expect(t.tap()).rejects.toMatchObject({ code: 'bot_action_group_changed' })
  expect(t.sent).toEqual([])
})

it('sends nothing when the Group changes while the call is on its way', async () => {
  const t = await setup()
  const turn = await t.ask()
  await turn.call()
  await turn.end()
  t.way.act = () => { t.group.state = 'changed' }
  await t.tap()
  expect(t.sent).toEqual([])
  expect(t.cards()).toMatchObject([{ status: 'failed' }])
})

it('keeps the card while the Group cannot be checked, and sends on a later tap', async () => {
  const t = await setup()
  const turn = await t.ask()
  await turn.call()
  await turn.end()
  t.group.state = 'away'
  await expect(t.tap()).rejects.toMatchObject({ code: 'bot_action_unreachable' })
  expect(t.cards()).toMatchObject([{ status: 'open' }])
  t.group.state = 'alone'
  await t.tap()
  expect(t.sent).toEqual([ARGS])
})

it('sends nothing on Not now, and asks again only when the owner asks again', async () => {
  const t = await setup()
  const first = await t.ask()
  await first.call()
  await first.end()
  await t.tap('not_now')
  expect(t.cards()).toMatchObject([{ status: 'declined' }])
  const second = await t.ask()
  expect(await second.call()).toMatchObject({ text: BOT_GROUP_HELD_TEXT })
  expect(t.cards().map(({ status }) => status)).toEqual(['declined', 'open'])
  expect(t.sent).toEqual([])
})

it('has one card for the same call, however often it is made or asked for', async () => {
  const t = await setup()
  const first = await t.ask()
  await first.call()
  await first.call()
  await first.call('another-id')
  await first.end()
  const second = await t.ask()
  expect((await second.call()).isError).toBe(true)
  expect(t.cards()).toHaveLength(1)
})

it('takes the card back when the answer is stopped before it ended', async () => {
  const t = await setup()
  const turn = await t.ask()
  await turn.call()
  turn.stop.abort(new Error('someone joined'))
  await expect(turn.answer).rejects.toThrow('someone joined')
  await flush()
  expect(t.cards()).toMatchObject([{ status: 'withdrawn' }])
  await expect(t.tap()).rejects.toBeDefined()
  expect(t.sent).toEqual([])
})

it.each([[true, 'open'], [false, 'withdrawn']] as const)('after a restart keeps the card only of an answer that had ended: %s', async (ended, status) => {
  const t = await setup()
  const turn = await t.ask()
  await turn.call()
  if (ended) await turn.end()
  await f.restart({ crashed: true })
  await flush()
  expect(t.cards()).toMatchObject([{ status }])
  expect(t.sent).toEqual([])
  if (!ended) return
  await t.tap()
  expect(t.sent).toEqual([ARGS])
})
