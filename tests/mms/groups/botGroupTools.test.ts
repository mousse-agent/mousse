/**
 * What a bot may use when someone mentions it in a Group: what its owner chose for that Group, and nothing else. Over the
 * real bot engine, a real `bots.db`, the real bindings file and the real MCP call path; the provider and the app are
 * scripted.
 *
 * - none chosen: only a question to the channel (`botQuestions.test.ts`), though the bot's own chat has all of it
 * - each choice gives only itself, only in its Group, and only while the person may mention the bot
 * - an app only reads: a tool that acts is refused, and no card is raised
 * - folders: only those the owner named, to read; never the bot's own files folder, nor the whole computer
 * - taken back while the bot answers: the next call is refused, and one still connecting is never sent
 * - kept across a restart, and by a change of who may mention it; another bot starts with none
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import type { McpToolDescriptor } from '../../../src/shared/integrations'
import { BotMcp, callForBot } from '../../../src/mms/bots/mcp/BotMcp'
import { BotBindings } from '../../../src/mms/groups/bots/bindings'
import { registerGroupBotBindings } from '../../../src/mms/groups/registerMethods'
import { botFileTools } from '../../../src/mms/run/mcp/appTools/botFiles'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

// Bots answer in a Group only in a build with Groups.
vi.mock('../../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: true }))

const hex = (c: string) => c.repeat(32)
const [here, elsewhere, groupBot, otherBot, owner, member] = ['a', 'b', 'c', 'd', 'e', 'f'].map(hex)

let f: BotFixture
let dir: string
let bindings: BotBindings
let domains: DomainHandlerRegistry
let bot: string
let sent: string[]
/** Apps connect when they are first used. */
let connected: boolean
let beforeSend: (() => void) | undefined
let n = 0

const tool = (name: string, readOnlyHint?: boolean): McpToolDescriptor => ({
  id: `srv-mail:${name}`, serverId: 'mousse:srv-mail', installationId: 'srv-mail', serverName: 'Mail', toolName: name,
  providerName: `mcp__Mail__${name}`, description: name, inputSchema: { type: 'object', properties: {} }, readOnlyHint, configRevision: 'r1'
})
const TOOLS = [tool('search_mail', true), tool('send_mail', false), tool('list_mail')]

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'group-tools-')))
  bindings = new BotBindings(join(dir, 'bindings.json'))
  f = botFixture()
  sent = []
  connected = false
  beforeSend = undefined
  f.host.mcp = new BotMcp({
    catalog: {
      ensure: async () => void (connected = true),
      servers: () => !connected ? [] : [{ installationId: 'srv-mail', serverName: 'Mail', tools: TOOLS, failing: false, starting: false }],
      listing: () => TOOLS.map((t) => ({ name: `Mail__${t.toolName}`, description: '', inputSchema: t.inputSchema!, installationId: 'srv-mail', serverName: 'Mail', toolName: t.toolName, providerName: t.providerName }))
    },
    manager: {
      callTool: async (name: string, _args: unknown, _project: unknown, _signal: unknown, _actor: unknown, pin: { assertDispatchActive(): void }) => {
        // The server connected: the last check is made now, right before the call goes out.
        beforeSend?.()
        pin.assertDispatchActive()
        sent.push(name)
        return { content: [{ type: 'text', text: 'mail' }] } as never
      }
    } as never,
    enabled: () => true
  })
  f.host.groupTools = (turn) => bindings.toolsFor(turn)
  f.host.instructions = (told) => JSON.stringify({ files: told.fileAccess ?? null, own: told.filesFolder ?? null, web: told.allowed?.web, mcp: told.allowed?.mcp ?? [] })
  await f.bots.reconcileOnStartup()
  bot = (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId
  domains = new DomainHandlerRegistry()
  registerGroupBotBindings(domains, async () => ({
    bindings,
    groups: { call: async () => ({ bots: [{ botId: groupBot }] }) } as never,
    localBot: (id) => id === bot || id === 'second',
    tools: (id) => f.bots.groupToolOptions(id)
  }))
})
afterEach(() => {
  f.close()
  rmSync(dir, { recursive: true, force: true })
})

const fileTool = (name: string) => botFileTools().find((t) => t.name === name)!
const window = { connection: { id: 'w', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 } } }
const call = (method: string, params: unknown, caller: unknown = window) => domains.dispatch(caller as never, method as never, params as never) as Promise<never>
const people = (over: object = {}) => call('groups.bots.bindings.set', { groupId: here, botId: groupBot, mousseBotId: bot, allowed: [owner, member], ...over })
const switchTools = (on: unknown, off: unknown = [], caller?: unknown) => call('groups.bots.bindings.tools.set', { groupId: here, botId: groupBot, mousseBotId: bot, on, off }, caller)
/** The people, and exactly these tools when given. */
async function choose(tools?: string[], over: object = {}) {
  await people(over)
  if (tools) await switchTools(tools, (bindings.list()[0]!.tools ?? []).filter((id) => !tools.includes(id)))
}
const appId = async () => ((await call('groups.bots.bindings.tools', { mousseBotId: bot })) as { tools: { id: string; kind: string }[] }).tools.find((t) => t.kind === 'app')!.id

