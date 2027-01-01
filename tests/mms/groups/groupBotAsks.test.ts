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

/** `free`: the owner turned Asks First off. */
async function setup({ free = false, readOnlyHint }: { free?: boolean; readOnlyHint?: boolean } = {}) {
  f = botFixture()
  const settings = getDefaultSettings()
  if (free) settings.experimental.botAsksFirstOff = true
  f.host.settings = { get: () => settings, set: () => undefined } as never
  const sent: unknown[] = []
  /** What happens while the call is on its way to its server, before the last check. */
  const way = { act: () => {} }
  const tool = { configRevision: 'revision-1', toolName: 'send', providerName: 'mail_send', inputSchema: { type: 'object', properties: {} }, ...(readOnlyHint === undefined ? {} : { readOnlyHint }), installationId: 'mail', serverId: 'mail', serverName: 'Mail' }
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
  const manifest = { ...f.store.activeGrant(botId)!.manifest, mcp: [{ serverId: 'mail', tool: 'send', ...(free ? {} : { level: 'asks_first' as const }) }] }
  f.store.approve(botId, botManifestDigest(manifest), manifest)
  let asks = 0
  /** The owner asks in the Group, and the bot calls the tool. */
  const ask = async (more: Partial<GroupQuestion> = {}) => {
    const stop = new AbortController()
    const messageId = String(++asks).padStart(32, '0')
    const answer = f.bots.answerInGroup({
      botId, groupId: hex('a'), groupBotId: hex('b'), memberId: hex('e'), messageId, version: hex('7'), act: async () => undefined, text: 'Send it', name: 'Helper', instructions: '', alone: true, begun: { by: 'owner', still: () => true }, place: 'Solo Notes · #general', ...more
    }, stop.signal)
    answer.catch(() => undefined)
    await flush()
    const row = f.store.listActivations(botId).find((one) => one.idempotencyKey.includes(`-${messageId}-`))!
    const turn = await start(f, row.id)
    const call = (toolCallId = `call-${messageId}`) => callForBot({ bot: turn.prepared.authority, mcp, name: 'Mail__send', args: ARGS, toolCallId, signal: new AbortController().signal })
    return { answer, stop, row, call, prepared: turn.prepared, end: (text = 'It waits for you in our own chat.') => finish(f, turn.payload, 'completed', { text }) }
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
  expect(t.group.asked[0]).toEqual({ groupId: hex('a'), groupBotId: hex('b'), memberId: hex('e'), messageId: '1'.padStart(32, '0'), version: hex('7') })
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

it.each([
  ['the question still stands', undefined, undefined, true, 1],
  ['the question was edited', 'Nothing was sent: it was edited.', undefined, false, 1],
  ['it only reads', 'Nothing was sent: it was edited.', true, true, 0]
])('makes a call that needs no OK right after the Group was asked: %s', async (_, instead, readOnlyHint, goes, looks) => {
  const t = await setup({ free: true, readOnlyHint })
  let looked = 0
  const turn = await t.ask({ act: async () => (looked++, instead) })
  expect((await turn.call()).text).toContain(goes ? 'PRIVATERESULT' : instead)
  expect([t.sent, t.cards(), looked]).toEqual([goes ? [ARGS] : [], [], looks])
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

it.each([['inside', 540_000, true], ['outside', 660_000, false]] as const)('sends an approved call that waited for the Group only %s ten minutes from Send, also after a restart', async (_, elapsed, goes) => {
  const t = await setup()
  const turn = await t.ask()
  await turn.call()
  await turn.end()
  const tapped = f.clock.now
  // The Group can be checked as the owner presses Send, and no more right after.
  const check = f.host.groupStillAlone!
  let first = true
  f.host.groupStillAlone = async (asked) => {
    const held = await check(asked)
    if (first) t.group.state = 'away'
    first = false
    return held && { still: () => true }
  }
  await t.tap()
  expect(t.cards()).toMatchObject([{ status: 'approved' }])
  expect(f.bots.nextDueAt(t.botId)).toBe(new Date(tapped + 600_000).toISOString())
  f.clock.now = tapped + 240_000
  await f.restart({ crashed: true })
  await flush()
  expect(t.sent).toEqual([])
  f.clock.now = tapped + elapsed
  t.group.state = 'alone'
  f.bots.fillMcpAsks()
  await flush()
  expect(t.sent).toEqual(goes ? [ARGS] : [])
  expect(t.cards()).toMatchObject([{ status: goes ? 'done' : 'failed' }])
})

it('sends nothing when checking the Group took longer than the ten minutes', async () => {
  const t = await setup()
  const turn = await t.ask()
  await turn.call()
  await turn.end()
  const check = f.host.groupStillAlone!
  let checks = 0
  f.host.groupStillAlone = async (asked) => {
    if (++checks === 2) f.clock.now += 600_000
    return check(asked)
  }
  await t.tap()
  expect(checks).toBe(2)
  expect(t.sent).toEqual([])
  expect(t.cards()).toMatchObject([{ status: 'failed' }])
})

it('gives a later question in the Group nothing of the call or of its private result', async () => {
  const t = await setup()
  const first = await t.ask()
  await first.call()
  await first.end()
  await t.tap()
  await flush()
  const result = f.store.listActivations(t.botId).find((row) => row.provenance === 'action_result')!
  const told = await start(f, result.id)
  expect(told.prepared.prompt).toContain('PRIVATERESULT')
  await finish(f, told.payload, 'completed', { text: 'It went out: PRIVATERESULT' })
  expect(JSON.stringify(chatOf(f, t.botId))).toContain('It went out: PRIVATERESULT')
  const later = await t.ask({ text: 'What came of it?' })
  const { prepared } = later
  // Each starts by clearing its own conversation, which is not the private chat's, and is refused when that was not done.
  expect(prepared.history).toBe('cleared')
  expect(prepared.replaced).toBeUndefined()
  expect(JSON.stringify([prepared.prompt, prepared.preamble, prepared.instructions])).not.toMatch(/PRIVATERESULT|Exact text|one@example/)
  await later.end('I only know this message.')
  expect(await later.answer).not.toContain('PRIVATERESULT')
})
