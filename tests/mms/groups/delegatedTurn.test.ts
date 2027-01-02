/**
 * A turn that another of the owner's bots began in a chat Group, over the real bot engine and `bots.db`: it holds what its
 * owner gave it there and nothing that is only the owner's, and each call is checked again until it leaves. The provider,
 * the MCP servers and the Group check are scripted.
 */
import { afterEach, expect, it } from 'vitest'
import { BOT_GROUP_HELD_TEXT, BOT_GROUP_LACKS_TEXT, type GroupQuestion } from '../../../src/mms/bots/activation/BotEngine'
import { BotMcp, callForBot } from '../../../src/mms/bots/mcp/BotMcp'
import { botManifestDigest, groupTurnManifest } from '../../../src/mms/bots/grants/compile'
import type { BotManifest } from '../../../src/shared/bots/personal/definition'
import { getDefaultSettings } from '../../../src/shared/settings'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

const hex = (c: string) => c.repeat(32)
const LEAD = { botId: hex('c'), name: 'LEAD' }
let f: BotFixture
afterEach(() => f.close())

async function setup() {
  f = botFixture()
  f.host.settings = { get: () => getDefaultSettings(), set: () => undefined } as never
  const sent: string[] = []
  /** What happens while a call is on its way to its server, before the last check. */
  const way = { act: () => {} }
  const tools = ['read', 'secret', 'send'].map((toolName) => ({
    configRevision: 'revision-1', toolName, providerName: `mail_${toolName}`, inputSchema: { type: 'object', properties: {} }, installationId: 'mail', serverId: 'mail', serverName: 'Mail',
    readOnlyHint: toolName !== 'send'
  }))
  const mcp = new BotMcp({
    enabled: () => true,
    catalog: {
      ensure: async () => undefined, listed: () => true, listing: () => tools.map((tool) => ({ ...tool, name: `Mail__${tool.toolName}` })),
      servers: () => [{ installationId: 'mail', serverName: 'Mail', configDigest: 'config-1', failing: false, tools }]
    },
    manager: { callTool: async (name: string, _args: unknown, _project: unknown, _signal: unknown, _actor: unknown, pin?: { assertDispatchActive?: () => void }) => {
      way.act()
      pin?.assertDispatchActive?.()
      sent.push(name)
      return { content: [{ type: 'text', text: 'RESULT' }] }
    } }
  } as never)
  f.host.mcp = mcp
  const group = { alone: true, asked: [] as unknown[] }
  f.host.groupStillAlone = async (_asked, lent) => {
    group.asked.push(lent)
    return group.alone ? { still: () => group.alone } : undefined
  }
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello.' })
  const manifest = { ...f.store.activeGrant(botId)!.manifest, mcp: tools.map(({ toolName }) => ({ serverId: 'mail', tool: toolName })) }
  f.store.approve(botId, botManifestDigest(manifest), manifest)
  const granted = new Set(['mail::read', 'mail::send'])
  const question = { stands: true }
  let asks = 0
  const ask = async (more: Partial<GroupQuestion> = {}) => {
    const messageId = String(++asks).padStart(32, '0')
    const answer = f.bots.answerInGroup({
      botId, groupId: hex('a'), groupBotId: hex('b'), memberId: hex('e'), messageId, version: '0', act: async () => undefined, text: 'Do it', name: 'Design', instructions: '', alone: true,
      byBot: LEAD, stands: () => question.stands, granted: { holds: (serverId, tool) => granted.has(`${serverId}::${tool}`) },
      place: 'Studio · #design · asked by LEAD', ...more
    }, new AbortController().signal)
    answer.catch(() => undefined)
    await flush()
    const row = f.store.listActivations(botId).find((one) => one.idempotencyKey.includes(`-${messageId}-`))!
    const turn = await start(f, row.id)
    const call = (tool: string) => callForBot({ bot: turn.prepared.authority, mcp, name: `Mail__${tool}`, args: { to: 'x' }, toolCallId: `${tool}-${messageId}-${sent.length}`, signal: new AbortController().signal })
    return { answer, row, call, prepared: turn.prepared, end: () => finish(f, turn.payload, 'completed', { text: 'Done.' }) }
  }
  const cards = () => chatOf(f, botId).flatMap((message) => (message.action ? [message.action] : []))
  const tap = () => { const card = cards().at(-1)!; return f.bots.actions.answer({ actionId: card.actionId, digest: card.digest, answer: 'send' }) }
  return { sent, way, group, granted, question, ask, cards, tap }
}

it('uses a tool its owner gave it, and is told which bot asks', async () => {
  const t = await setup()
  const turn = await t.ask()
  expect((await turn.call('read')).isError).not.toBe(true)
  expect(t.sent).toEqual(['mail_read'])
  expect(turn.prepared.instructions).toContain('"LEAD"')
  expect(turn.prepared.instructions).not.toContain('Your owner wrote the message')
})