/** The turn a mention starts, as its provider gets it. */
async function mentioned({ groupId = here, by = member, bot: named = groupBot } = {}) {
  await f.bots.receiveBotMessage({
    botId: bot, from: { node: `group-${groupId}`, botId: by, name: 'A Group member', chain: 0 }, message: 'hi',
    messageId: `${named}-${(++n).toString(16).padStart(32, '0')}`, device: { limit: 'ask' }, origin: 'webhook'
  })
  await flush()
  const row = f.store.laneActivations(bot, 'chat', ['running']).find((a) => a.idempotencyKey.startsWith('botmsg:group-'))!
  const turn = await start(f, row.id)
  const { authority } = turn.prepared
  return {
    ...turn,
    allow: turn.prepared.policy.tools!.allow!,
    may: (name: string) => authority.check({ kind: 'app', tool: name, args: {} }).ok,
    mail: (name: string) => callForBot({ bot: authority, name: `Mail__${name}`, args: {}, mcp: f.host.mcp!, signal: new AbortController().signal } as never),
    read: (path: string) => fileTool('files_read').handler({ path }, { turn: { bot: authority }, signal: new AbortController().signal } as never) as Promise<{ text: string; isError?: boolean }>,
    write: (path: string) => fileTool('files_write').handler({ path, content: 'y' }, { turn: { bot: authority }, signal: new AbortController().signal } as never) as Promise<{ text: string; isError?: boolean }>,
    end: () => finish(f, turn.payload, 'completed', { text: 'Done.' }),
    asks: () => f.store.escalations({ activationId: row.id }).length
  }
}

