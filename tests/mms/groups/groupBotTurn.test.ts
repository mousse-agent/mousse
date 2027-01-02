/**
 * The owner's question to their personal bot in a chat Group, over the real bot engine and `bots.db`; the provider is
 * scripted. What the turn holds, that nothing of it reaches the private chat, and how it ends when it is stopped.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { BOT_GROUP_SETUP_TOOLS } from '../../../src/shared/bots/personal/manifest'
import { BOT_GROUP_LACKS_TEXT, type GroupQuestion } from '../../../src/mms/bots/activation/BotEngine'
import { groupTurnManifest } from '../../../src/mms/bots/grants/compile'
import type { BotManifest } from '../../../src/shared/bots/personal/definition'
import { appToolRegistry, fakeAppToolHost } from '../../run/appToolsFixture'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

const hex = (c: string) => c.repeat(32)
let f: BotFixture
let bot: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  bot = (await createBot(f, { name: 'Notes', description: 'PRIVATEROLE of mine', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const question = (more: Partial<GroupQuestion> = {}): GroupQuestion => ({
  botId: bot, groupId: hex('a'), groupBotId: hex('b'), memberId: hex('e'), messageId: hex('1'), version: '0', act: async () => undefined,
  text: 'GROUPWORD please', name: 'Helper', instructions: 'Text for the Group', alone: false, begun: { by: 'owner', still: () => true }, ...more
})
const groupTurn = () => f.store.listActivations(bot).find((row) => row.idempotencyKey.startsWith('botmsg:group-'))!
async function ask(signal: AbortSignal, more?: Partial<GroupQuestion>) {
  const answer = f.bots.answerInGroup(question(more), signal)
  answer.catch(() => undefined)
  await flush()
  return { answer, ...(await start(f, groupTurn().id)) }
}

it('answers with several messages and keeps all of it out of the private chat', async () => {
  const { answer, payload, prepared } = await ask(new AbortController().signal)
  expect(prepared.prompt).toBe('GROUPWORD please')
  expect(prepared.unwritten).toBe(true)
  expect(prepared.steer).toBeUndefined()
  expect(prepared.instructions).toContain('Text for the Group')
  expect(prepared.instructions).not.toContain('PRIVATEROLE')
  await finish(f, payload, 'completed', { text: 'GROUPWORD one\n[NEXT MESSAGE]\nGROUPWORD two' })
  expect(await answer).toBe('GROUPWORD one\n[NEXT MESSAGE]\nGROUPWORD two')
  expect(JSON.stringify([chatOf(f, bot), f.bots.service.chatList(bot), f.bots.searchBotChats('GROUPWORD', 10)])).not.toContain('GROUPWORD')
})

it('tells its owner once in the private chat that it waits in a Group, with nothing of the Group but its name', () => {
  const waits = () => chatOf(f, bot).filter((message) => JSON.stringify(message).includes('I wait there for a word from you'))
  f.bots.groupWaits(bot, 'one', 'Launch\n“team”')
  f.bots.groupWaits(bot, 'one', 'Another name')
  expect(waits()).toHaveLength(1)
  expect(JSON.stringify(waits()[0])).toContain('in the Group “Launch team” for as long as I may')
  f.bots.groupWaits(bot, 'two', 'Launch team')
  expect(waits()).toHaveLength(2)
  expect(() => f.bots.groupWaits('no-such-bot', 'one', 'Launch team')).not.toThrow()
})

it('gives the run what is attached to the question, and keeps none of it', async () => {
  const images = [{ name: 'shot.png', mimeType: 'image/png', data: 'UElYRUxT' }]
  const { answer, payload, prepared } = await ask(new AbortController().signal, { given: { text: 'GROUPWORD please\n\nFILEWORD', images } })
  expect(prepared.prompt).toBe('GROUPWORD please')
  expect(await prepared.inlineImages!(new AbortController().signal)).toEqual({ prompt: 'GROUPWORD please\n\nFILEWORD', images })
  await finish(f, payload, 'completed', { text: 'seen' })
  expect(await answer).toBe('seen')
  expect(JSON.stringify([groupTurn(), chatOf(f, bot), f.bots.service.chatList(bot)])).not.toMatch(/FILEWORD|UElYRUxT/)
})

it("holds none of the owner's private tools, and asks for none in the private chat", async () => {
  const { prepared } = await ask(new AbortController().signal, { alone: true })
  const { allow } = prepared.policy.tools as { allow: string[] }
  for (const tool of ['memory_search', 'memory_save', 'thread_read', 'thread_create', 'secret_request', 'bot_send', 'work_start', 'permission_ask', 'question_ask'])
    expect(allow).not.toContain(tool)
  expect(prepared.authority.secretFetch).toBeUndefined()
  expect(prepared.authority.heldOnly).toBe(true)
  const refused = prepared.authority.check({ kind: 'app', tool: 'memory_save', args: {} })
  expect(refused.ok).toBe(false)
  expect(refused).toHaveProperty('refused')
  expect(f.store.escalations({ activationId: groupTurn().id })).toEqual([])
  expect(groupTurn().status).toBe('running')
})

it('is shown the tools it holds and no others', () => {
  const { registry } = appToolRegistry(f.runs, fakeAppToolHost().host)
  const names = (held: string[], more: object = {}) => registry.listFor({ readOnly: false, threadId: 'g', botRole: 'activation', botTurnTools: new Set(held), ...more }).map((tool) => tool.name)
  const shown = names([])
  expect(shown.length).toBeGreaterThan(5)
  expect(names([shown[0]!], { botHeldOnly: true })).toEqual([shown[0]])
  expect(names([], { botHeldOnly: true })).toEqual([])
})

it('gives private results only where the owner reads alone', () => {
  const manifest = {
    tools: ['shell', 'read', 'web_search'], appTools: ['web_fetch', 'make_image', 'threads', 'browser'],
    mcp: [{ serverId: 'mail', tool: 'read' }], skills: ['mine'], extensions: ['calendar']
  } as unknown as BotManifest
  const shared = groupTurnManifest(manifest, { alone: false })
  expect([shared.tools, shared.mcp, shared.skills, shared.extensions]).toEqual([[], [], [], undefined])
  expect([...shared.appTools].sort()).toEqual(['web_fetch', 'web_search'])
  const alone = groupTurnManifest(manifest, { alone: true, begun: { by: 'owner', still: () => true } })
  expect([alone.tools, alone.mcp, alone.skills, alone.extensions]).toEqual([[], manifest.mcp, ['mine'], ['calendar']])
  expect([...alone.appTools].sort()).toEqual(['web_fetch', 'web_search'])
  // Not proven to be the owner's words, or a bot's answer to work the bot gave: none of what is only the owner's.
  for (const begun of [undefined, { by: 'continued' as const, still: () => true }]) {
    const other = groupTurnManifest(manifest, { alone: true, begun })
    expect([other.tools, other.mcp, other.skills, other.extensions]).toEqual([[], [], [], undefined])
    expect(other.appTools.length > 0).toBe(begun === undefined)
  }
})

it('keeps no web in a turn that holds other channels\' words that must not leave', () => {
  const manifest = { tools: [], appTools: ['web_fetch', 'web_search', 'make_image'], mcp: [{ serverId: 'mail', tool: 'read' }], skills: [] } as unknown as BotManifest
  const owner = { by: 'owner' as const, still: () => true }
  // Shared channel, the owner's own words, no other channel: the web stays.
  expect([...groupTurnManifest(manifest, { alone: false, begun: owner }).appTools].sort()).toEqual(['web_fetch', 'web_search'])
  // With the words of other channels: none, alone or not, and the MCP tools the owner gave are kept.
  for (const alone of [false, true]) {
    const held = groupTurnManifest(manifest, { alone, begun: owner, noWeb: true, granted: { holds: () => true } })
    expect(held.appTools).toEqual([])
    expect(held.mcp).toEqual(manifest.mcp)
  }
})

it.each([[true, true, 1], [false, false, undefined]] as const)("has the owner's servers in its only turn even when they were not read yet, where the owner reads alone: %s", async (alone, holds, waited) => {
  let read = false
  const calls: string[] = []
  f.host.mcp = {
    warm: async () => {
      await new Promise((resolve) => setImmediate(resolve))
      read = true
    },
    listed: () => read,
    servers: () => {
      calls.push(read ? 'read' : 'cold')
      const tool = { tool: 'read_mail', relayName: 'mail__read_mail', providerName: 'mcp__mail__read_mail', description: '', inputSchema: {}, readOnlyHint: true }
      return read ? [{ serverId: 'mail.1', installationId: 'mail', name: 'Mail', tools: [tool], unusable: [], failing: false, starting: false }] : []
    },
    offered: () => []
  } as never
  const { prepared } = await ask(new AbortController().signal, { alone })
  const { allow } = prepared.policy.tools as { allow: string[] }
  expect(allow.some((name) => name.includes('read_mail'))).toBe(holds)
  if (waited) expect(calls.at(-1)).toBe('read')
})

it("refuses the owner's servers, also to read, once the turn no longer stands as the owner's own", async () => {
  const tool = { tool: 'read_mail', relayName: 'mail__read_mail', providerName: 'mcp__mail__read_mail', description: '', inputSchema: {}, readOnlyHint: true }
  f.host.mcp = {
    warm: async () => undefined,
    listed: () => true,
    servers: () => [{ serverId: 'mail.1', installationId: 'mail', name: 'Mail', tools: [tool], unusable: [], failing: false, starting: false }],
    offered: () => []
  } as never
  let stands = true
  const { prepared } = await ask(new AbortController().signal, { alone: true, begun: { by: 'owner', still: () => stands } })
  const call = { kind: 'mcp', server: 'mail.1', tool: 'read_mail', serverName: 'Mail', args: {} } as const
  expect(prepared.authority.check(call)).toEqual({ ok: true })
  stands = false
  expect(prepared.authority.check(call)).toEqual({ ok: false, refused: { text: BOT_GROUP_LACKS_TEXT, askId: '' } })
  // It stands again: the check is read at each call, not once.
  stands = true
  expect(prepared.authority.check(call)).toEqual({ ok: true })
})

it.each([true, undefined] as const)('can propose changes to that Group only where it was given the tools for it, as the bot of that Group: %s', async (given) => {
  const { payload, prepared } = await ask(new AbortController().signal, given && { ownTools: BOT_GROUP_SETUP_TOOLS })
  const { allow } = prepared.policy.tools as { allow: string[] }
  expect(allow.filter((name) => name.startsWith('group_setup')).sort()).toEqual(given ? [...BOT_GROUP_SETUP_TOOLS].sort() : [])
  expect(prepared.authority.check({ kind: 'app', tool: 'group_setup_propose', args: {} }).ok).toBe(given === true)
  expect(f.bots.groupTurn(payload.threadId)).toEqual({ groupId: hex('a'), by: hex('b'), activationId: groupTurn().id, begun: { by: 'owner', still: expect.any(Function) } })
  await finish(f, payload, 'completed', { text: 'ok' })
  expect(f.bots.groupTurn(payload.threadId)).toBeUndefined()
})

it('stops with whoever asked, and refuses what its tools would do after', async () => {
  const stop = new AbortController()
  const { answer, payload, prepared } = await ask(stop.signal)
  stop.abort(new Error('the Group changed'))
  await expect(answer).rejects.toThrow('the Group changed')
  expect(groupTurn().status).toBe('cancelled')
  expect(prepared.authority.check({ kind: 'app', tool: 'web_search', args: {} }).ok).toBe(false)
  await finish(f, payload, 'interrupted', { text: 'late' })
  expect(JSON.stringify(chatOf(f, bot))).not.toContain('late')
})

it('ends without an answer when the turn fails, and leaves the bot free', async () => {
  const { answer, payload } = await ask(new AbortController().signal)
  await finish(f, payload, 'failed', { outcome: { error: 'no quota' } })
  await expect(answer).rejects.toThrow()
  await f.bots.service.chatSend({ botId: bot, text: 'Hi', clientRequestId: 'own' })
  await flush()
  expect(f.store.laneActivations(bot, 'chat', ['running'])).toHaveLength(1)
})

it('never goes on by itself after a restart', async () => {
  await ask(new AbortController().signal)
  await f.restart({ crashed: true })
  await flush()
  expect(groupTurn().status).toBe('paused')
  expect(f.runs.store.listNonTerminalRuns()).toEqual([])
})