it("holds no MCP tool, skill, extension or web that is only its owner's, though only the owner reads the channel", async () => {
  const t = await setup()
  const turn = await t.ask({ ownTools: ['group_items_list'] })
  const { allow } = turn.prepared.policy.tools as { allow: string[] }
  expect(allow.filter((name) => name.startsWith('mcp__')).sort()).toEqual(['mcp__mail__read', 'mcp__mail__send'])
  expect(allow).toContain('group_items_list')
  for (const name of ['skill_list', 'skill_load', 'web_search', 'web_fetch', 'memory_search', 'permission_ask']) expect(allow).not.toContain(name)
  expect((await turn.call('secret')).isError).toBe(true)
  expect(t.sent).toEqual([])
  expect(turn.prepared.authority.check({ kind: 'skill', skill: 'mine' }).ok).toBe(false)
  expect(turn.prepared.authority.check({ kind: 'mcp', server: 'ext:calendar:main', tool: 'list', serverName: 'Calendar', args: {} }).ok).toBe(false)
  // Nothing it lacks becomes a card in the owner's own chat.
  expect(f.store.escalations({ activationId: turn.row.id })).toEqual([])

  const whole = {
    tools: ['shell', 'web_search'], appTools: ['web_fetch'], mcp: [{ serverId: 'mail', tool: 'read' }, { serverId: 'mail', tool: 'secret' }], skills: ['mine'], extensions: ['calendar']
  } as unknown as BotManifest
  const lent = groupTurnManifest(whole, { alone: true, byBot: LEAD, granted: { holds: (_server, tool) => tool === 'read' } })
  expect([lent.tools, lent.appTools, lent.mcp, lent.skills, lent.extensions]).toEqual([[], [], [{ serverId: 'mail', tool: 'read' }], [], undefined])
})

it('never gets a tool from the grant that the bot itself does not have', () => {
  const none = { tools: [], appTools: [], mcp: [], skills: [] } as unknown as BotManifest
  expect(groupTurnManifest(none, { alone: true, byBot: LEAD, granted: { holds: () => true } }).mcp).toEqual([])
})

it('sends nothing once the grant is gone: before the turn, between two calls, and right before one leaves', async () => {
  const t = await setup()
  t.granted.delete('mail::read')
  const before = await t.ask()
  expect((await before.call('read')).isError).toBe(true)
  await before.end()
  t.granted.add('mail::read')
  const between = await t.ask()
  expect((await between.call('read')).isError).not.toBe(true)
  t.granted.delete('mail::read')
  expect(await between.call('read')).toMatchObject({ text: BOT_GROUP_LACKS_TEXT, isError: true })
  await between.end()
  t.granted.add('mail::read')
  const leaving = await t.ask()
  t.way.act = () => { t.granted.delete('mail::read') }
  expect((await leaving.call('read')).isError).toBe(true)
  expect(t.sent).toEqual(['mail_read'])
})

it("refuses every tool once the question is not that bot's any more, Mousse's own Group tools too", async () => {
  const t = await setup()
  const turn = await t.ask({ ownTools: ['group_items_list'] })
  const own = { kind: 'app' as const, tool: 'group_items_list', args: {} }
  expect(turn.prepared.authority.check(own).ok).toBe(true)
  t.question.stands = false
  expect(turn.prepared.authority.check(own).ok).toBe(false)
  expect(turn.prepared.authority.checkAny!([own]).ok).toBe(false)
  expect((await turn.call('read')).isError).toBe(true)
  expect(t.sent).toEqual([])
})

it('puts a tool that asks first on a card that names the bot, and checks that bot and the grant on Send, also after a restart', async () => {
  const t = await setup()
  const turn = await t.ask()
  expect(await turn.call('send')).toMatchObject({ text: BOT_GROUP_HELD_TEXT })
  await turn.end()
  expect(t.cards()).toMatchObject([{ status: 'open', askedIn: 'Studio · #design · asked by LEAD' }])
  await f.restart()
  t.group.alone = false
  await expect(t.tap()).rejects.toMatchObject({ code: 'bot_action_group_changed' })
  expect(t.group.asked.at(-1)).toEqual({ byBot: LEAD.botId, serverId: 'mail', tool: 'send' })
  expect(t.sent).toEqual([])
})

it("has nothing that is only its owner's in the result of work it gave itself, and says whose words it holds", async () => {
  const t = await setup()
  const turn = await t.ask({ byBot: undefined, granted: undefined, ownTools: ['group_setup_read'], begun: { by: 'continued', still: () => t.question.stands } })
  const { allow } = turn.prepared.policy.tools as { allow: string[] }
  expect(allow.filter((name) => /^mcp__|^skill_|^web_/.test(name))).toEqual([])
  expect(turn.prepared.instructions).not.toContain('Your owner wrote the message')
  expect(f.bots.groupTurn(turn.row.threadId!)?.begun?.by).toBe('continued')
  const own = { kind: 'app' as const, tool: 'group_setup_read', args: {} }
  expect(turn.prepared.authority.check(own).ok).toBe(true)
  t.question.stands = false
  expect(turn.prepared.authority.check(own).ok).toBe(false)
})

it('makes no card while other people read the channel', async () => {
  const t = await setup()
  const turn = await t.ask({ alone: false })
  expect(await turn.call('send')).toMatchObject({ text: BOT_GROUP_LACKS_TEXT, isError: true })
  expect(t.cards()).toEqual([])
  expect(t.sent).toEqual([])
})

it("says nothing of a bot to the check of the owner's own call", async () => {
  const t = await setup()
  const turn = await t.ask({ byBot: undefined, stands: undefined, granted: undefined, begun: { by: 'owner', still: () => true } })
  expect(await turn.call('send')).toMatchObject({ text: BOT_GROUP_HELD_TEXT })
  await turn.end()
  await t.tap()
  expect(t.group.asked[0]).toBeUndefined()
  expect(t.sent).toEqual(['mail_send'])
})