describe('what a bot may use in a Group', () => {
  it('is nothing until its owner chooses, though its own chat has it', async () => {
    await choose()
    const turn = await mentioned()
    expect(turn.allow).toEqual(['question_ask'])
    expect([turn.may('web_search'), turn.may('files_read'), turn.may('thread_list')]).toEqual([false, false, false])
    expect((await turn.mail('search_mail')).isError).toBe(true)
    expect(sent).toEqual([])
    expect(turn.asks()).toBe(0)
    await turn.end()
    await f.bots.service.chatSend({ botId: bot, text: 'Hi', clientRequestId: 'own' })
    const own = await start(f, f.store.laneActivations(bot, 'chat', ['running'])[0]!.id)
    expect(own.prepared.policy.tools!.allow).toEqual(expect.arrayContaining(['web_search', 'files_read', 'permission_ask']))
  })

  it('is only what was chosen, only in that Group, for that Group bot and for people who may mention it', async () => {
    await choose(['web'])
    const chosen = await mentioned()
    expect([...chosen.allow].sort()).toEqual(['question_ask', 'web_fetch', 'web_search'])
    expect([chosen.may('web_search'), chosen.may('files_read')]).toEqual([true, false])
    await chosen.end()
    for (const other of [{ groupId: elsewhere }, { bot: otherBot }, { by: hex('9') }]) {
      const turn = await mentioned(other)
      expect(turn.allow, JSON.stringify(other)).toEqual(['question_ask'])
      expect(turn.may('web_search')).toBe(false)
      await turn.end()
    }
  })

  it('lets an app only read: what acts is not offered, and asking for it raises no card', async () => {
    await choose([await appId()])
    const turn = await mentioned()
    expect(turn.prepared.authority.mcpTools?.map((t) => t.tool)).toEqual(['search_mail'])
    const read = await turn.mail('search_mail')
    expect(read.isError, read.text).not.toBe(true)
    for (const refused of ['send_mail', 'list_mail']) expect((await turn.mail(refused)).isError, refused).toBe(true)
    // Offered by its own name: a Group turn has no catalogue to reach it through.
    expect(turn.allow.filter((name) => !name.startsWith('mcp__'))).toEqual(['question_ask'])
    expect(sent).toEqual(['mcp__Mail__search_mail'])
    expect(turn.asks()).toBe(0)
    expect(JSON.parse(turn.prepared.instructions!.split('\n')[0]!)).toMatchObject({ web: false, mcp: ['Mail'] })
  })

  it("reads only the folders the owner named: not the bot's own files, not the whole computer, and never writes", async () => {
    const [shared, secret] = ['shared', 'secret'].map((name) => join(dir, name))
    for (const folder of [shared, secret]) {
      mkdirSync(folder)
      writeFileSync(join(folder, 'a.txt'), 'x')
    }
    await f.bots.service.chatSend({ botId: bot, text: 'Hi', clientRequestId: 'own' })
    const mine = await start(f, f.store.laneActivations(bot, 'chat', ['running'])[0]!.id)
    const ownFolder = mine.prepared.instructions!.split('\n')[0]!
    await finish(f, mine.payload, 'completed', { text: 'Hello.' })
    const { setting } = f.bots.service.fileAccessGet(bot)
    const view = await f.bots.service.fileAccessSet(bot, { add: { path: shared, access: 'readWrite' } }, setting.revision)
    await choose(['folders'])
    const turn = await mentioned()
    expect([...turn.allow].sort()).toEqual(['files_list', 'files_read', 'question_ask'])
    const own = join(JSON.parse(ownFolder).own, 'attached.txt')
    mkdirSync(join(own, '..'), { recursive: true })
    writeFileSync(own, 'from the private chat')
    expect((await turn.read(join(shared, 'a.txt'))).text).toContain('x')
    const scratch = join(turn.prepared.scratch, 'a.txt')
    mkdirSync(turn.prepared.scratch, { recursive: true })
    writeFileSync(scratch, 'x')
    for (const refused of [turn.read(join(secret, 'a.txt')), turn.read(own), turn.read(scratch), turn.write(join(shared, 'a.txt'))]) expect((await refused).isError).toBe(true)
    expect(readFileSync(join(shared, 'a.txt'), 'utf8')).toBe('x')
    expect(turn.prepared.instructions).toContain('shared')
    expect(turn.prepared.instructions).toContain('"own":null')
    // Widened to the whole computer while it answers: that was never shared with the Group.
    await f.bots.service.fileAccessSet(bot, { add: { path: secret, scope: 'wholeComputer', access: 'read' } }, view.setting.revision)
    expect(f.bots.service.fileAccessGet(bot).setting.scope.kind).toBe('wholeComputer')
    expect((await turn.read(join(secret, 'a.txt'))).isError).toBe(true)
    expect((await f.bots.groupToolOptions(bot)).map((t) => t.kind)).not.toContain('folders')
  })

  it('stops at the next call once it is taken back, also for a call still connecting', async () => {
    const app = await appId()
    await choose(['web', app])
    const turn = await mentioned()
    expect(turn.may('web_fetch')).toBe(true)
    await choose([app])
    expect(turn.may('web_fetch')).toBe(false)
    let connected = false
    beforeSend = () => {
      connected = true
      bindings.set({ groupId: here, botId: groupBot, mousseBotId: bot, allowed: [owner, member] })
    }
    expect((await turn.mail('search_mail')).isError).toBe(true)
    expect(connected).toBe(true)
    expect(sent).toEqual([])
    beforeSend = undefined
    // Given back, then the person is taken off.
    await choose(['web'])
    expect(turn.may('web_fetch')).toBe(true)
    await choose(undefined, { allowed: [owner] })
    expect(turn.may('web_fetch')).toBe(false)
  })

  it.each([['tools', 'web'], ['tools', { 0: 'web', length: 1 }], ['tools', null], ['allowed', `${member},${owner}`]])('is nothing when the saved %s is not a list (%j)', async (field, value) => {
    await choose(['web'])
    const saved = JSON.parse(readFileSync(join(dir, 'bindings.json'), 'utf8'))
    saved.bindings[0][field] = value
    writeFileSync(join(dir, 'bindings.json'), JSON.stringify(saved))
    const turn = await mentioned()
    expect(turn.allow).toEqual(['question_ask'])
    expect(turn.may('web_search')).toBe(false)
  })

  it('changes only what was switched: not the people, nor a tool the window could not show', async () => {
    const app = await appId()
    await choose([app])
    await people({ allowed: [owner] })
    await switchTools(['web'])
    expect(bindings.list()).toEqual([{ groupId: here, botId: groupBot, mousseBotId: bot, allowed: [owner], tools: [app, 'web'] }])
  })

  it('is kept across a restart and by a change of people, and never passes to another bot', async () => {
    await choose(['web'])
    await choose(undefined, { allowed: [owner] })
    const kept = () => new BotBindings(join(dir, 'bindings.json')).list()[0]!.tools
    expect(kept()).toEqual(['web'])
    await choose(undefined, { mousseBotId: 'second' })
    expect(kept()).toBeUndefined()
    await choose(['web'])
    await choose([])
    expect(kept()).toBeUndefined()
  })

  it("offers only what the bot may use, to its owner's own window", async () => {
    const offered = async () => ((await call('groups.bots.bindings.tools', { mousseBotId: bot })) as { tools: { kind: string }[] }).tools.map((t) => t.kind)
    connected = false
    expect(await offered()).toEqual(['web', 'app'])
    await expect(call('groups.bots.bindings.tools', { mousseBotId: 'not-mine' })).rejects.toMatchObject({ code: 'access_denied' })
    for (const connection of [{ ...window.connection, clientType: 'bridge' }, { ...window.connection, bridgeCaller: true }])
      await expect(switchTools(['web'], [], { connection })).rejects.toMatchObject({ code: 'access_denied' })
    for (const tools of [['shell'], ['threads'], ['web', 'web'], 'web']) await expect(switchTools(tools)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(people({ tools: ['web'] })).rejects.toMatchObject({ code: 'invalid_params' })
    // Not bound: there is nothing to switch on for.
    await expect(switchTools(['web'])).rejects.toMatchObject({ code: 'stale_revision' })
    expect(bindings.list()).toEqual([])
  })
})
