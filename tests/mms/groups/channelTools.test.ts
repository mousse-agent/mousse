/**
 * Which of the owner's MCP tools a bot has in a channel, over a real folder: who can give them, what ends them, and that a
 * repeat, a lost write or a stale window neither adds nor brings back one. The Group and the MCP servers are scripted.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChannelTools, readersDigest, readersOf, type ChannelToolsDeps, type ToolsBot } from '../../../src/mms/groups/tools/ChannelTools'
import { mcpGroupTools } from '../../../src/mms/groups/tools/mcpTools'
import { registerGroupTools } from '../../../src/mms/groups/tools/registerTools'
import { createToolsSection } from '../../../src/mms/groups/tools/section'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { needsSystemConsent } from '../../../src/shared/groupPermissions'
import type { ChannelInfo, GroupInfo } from '../../../src/shared/groups'
import type { GroupTool, GroupToolsChange } from '../../../src/shared/groupTools'
import { osVault } from '../../fixtures/osVault'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, CHANNEL, ME, ANN, BOT] = [1, 2, 10, 11, 100].map(hex) as [string, string, string, string, string]
const READ: GroupTool = { serverId: 'mail.1', tool: 'read', serverName: 'Mail', digest: 'a'.repeat(64) }
const SEND: GroupTool = { ...READ, tool: 'send', digest: 'b'.repeat(64) }
const bot: ToolsBot = { account: 'acc', groupId: GROUP, channelId: CHANNEL, memberId: ME, botId: BOT, mousseBotId: 'local' }
const place = { groupId: GROUP, channelId: CHANNEL, memberId: ME, botId: BOT }

let root: string
let account: string | undefined
let readers: string[]
let listed: GroupTool[]
let ready: boolean
let line: { do: string; still: boolean }
let vault: ReturnType<typeof osVault>
let locked: { protects?: boolean; answers?: boolean }

const access = () => ({
  info: { groupId: GROUP, revision: '1', myMemberId: ME, members: readers.map((memberId) => ({ memberId, name: memberId, role: 'member' })), bots: [{ botId: BOT, name: 'Design', ownerMemberId: ME, online: true }] } as unknown as GroupInfo,
  channel: { groupId: GROUP, channelId: CHANNEL, revision: '1', memberIds: readers, botIds: [BOT], isGeneral: false } as unknown as ChannelInfo
})
const open = (more: Partial<ChannelToolsDeps> = {}) => new ChannelTools({
  root, profileId: 'p1', owner: () => account, bot: () => bot, codec: () => vault,
  groups: { call: async (method: string) => (method === 'groups.info' ? access().info : access().channel) } as never,
  catalogue: { list: () => listed, find: (serverId, tool) => listed.find((one) => one.serverId === serverId && one.tool === tool), ready: () => ready },
  reporting: { permit: async () => ({ decision: { do: line.do }, still: () => line.still }) },
  ...more
})
const plain = ({ serverId, tool, digest }: GroupTool) => ({ serverId, tool, digest })
const base = (more: Partial<GroupToolsChange> = {}): GroupToolsChange => ({
  ...place, account: 'acc', opId: hex(900), expectedVersion: null, readers: readersDigest(readers), tools: [plain(READ)], ...more
})
const change = base
const holds = async (tools: ChannelTools, byBot = true, tool = READ) => (await tools.forTurn(bot, access(), byBot))?.holds(tool.serverId, tool.tool) ?? false

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'channel-tools-')), 'tools')
  account = 'acc'
  readers = [ME]
  listed = [READ, SEND]
  ready = true
  line = { do: 'go', still: true }
  locked = {}
  vault = osVault(locked)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  rmSync(join(root, '..'), { recursive: true, force: true })
  vi.restoreAllMocks()
})

it('gives nothing by default, then exactly what the owner chose, also after a restart', async () => {
  const tools = open()
  expect(await tools.forTurn(bot, access(), true)).toBeUndefined()
  await tools.save(change())
  for (const one of [tools, open()]) {
    expect(await holds(one)).toBe(true)
    expect(await holds(one, true, SEND)).toBe(false)
  }
  expect(readFileSync(join(root, readdirSync(root)[0]!)).toString('latin1')).not.toContain('mail.1')
})

it.each([
  ['the tool is another one', () => { listed = [{ ...READ, digest: 'c'.repeat(64) }] }],
  ['the tool is gone', () => { listed = [] }],
  ['the reporting lines changed', () => { line.still = false }],
  ['another account is signed in', () => { account = 'other' }]
])('ends within a turn once %s, and after a restart too', async (_, happens) => {
  const tools = open()
  await tools.save(change())
  const turn = (await tools.forTurn(bot, access(), true))!
  expect(turn.holds(READ.serverId, READ.tool)).toBe(true)
  happens()
  expect(turn.holds(READ.serverId, READ.tool)).toBe(false)
  if (line.still) expect(await holds(open())).toBe(false)
})

it('ends within a turn when the owner takes the tool away, and another version says so', async () => {
  const tools = open()
  const { version } = await tools.save(change())
  const turn = (await tools.forTurn(bot, access(), true))!
  await tools.save(change({ opId: hex(901), expectedVersion: version, tools: [] }))
  expect(turn.holds(READ.serverId, READ.tool)).toBe(false)
  expect(tools.version(bot)).not.toBe(version)
  expect(await holds(open())).toBe(false)
})

it('counts for the readers it was given for alone', async () => {
  const tools = open()
  await tools.save(change())
  const turn = (await tools.forTurn(bot, access(), true))!
  readers = [ME, ANN]
  expect(turn.fits(access())).toBe(false)
  expect(await tools.forTurn(bot, access(), true)).toBeUndefined()
  expect(await tools.forTurn(bot, access(), false)).toBeUndefined()
  expect((await tools.list(place)).bot.readersChanged).toBe(true)
  // Whoever owns the Group, or a bot in the channel, reads it too.
  const { info, channel } = access()
  expect(readersOf({ info: { ...info, members: [{ memberId: hex(12), name: 'Zoe', role: 'owner' }], bots: [{ ...info.bots[0]!, ownerMemberId: hex(13) }] }, channel: { ...channel, memberIds: [ME] } })).toEqual([ME, hex(12), hex(13)])
})

it.each([['escalate', 'escalate'], ['refuse', 'refuse']])('gives a turn that a bot began nothing when the reporting lines say %s', async (_, said) => {
  const tools = open()
  await tools.save(change())
  line.do = said
  expect(await holds(tools)).toBe(false)
  // They are about what a bot does by itself, not about its owner's own question.
  expect(await holds(tools, false)).toBe(true)
})

it('gives a turn that a bot began nothing while the reporting lines are missing or can not be read', async () => {
  await open().save(change())
  expect(await holds(open({ reporting: undefined }))).toBe(false)
  expect(await holds(open({ reporting: { permit: async () => { throw new Error('locked') } } }))).toBe(false)
})

it('gives nothing to another personal bot in its place', async () => {
  const tools = open()
  await tools.save(change())
  expect(await tools.forTurn({ ...bot, mousseBotId: 'other' }, access(), true)).toBeUndefined()
})

it('takes a tool away without the Group or its server, and gives none that way', async () => {
  const { version } = await open().save(change({ tools: [plain(READ), plain(SEND)] }))
  const away = open({ groups: { call: async () => { throw new Error('offline') } } as never })
  listed = []
  await expect(away.save(change({ opId: hex(901), expectedVersion: version, tools: [{ ...plain(READ), tool: 'other' }], removing: true }))).rejects.toMatchObject({ code: 'invalid_params' })
  await expect(away.save(change({ opId: hex(902), expectedVersion: version, tools: [{ ...plain(READ), digest: 'c'.repeat(64) }], removing: true }))).rejects.toMatchObject({ code: 'invalid_params' })
  await expect(away.save(change({ opId: hex(903), expectedVersion: hex(1), tools: [], removing: true }))).rejects.toMatchObject({ code: 'stale_revision' })
  expect(away.version(bot)).toBe(version)
  await away.save(change({ opId: hex(904), expectedVersion: version, tools: [plain(SEND)], removing: true }))
  listed = [READ, SEND]
  expect(await holds(open())).toBe(false)
  expect(await holds(open(), true, SEND)).toBe(true)
})

it('takes one away under other readers without giving them the rest', async () => {
  const tools = open()
  const { version } = await tools.save(change({ tools: [plain(READ), plain(SEND)] }))
  readers = [ME, ANN]
  await tools.save(change({ opId: hex(901), expectedVersion: version, tools: [plain(SEND)], removing: true }))
  expect(await holds(tools, true, SEND)).toBe(false)
  readers = [ME]
  expect(await holds(tools, true, SEND)).toBe(true)
})

it('does a repeated change once, and never brings back what was taken away since', async () => {
  const tools = open()
  const first = await tools.save(change())
  expect(await tools.save(change())).toEqual(first)
  await tools.save(change({ opId: hex(901), expectedVersion: first.version, tools: [] }))
  expect(await open().save(change())).toEqual(first)
  expect(await holds(tools)).toBe(false)
  await expect(tools.save(change({ tools: [plain(SEND)] }))).rejects.toMatchObject({ code: 'id_conflict' })
})

it.each([
  ['a window that saw an older version', () => change({ expectedVersion: hex(1) }), 'stale_revision'],
  ['other readers', () => change({ readers: readersDigest([ME, ANN]) }), 'readers_changed'],
  ['a tool that changed', () => change({ tools: [{ ...plain(READ), digest: 'c'.repeat(64) }] }), 'stale_revision'],
  ['a tool that is not there', () => change({ tools: [{ ...plain(READ), tool: 'gone' }] }), 'not_available'],
  ['another account', () => change({ account: 'other' }), 'access_denied'],
  ['another member', () => change({ memberId: ANN }), 'access_denied']
])('keeps nothing for %s', async (_, asked, code) => {
  const tools = open()
  await expect(tools.save(asked())).rejects.toMatchObject({ code })
  expect(tools.version(bot)).toBeUndefined()
})

it('leaves what it can not tell yet to be tried again', async () => {
  listed = []
  ready = false
  await expect(open().save(change())).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(open({ bot: () => undefined }).save(change())).rejects.toMatchObject({ code: 'cannot_check' })
})

it('writes nothing without a vault, and takes a file it can not read for unknown, never for none', async () => {
  locked.protects = false
  await expect(open().save(change())).rejects.toMatchObject({ code: 'unprotected' })
  locked.protects = true
  await open().save(change())
  locked.answers = false
  expect(() => open().version(bot)).toThrow(expect.objectContaining({ code: 'storage_unavailable' }))
  await expect(open().forTurn(bot, access(), true)).rejects.toMatchObject({ code: 'storage_unavailable' })
  locked.answers = true
  // Of another bot, put under this one's name.
  const [file] = readdirSync(root)
  writeFileSync(join(root, file!), vault.encrypt(JSON.stringify({ v: 1, profile: 'p1', ...bot, botId: hex(7), version: 'x', readers: '', tools: [], changes: [] }))!)
  expect(open().version(bot)).toBeUndefined()
})

it('forgets a Group that was left', async () => {
  const tools = open()
  await tools.save(change())
  tools.deleteGroup(GROUP)
  expect(tools.version(bot)).toBeUndefined()
  expect(readdirSync(root)).toEqual([])
})

it('takes a tool for another one when its server, its inputs or its claim to only read changed', () => {
  let binding: object = { configDigest: '1', schemaDigest: '1' }
  let readOnlyHint: boolean | undefined = true
  const catalogue = mcpGroupTools(() => ({ listed: () => true, binding: () => binding, servers: () => [{ serverId: 'mail.1', name: 'Mail', tools: [{ tool: 'read', readOnlyHint }] }] }) as never)
  const seen = new Set([catalogue.find('mail.1', 'read')!.digest])
  binding = { configDigest: '2', schemaDigest: '1' }
  seen.add(catalogue.list()[0]!.digest)
  binding = { configDigest: '2', schemaDigest: '2' }
  seen.add(catalogue.list()[0]!.digest)
  readOnlyHint = undefined
  seen.add(catalogue.list()[0]!.digest)
  expect(seen.size).toBe(4)
})

const plan = {
  group: { name: 'Studio' }, channels: [{ key: 'design', name: 'design' }],
  bots: [{ key: 'lead', mousseBotId: 'local', channel: 'design', about: '' }]
} as never
const names = { bot: () => 'Design', channel: () => 'design' } as never
const run = (still = () => true) => ({
  account: 'acc', groupId: GROUP, memberId: ME, channelId: () => CHANNEL, botId: () => BOT, opId: hex(950), signal: new AbortController().signal, still
}) as never
const sectionOf = (tools = open()) => createToolsSection({ tools, catalogue: { list: () => listed, ready: () => ready } })

it('names the server, the tool and the channel on the card as Mousse knows them, and reads the same each time', () => {
  const section = sectionOf()
  const proposal = { tools: [{ bot: 'lead', server: 'Mail', tool: 'read' }] }
  const part = section.read(proposal, plan)
  expect(section.read(proposal, plan)).toEqual(part)
  expect(section.lines(part, names)).toEqual([{ text: expect.stringMatching(/Design may use read of Mail in #design .*until somebody else can read that channel/), grants: true }])
  // A tool that changed since makes another part, so the owner's yes does not cover it.
  listed = [{ ...READ, digest: 'c'.repeat(64) }]
  expect(section.read(proposal, plan)).not.toEqual(part)
})

it.each([
  ['a digest or name of its own', { tools: [{ bot: 'lead', server: 'Mail', tool: 'read', serverName: 'Calendar' }] }],
  ['a bot outside the plan', { tools: [{ bot: 'other', server: 'Mail', tool: 'read' }] }],
  ['an unknown tool', { tools: [{ bot: 'lead', server: 'Mail', tool: 'gone' }] }],
  ['one tool twice', { tools: [{ bot: 'lead', server: 'Mail', tool: 'read' }, { bot: 'lead', server: 'mail.1', tool: 'read' }] }],
  ['anything else', { tools: 'all' }]
])('takes no proposal with %s', (_, part) => {
  expect(() => sectionOf().read(part, plan)).toThrow()
})

it('takes no proposal while the servers are still being read, or when two have the name', () => {
  const proposal = { tools: [{ bot: 'lead', server: 'Mail', tool: 'read' }] }
  listed = [READ, { ...READ, serverId: 'mail.2' }]
  expect(() => sectionOf().read(proposal, plan)).toThrow('by its ID')
  ready = false
  expect(() => sectionOf().read(proposal, plan)).toThrow('still being read')
})

it('gives the tools of a setup once, beside those given before, and nothing once the yes is over', async () => {
  const tools = open()
  await tools.save(change({ tools: [plain(SEND)] }))
  const section = sectionOf(tools)
  const [step] = section.steps(section.read({ tools: [{ bot: 'lead', server: 'Mail', tool: 'read' }] }, plan), names)
  await expect(step!.run(run(() => false))).rejects.toMatchObject({ code: 'withdrawn' })
  expect(await holds(tools)).toBe(false)
  await step!.run(run())
  const { version } = (await tools.list(place)).bot
  await step!.run(run())
  expect((await tools.list(place)).bot).toMatchObject({ version, tools: [{ tool: 'send' }, { tool: 'read' }] })
})

it('gives no tool of a setup where somebody else reads the channel, or when the tool changed after the yes', async () => {
  const tools = open()
  const section = sectionOf(tools)
  const [step] = section.steps(section.read({ tools: [{ bot: 'lead', server: 'Mail', tool: 'read' }] }, plan), names)
  readers = [ME, ANN]
  await expect(step!.run(run())).rejects.toMatchObject({ code: 'readers_changed' })
  readers = [ME]
  listed = [{ ...READ, digest: 'c'.repeat(64) }]
  await expect(step!.run(run())).rejects.toMatchObject({ code: 'stale_revision' })
  expect(tools.version(bot)).toBeUndefined()
})

it('is read and changed by a local window alone, and giving a tool needs the system’s check', async () => {
  const domains = new DomainHandlerRegistry()
  const change = (more: Partial<GroupToolsChange> = {}): GroupToolsChange => ({ ...base(), account: 'local', ...more })
  const service = { list: vi.fn(async () => ({}) as never), save: vi.fn(async () => ({ version: 'v' })) }
  registerGroupTools(domains, async () => service)
  const from = (connection: object, more: object = {}) => ({
    connection: { id: 'local', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'one', epoch: 1 }, ...connection }, ...more
  }) as never
  for (const context of [from({ clientType: 'cli' }), from({ clientType: 'bridge' }), from({ bridgeCaller: { node: 'other', user: 'one' } }), from({}, { routedAgent: true })]) {
    await expect(domains.dispatch(context, 'groups.channelTools.list', place)).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(context, 'groups.channelTools.save', change())).rejects.toMatchObject({ code: 'access_denied' })
  }
  expect(service.save).not.toHaveBeenCalled()
  await expect(domains.dispatch(from({}), 'groups.channelTools.save', { ...change(), mousseBotId: 'x' })).rejects.toMatchObject({ code: 'invalid_params' })
  await expect(domains.dispatch(from({}), 'groups.channelTools.save', change())).resolves.toEqual({ version: 'v' })
  expect(needsSystemConsent('groups.channelTools.save', change())).toBe(true)
  await expect(domains.dispatch(from({}), 'groups.channelTools.save', { ...change(), removing: false })).rejects.toMatchObject({ code: 'invalid_params' })
})
