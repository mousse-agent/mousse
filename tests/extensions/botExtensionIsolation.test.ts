/**
 * Mousse Extensions Rule 7: an extension reaches a personal bot only while it is connected to that bot. Its skills never
 * come through `allSkills`, its MCP servers never through the owner's default servers, a thread a bot launched never
 * inherits the profile's thread defaults, and switching the connection off refuses the very next skill load or MCP call
 * of a running turn while the grant and its digest stay as they were.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { testProfileContext } from '../fixtures/agent-platform/integrations/helpers'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { McpManager } from '../../src/mms/integrations/mcp/McpManager'
import { TURN_TOKEN_KEY, ToolRegistry, userMcpProxy } from '../../src/mms/run/mcp/appTools/registry'
import { AppToolTurns } from '../../src/mms/run/mcp/appTools/turns'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import { getDefaultSettings } from '../../src/shared/settings'
import { injectedFactory, settingsStore, testServerConfig } from '../fixtures/agent-platform/integrations/helpers'
import { appTurn } from '../run/appToolsFixture'
import { createBotAuthority, extensionServerOf, extensionSkillOf } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileResult } from '../../src/mms/bots/grants/compile'
import { aloneKey } from '../../src/mms/bots/actions/BotAlone'
import { actionDigest } from '../../src/mms/bots/actions/BotActions'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import { ExtensionIntegrationBridge, isExtensionEnabledFor } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { botTurnSkills, lineageBotSkills, skillExtensionOf } from '../../src/mms/orchestrator/OrchestratorService'
import { testOrchestrator } from '../run/testOrchestrator'
import type { BotManifest } from '../../src/shared/bots/personal/definition'
import {
  addedPermissions,
  botExtensionIdValid,
  botExtensionSwitch,
  canonicalManifest,
  intersectManifest,
  manifestProblem,
  narrowManifest,
  normalizeBotExtensions
} from '../../src/shared/bots/personal/manifest'
import type { NeutralTool } from '../../src/shared/harness/tools'
import type { McpToolDescriptor, SkillDescriptor } from '../../src/shared/integrations'
import type { RelayTool } from '../../src/mms/run/mcp/relay/names'
import { botFixture, createBot, finish, start, type BotFixture } from '../bots/botFixture'

const EXT = 'acme.video'
const OTHER = 'acme.audio'
const EXT_SERVER = `ext:${EXT}:render`
const EXT_SKILL = `ext:${EXT}:cut`

const manifest = (patch: Partial<BotManifest> = {}): BotManifest => ({
  tools: ['read'],
  appTools: [],
  mcp: [],
  skills: [],
  workspace: null,
  budget: { maxTurns: 40 },
  audience: 'owner',
  ...patch
})

const piNames = (tools: readonly NeutralTool[]) => ({ ok: true as const, names: tools.flatMap((tool) => [...(PI_NATIVE_TOOLS[tool] ?? [])]) })
const compile = (grant: BotManifest, options: { allSkills?: boolean; narrow?: Parameters<typeof narrowManifest>[1] } = {}): CompileResult => compileBotThread({
  grant,
  digest: botManifestDigest(grant),
  thread: options.narrow ? { narrow: options.narrow } : {},
  scratch: '/tmp/profile/bots/scratch/act-1',
  filesFolder: '/tmp/profile/bots/files/b1',
  profileHome: '/tmp/profile',
  nativeNames: piNames,
  remaining: { maxTurns: 40, deadlineMs: 600_000 },
  ...(options.allSkills ? { allSkills: true } : {})
})

const authority = (grant: BotManifest, live: (id: string) => boolean, options: { allSkills?: boolean } = {}) => {
  const compiled = compile(grant, options)
  if (!compiled.ok) throw new Error(compiled.error.message)
  return createBotAuthority({
    files: NO_FILE_SCOPE,
    activationId: 'act-1',
    role: 'activation',
    permissions: compiled.permissions,
    extensionLive: live,
    waiting: () => false,
    counters: { charge: () => ({ ok: true, count: 1 }) },
    time: { deadline: () => 0, signal: new AbortController().signal },
    spend: null
  })
}

describe('the manifest', () => {
  it.each([
    ['omitted', manifest()],
    ['empty', manifest({ extensions: [] })]
  ])('an extension list %s keeps the digest every existing grant was approved under', (_name, value) => {
    expect(canonicalManifest(value)).not.toHaveProperty('extensions')
    expect(botManifestDigest(value)).toBe(botManifestDigest(manifest()))
  })

  it('a named extension changes the digest; its order and repeats do not', () => {
    const one = manifest({ extensions: [EXT, OTHER] })
    expect(botManifestDigest(one)).not.toBe(botManifestDigest(manifest()))
    expect(botManifestDigest(manifest({ extensions: [OTHER, EXT, EXT] }))).toBe(botManifestDigest(one))
    expect(normalizeBotExtensions([EXT, OTHER, OTHER])).toEqual([OTHER, EXT])
    expect(normalizeBotExtensions([])).toBeUndefined()
  })

  it.each([
    ['acme.video', true],
    ['a.b', true],
    ['a.', false],
    ['acme', false],
    ['Acme.video', false],
    ['acme..video', false],
    ['ext:acme.video', false]
  ])('extension id %s valid: %s', (id, valid) => {
    expect(botExtensionIdValid(id)).toBe(valid)
    expect(manifestProblem(manifest({ extensions: [id] })) === undefined).toBe(valid)
  })

  it('a newly connected extension is an added permission, one already granted is not', () => {
    const added = addedPermissions(manifest({ extensions: [EXT, OTHER] }), manifest({ extensions: [EXT] }))
    expect(added.filter((line) => line.kind === 'extension').map((line) => line.text)).toEqual([`Use the extension \`${OTHER}\``])
    expect(addedPermissions(manifest({ extensions: [EXT] }), manifest({ extensions: [EXT] })).filter((line) => line.kind === 'extension')).toEqual([])
  })

  it.each([
    ['both name it', [EXT, OTHER], [EXT], [EXT]],
    ['the grant names none', [EXT], undefined, undefined],
    ['the revision names none', undefined, [EXT], undefined]
  ])('intersecting a revision with its grant keeps an extension only when %s', (_name, wanted, granted, kept) => {
    const out = intersectManifest(manifest(wanted ? { extensions: wanted } : {}), manifest(granted ? { extensions: granted } : {}))
    expect(out.extensions).toEqual(kept)
    if (!kept) expect(out).not.toHaveProperty('extensions')
  })

  it.each([
    ['no narrowing', undefined, [OTHER, EXT]],
    ['a narrowing to one', [EXT], [EXT]],
    ['a narrowing to none', [], undefined],
    ['a narrowing to one never granted', ['acme.other'], undefined]
  ])('a thread narrows extensions: %s', (_name, narrow, kept) => {
    const out = narrowManifest(manifest({ extensions: [EXT, OTHER] }), narrow === undefined ? {} : { extensions: narrow })
    expect(out.extensions).toEqual(kept)
    if (!kept) expect(out).not.toHaveProperty('extensions')
  })

  it('compile carries the extensions and offers the skill tools for them', () => {
    const compiled = compile(manifest({ extensions: [OTHER, EXT] }))
    if (!compiled.ok) throw new Error(compiled.error.message)
    expect(compiled.permissions.extensions).toEqual([OTHER, EXT])
    expect(compiled.policy.tools.allow).toEqual(expect.arrayContaining(['skill_list', 'skill_load']))
    const none = compile(manifest())
    if (!none.ok) throw new Error(none.error.message)
    expect(none.permissions).not.toHaveProperty('extensions')
    expect(none.policy.tools.allow).not.toContain('skill_load')
    const narrowed = compile(manifest({ extensions: [EXT, OTHER] }), { narrow: { extensions: [OTHER] } })
    if (!narrowed.ok) throw new Error(narrowed.error.message)
    expect(narrowed.permissions.extensions).toEqual([OTHER])
  })

  it('names extension skills and servers only in their exact form', () => {
    expect(extensionSkillOf(EXT_SKILL)).toBe(EXT)
    expect(extensionServerOf(EXT_SERVER)).toBe(EXT)
    for (const id of ['ext:acme.video', 'ext:acme.video:a:b', 'release-notes', 'ext::x']) expect(extensionServerOf(id)).toBeUndefined()
    expect(botExtensionSwitch(EXT)).toBe(`extension:${EXT}`)
  })
})

describe('the bot authority', () => {
  const mcpCall = { kind: 'mcp' as const, server: EXT_SERVER, tool: 'make', args: {} }

  it.each([
    ['all skills, no connection', manifest({ skills: [] }), { allSkills: true }, () => false, false],
    ['all skills, connection named but switched off', manifest({ extensions: [EXT] }), { allSkills: true }, () => false, false],
    ['the skill id granted by name only', manifest({ skills: [EXT_SKILL] }), {}, () => true, false],
    ['connected and on', manifest({ extensions: [EXT] }), {}, (id: string) => id === EXT, true],
    ['another extension connected', manifest({ extensions: [OTHER] }), {}, () => true, false]
  ])('an extension skill and server with %s: allowed %s', (_name, grant, options, live, allowed) => {
    const bot = authority(grant, live, options)
    expect(bot.check({ kind: 'skill', skill: EXT_SKILL }).ok).toBe(allowed)
    expect(bot.check(mcpCall).ok).toBe(allowed)
  })

  it('a connection switched off mid-turn refuses the next call; a broken checker refuses too', () => {
    let on = true
    const bot = authority(manifest({ extensions: [EXT] }), () => on)
    expect(bot.check({ kind: 'skill', skill: EXT_SKILL })).toEqual({ ok: true })
    on = false
    expect(bot.check({ kind: 'skill', skill: EXT_SKILL }).ok).toBe(false)
    expect(bot.allows!(mcpCall)).toBe(false)
    const broken = authority(manifest({ extensions: [EXT] }), () => { throw new Error('store closed') })
    expect(broken.check({ kind: 'skill', skill: EXT_SKILL }).ok).toBe(false)
  })

  it('the owner\'s own skills still come through all skills', () => {
    const bot = authority(manifest(), () => false, { allSkills: true })
    expect(bot.check({ kind: 'skill', skill: 'release-notes' })).toEqual({ ok: true })
  })
})

describe('turn skills', () => {
  const skill = (id: string, name: string, extensionId?: string): SkillDescriptor => ({
    id, name, source: extensionId ? 'extension' : 'user', ...(extensionId ? { metadata: { extensionId } } : {})
  } as unknown as SkillDescriptor)
  const skills = {
    enabledSkills: [skill('release-notes', 'release-notes'), skill(EXT_SKILL, 'cut', EXT), skill(`ext:${OTHER}:mix`, 'mix', OTHER)],
    loadedSkills: [{ name: 'cut', content: 'x' }, { name: 'release-notes', content: 'y' }]
  }
  const ids = (out: typeof skills) => out.enabledSkills.map((entry) => entry.id)

  it('a bot\'s own turn gets an extension skill only while that extension is connected', () => {
    const none = botTurnSkills(skills, { allSkills: true, skills: new Set(), extensions: new Set(), extensionLive: () => true })
    expect(ids(none)).toEqual(['release-notes'])
    expect(none.loadedSkills.map((entry) => entry.name)).toEqual(['release-notes'])
    const connected = botTurnSkills(skills, { allSkills: true, skills: new Set(), extensions: new Set([EXT]), extensionLive: (id) => id === EXT })
    expect(ids(connected)).toEqual(['release-notes', EXT_SKILL])
    const switchedOff = botTurnSkills(skills, { allSkills: true, skills: new Set(), extensions: new Set([EXT]), extensionLive: () => false })
    expect(ids(switchedOff)).toEqual(['release-notes'])
  })

  it('a thread a bot launched keeps only the extension skills connected to that bot', () => {
    const connected = (botId: string, extensionId: string) => botId === 'bot-a' && extensionId === EXT
    expect(ids(lineageBotSkills(skills, 'bot-a', connected))).toEqual(['release-notes', EXT_SKILL])
    expect(ids(lineageBotSkills(skills, 'bot-b', connected))).toEqual(['release-notes'])
    expect(ids(lineageBotSkills(skills, 'bot-a', undefined))).toEqual(['release-notes'])
    expect(ids(lineageBotSkills(skills, 'bot-a', () => { throw new Error('closed') }))).toEqual(['release-notes'])
  })

  it('an extension skill naming another extension than its id belongs to none', () => {
    expect(skillExtensionOf(skill(EXT_SKILL, 'cut', OTHER))).toBe('')
    expect(skillExtensionOf(skill('release-notes', 'release-notes'))).toBeUndefined()
  })
})

describe('extension connections for a bot subject', () => {
  const record = { extensionId: EXT, threadPolicy: 'all', status: 'ready' } as never
  const none = { overrides: {}, mutes: {} }

  it('a bot never inherits the thread defaults: only its own connection counts', () => {
    expect(isExtensionEnabledFor(record, { threadId: 't1' }, none)).toBe(true)
    expect(isExtensionEnabledFor(record, { botId: 'bot-a' }, none)).toBe(false)
    const checker = (botId: string, extensionId: string) => botId === 'bot-a' && extensionId === EXT
    expect(isExtensionEnabledFor(record, { botId: 'bot-a' }, none, checker)).toBe(true)
    expect(isExtensionEnabledFor(record, { botId: 'bot-b' }, none, checker)).toBe(false)
    expect(isExtensionEnabledFor(record, { botId: 'bot-a' }, none, () => { throw new Error('closed') })).toBe(false)
  })
})

describe('a bot\'s extension connection end to end', () => {
  let f: BotFixture
  let calls: string[]
  let onCall: (() => void) | undefined

  const tool = (installationId: string, serverName: string, name: string): McpToolDescriptor => ({
    id: `${installationId}:${name}`, serverId: `mousse:${installationId}`, installationId, serverName, toolName: name,
    providerName: `mcp__${serverName}__${name}`, description: name, inputSchema: { type: 'object', properties: {} }, configRevision: 'revision-1'
  })
  const servers = [
    { installationId: 'srv-notes', serverName: 'Notes', tools: [tool('srv-notes', 'Notes', 'read_note')] },
    { installationId: EXT_SERVER, serverName: 'Render', tools: [tool(EXT_SERVER, 'Render', 'make')] }
  ]
  const listing = (): RelayTool[] => servers.flatMap((server) => server.tools.map((entry) => ({
    name: `${server.serverName}__${entry.toolName}`, description: '', inputSchema: {}, installationId: server.installationId,
    serverName: server.serverName, toolName: entry.toolName, providerName: entry.providerName
  })))

  beforeEach(async () => {
    f = botFixture()
    calls = []
    onCall = undefined
    const mcp = new BotMcp({
      catalog: { ensure: async () => undefined, servers: () => servers.map((server) => ({ ...server, failing: false, starting: false })), listing },
      manager: {
        callTool: async (providerName, _args, _project, _signal, _actor, pin) => {
          onCall?.()
          pin?.assertDispatchActive?.()
          calls.push(providerName)
          return { content: [{ type: 'text', text: 'ok' }] } as never
        }
      },
      enabled: () => true
    })
    mcp.setExtensionConnectionChecker((botId, extensionId) => f.store.botExtensionConnected(botId, extensionId))
    f.host.mcp = mcp
    await f.bots.reconcileOnStartup()
  })

  afterEach(() => f.close())

  const mcp = () => f.host.mcp as BotMcp
  const names = (tools: ReadonlyArray<{ name: string }> | undefined) => (tools ?? []).map((entry) => entry.name).sort()

  async function connectedBot(name: string, extensions?: string[]): Promise<string> {
    const { bot } = await f.bots.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: 'Cut my videos.', clientRequestId: `create-${name}`, ...(extensions ? { extensions } : {}) })
    return bot.id
  }

  async function work(botId: string, id: string) {
    const activation = await f.bots.activate({ botId, input: 'Cut the video', clientRequestId: id })
    return start(f, activation.id)
  }

  it('the owner\'s default servers never include an extension server', () => {
    expect(mcp().servers().map((server) => server.serverId)).toEqual(['srv-notes'])
    expect(mcp().offered(new Set([`${EXT_SERVER}::make`, 'srv-notes::read_note'])).map((entry) => entry.server)).toEqual(['srv-notes'])
  })

  it('an unconnected bot has no access; a bot created with the extension has it, while another bot stays isolated', async () => {
    const plain = (await createBot(f, { name: 'Plain' })).botId
    const a = await connectedBot('Ava', [EXT])
    const b = await connectedBot('Ben')
    expect(f.store.activeGrant(a)!.manifest.extensions).toEqual([EXT])
    expect(f.store.botExtensionConnected(a, EXT)).toBe(true)
    for (const id of [plain, b]) {
      expect(f.store.botExtensionConnected(id, EXT)).toBe(false)
      expect(mcp().servers(id).map((server) => server.serverId)).not.toContain(EXT_SERVER)
    }
    expect(mcp().servers(a).map((server) => server.serverId)).toContain(EXT_SERVER)
    expect(f.store.listExtensionConnections(EXT)).toEqual([{ botId: a, connected: true }])
    expect(f.bots.service.get(a).permissions.some((item) => item.id === botExtensionSwitch(EXT) && item.enabled)).toBe(true)

    const turnA = await work(a, 'a1')
    expect(names(turnA.prepared.authority.mcpTools)).toContain('Render__make')
    expect(turnA.prepared.authority.check({ kind: 'skill', skill: EXT_SKILL })).toEqual({ ok: true })
    const turnB = await work(b, 'b1')
    expect(names(turnB.prepared.authority.mcpTools)).not.toContain('Render__make')
    expect(turnB.prepared.authority.check({ kind: 'skill', skill: EXT_SKILL }).ok).toBe(false)
    expect(turnB.prepared.authority.check({ kind: 'mcp', server: EXT_SERVER, tool: 'make', args: {} }).ok).toBe(false)
    await finish(f, turnA.payload)
    await finish(f, turnB.payload)
  })

  it('switching the connection off mid-turn refuses the next skill load and MCP call; the digest stays', async () => {
    const a = await connectedBot('Ava', [EXT])
    const digest = f.store.activeGrant(a)!.digest
    const turn = await work(a, 'a1')
    const bot = turn.prepared.authority
    const render = bot.mcpTools!.find((entry) => entry.name === 'Render__make')!
    const call = () => callForBot({ bot, name: render.name, args: {}, signal: new AbortController().signal, mcp: mcp() })

    const first = await call()
    expect(first.text).toMatch(/\nok$/)
    expect(calls).toEqual(['mcp__Render__make'])

    // Switched off while the call connects: nothing is sent.
    onCall = () => { f.bots.service.setExtensionConnection(a, EXT, false) }
    expect((await call()).isError).toBe(true)
    expect(calls).toEqual(['mcp__Render__make'])
    onCall = undefined

    // And every later check of the running turn.
    expect(bot.check({ kind: 'skill', skill: EXT_SKILL }).ok).toBe(false)
    expect((await call()).isError).toBe(true)
    expect(calls).toEqual(['mcp__Render__make'])
    expect(f.store.activeGrant(a)!.digest).toBe(digest)
    expect(f.store.botExtensionConnected(a, EXT)).toBe(false)
    expect(f.store.listExtensionConnections(EXT)).toEqual([{ botId: a, connected: false }])
    expect(mcp().servers(a).map((server) => server.serverId)).not.toContain(EXT_SERVER)
    await finish(f, turn.payload)

    // Switched on again: the next turn has it, under the same grant.
    f.bots.service.setExtensionConnection(a, EXT, true)
    expect(f.store.activeGrant(a)!.digest).toBe(digest)
    const next = await work(a, 'a2')
    expect(names(next.prepared.authority.mcpTools)).toContain('Render__make')
    await finish(f, next.payload)
  })

  it('connecting an extension the grant never named widens the grant', async () => {
    const b = await connectedBot('Ben')
    const before = f.store.activeGrant(b)!.digest
    f.bots.service.setExtensionConnection(b, EXT, true)
    expect(f.store.activeGrant(b)!.manifest.extensions).toEqual([EXT])
    expect(f.store.activeGrant(b)!.digest).not.toBe(before)
    expect(f.store.botExtensionConnected(b, EXT)).toBe(true)
    expect(() => f.bots.service.setExtensionConnection(b, 'Not An Id', true)).toThrow()
  })

  it('an uninstall with its data takes the extension from every bot, switched off ones too, and nothing else', async () => {
    const on = await connectedBot('Ava', [EXT, OTHER])
    const off = await connectedBot('Ben', [EXT])
    const paused = await connectedBot('Cleo', [EXT])
    const other = await connectedBot('Dan', [OTHER])
    f.bots.service.setExtensionConnection(off, EXT, false)
    f.bots.service.pause(paused)
    const digest = f.store.activeGrant(other)!.digest
    // What a live automation may do without asking, with this extension's tool and with another server's. Dan no longer has the extension.
    const exceptions = (botId: string) => f.store.all("SELECT key FROM bot_memory_state WHERE bot_id = ? AND key GLOB 'alone:*'", botId).map((row) => String(row.key).split(':').slice(2).join(':')).sort()
    for (const botId of [paused, other]) {
      const { scheduleId, prompt } = f.book.add(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Cut the video.' }, 'owner', { starter: 'local' })
      for (const serverId of [EXT_SERVER, 'srv-notes']) f.store.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, aloneKey({ scheduleId, serverId, tool: 'make' }), JSON.stringify({ scheduleId, serverId, tool: 'make', promptDigest: actionDigest(prompt) }))
    }
    const turn = await work(on, 'a1')

    f.bots.forgetExtension(EXT)
    expect(turn.prepared.authority.check({ kind: 'skill', skill: EXT_SKILL }).ok).toBe(false)
    await finish(f, turn.payload)
    for (const [botId, left] of [[on, [OTHER]], [off, undefined], [paused, undefined]] as const) {
      expect(f.store.activeGrant(botId)!.manifest.extensions).toEqual(left)
      expect(f.bots.definitionOf(botId)!.permissions.extensions).toEqual(left)
      // Neither the installed extension nor a switch brings it back; only the owner adding it does.
      expect(f.store.disabledPermissions(botId).map((row) => row.id)).not.toContain(botExtensionSwitch(EXT))
      expect(f.store.botExtensionConnected(botId, EXT)).toBe(false)
    }
    expect(f.store.activeGrant(other)!.digest).toBe(digest)
    for (const botId of [paused, other]) expect(exceptions(botId)).toEqual(['srv-notes:make'])
    f.bots.service.setExtensionConnection(off, EXT, true)
    expect(f.store.botExtensionConnected(off, EXT)).toBe(true)
    // Switching, uninstalling and adding it back leave nothing in any bot's chat.
    expect(f.store.all("SELECT text FROM bot_messages WHERE kind = 'notice'")).toEqual([])
  })

  it('an uninstall with its data goes on past a bot whose files are damaged, and that bot has no access either', async () => {
    const [unpublished, unreadable, last] = [await connectedBot('Ava', [EXT]), await connectedBot('Ben', [EXT]), await connectedBot('Cleo', [EXT])]
    const files = (botId: string) => join(f.store.directory, 'definitions', botId)
    rmSync(join(files(unpublished), 'revisions'), { recursive: true })
    writeFileSync(join(files(unreadable), 'draft.json'), '{')
    f.bots.forgetExtension(EXT)
    for (const botId of [unpublished, unreadable, last]) expect(f.store.botExtensionConnected(botId, EXT)).toBe(false)
    expect(f.store.activeGrant(last)!.manifest.extensions).toBeUndefined()
  })

  it('R9: disconnecting through About → Can use (setPermission) tells the profile, so its panels and media end', async () => {
    const a = await connectedBot('Ava', [EXT])
    const told: Array<[string, string]> = []
    f.bots.onExtensionDisconnected = (botId, extensionId) => { told.push([botId, extensionId]) }
    f.bots.setPermission(a, botExtensionSwitch(EXT), false)
    expect(told).toEqual([[a, EXT]])
    expect(f.store.botExtensionConnected(a, EXT)).toBe(false)
    // The extension page's switch goes through the same engine method.
    f.bots.service.setExtensionConnection(a, EXT, true)
    f.bots.service.setExtensionConnection(a, EXT, false)
    expect(told).toEqual([[a, EXT], [a, EXT]])
    // Connecting never tells it; a hook that throws never undoes the disconnect.
    f.bots.onExtensionDisconnected = () => { throw new Error('panels down') }
    f.bots.service.setExtensionConnection(a, EXT, true)
    expect(() => f.bots.service.setExtensionConnection(a, EXT, false)).not.toThrow()
    expect(f.store.botExtensionConnected(a, EXT)).toBe(false)
  })

  it('R3: a panel\'s tool runs for a bot only by its turn\'s rules: connected, and not one that asks first', async () => {
    const a = await connectedBot('Ava', [EXT])
    const plain = await connectedBot('Ben')
    expect(f.bots.extensionToolLevel(plain, EXT, 'render', 'make')).toBe('forbidden')
    expect(f.bots.extensionToolLevel(a, EXT, 'render', 'make')).not.toBe('forbidden')
    f.bots.setPermission(a, botExtensionSwitch(EXT), false)
    expect(f.bots.extensionToolLevel(a, EXT, 'render', 'make')).toBe('forbidden')
  })

  it('R4: a bot\'s call to an extension server carries that bot\'s session, without any run on its actor', async () => {
    const a = await connectedBot('Ava', [EXT])
    const seen: Array<{ actor: unknown; session: unknown; caller: unknown }> = []
    const sessionMcp = new BotMcp({
      catalog: { ensure: async () => undefined, servers: () => servers.map((server) => ({ ...server, failing: false, starting: false })), listing },
      manager: {
        callTool: async (_providerName, _args, _project, _signal, actor, pin, options) => {
          pin?.assertDispatchActive?.()
          seen.push({ actor, session: options?.extensionSession, caller: options?.extensionCaller })
          return { content: [{ type: 'text', text: 'ok' }] } as never
        }
      },
      enabled: () => true,
      extensionConnected: (botId, extensionId) => f.store.botExtensionConnected(botId, extensionId),
      extensionSession: (botId, extensionId) => ({ extensionId, sessionKey: `${extensionId}/editor/bot:${botId}`, ownerKind: 'bot', ownerId: botId })
    })
    f.host.mcp = sessionMcp
    const turn = await work(a, 'a1')
    const render = turn.prepared.authority.mcpTools!.find((entry) => entry.name === 'Render__make')!
    // The relay's and Pi's path name the bot by its turn's run; a held action names it by id.
    await callForBot({ bot: turn.prepared.authority, name: render.name, args: {}, signal: new AbortController().signal, mcp: sessionMcp, runId: 'run-a1' })
    await callForBot({ bot: turn.prepared.authority, name: render.name, args: {}, signal: new AbortController().signal, mcp: sessionMcp, botId: a })
    expect(seen[0]).toMatchObject({ actor: { kind: 'main', runId: 'run-a1' } })
    // Both are the bot's own calls, by its turn's authority: which of the extension's accounts they reach is the bot's choice.
    expect(seen.map((call) => call.caller)).toEqual([{ ownerKind: 'bot', ownerId: a }, { ownerKind: 'bot', ownerId: a }])
    expect(seen[1]).toMatchObject({ session: { extensionId: EXT, ownerKind: 'bot', ownerId: a, sessionKey: `${EXT}/editor/bot:${a}` } })
    await finish(f, turn.payload)
  })

  it('with asks first on, a connected extension\'s read-only tool runs at once and a write tool runs after its card is approved', async () => {
    const settings = getDefaultSettings()
    settings.experimental.botAsksFirstOff = false
    f.host.settings = { get: () => settings, set: () => undefined } as never
    const extension = {
      installationId: EXT_SERVER, serverName: 'Render', identity: 'render-1', configDigest: 'config-1', failing: false, starting: false,
      tools: [{ ...tool(EXT_SERVER, 'Render', 'peek'), readOnlyHint: true }, { ...tool(EXT_SERVER, 'Render', 'make'), readOnlyHint: false }]
    }
    const sent: string[] = []
    let accounts = ''
    const asking = new BotMcp({
      catalog: { ensure: async () => undefined, listed: () => true, servers: () => [extension], listing: () => extension.tools.map((entry) => ({ name: `Render__${entry.toolName}`, description: '', inputSchema: {}, installationId: EXT_SERVER, serverName: 'Render', toolName: entry.toolName, providerName: entry.providerName })) },
      manager: { callTool: async (providerName, _args, _project, _signal, _actor, pin) => { pin?.assertDispatchActive?.(); sent.push(providerName); return { content: [{ type: 'text', text: 'ok' }] } as never }, accountsOfCaller: () => accounts },
      enabled: () => true
    })
    asking.setExtensionConnectionChecker((botId, extensionId) => f.store.botExtensionConnected(botId, extensionId))
    f.host.mcp = asking
    const a = await connectedBot('Ava', [EXT])
    const plain = await connectedBot('Ben')
    // The bot's own view lists the extension; a bot it is not connected to still has nothing to bind or call.
    expect(asking.binding({ server: EXT_SERVER, tool: 'make' } as never, a)).toBeDefined()
    expect(asking.binding({ server: EXT_SERVER, tool: 'make' } as never, plain)).toBeUndefined()
    expect(asking.binding({ server: EXT_SERVER, tool: 'make' } as never)).toBeUndefined()

    // Work the owner's chat started, as a held call needs someone to answer it.
    await f.bots.service.chatSend({ botId: a, text: 'Cut the video', clientRequestId: 'owner' })
    const chat = f.store.laneActivations(a, 'chat', ['running'])[0]!
    const talk = await start(f, chat.id)
    const { workId } = await f.bots.tools.work.start(a, chat.id, { title: 'Video', brief: 'Cut the video', key: 'video' })
    await finish(f, talk.payload)
    const turn = await start(f, workId)
    const call = (name: string) => callForBot({ bot: turn.prepared.authority, name, args: {}, toolCallId: `call-${name}`, signal: new AbortController().signal, mcp: asking })
    expect((await call('Render__peek')).text).toMatch(/\nok$/)
    expect(sent).toEqual(['mcp__Render__peek'])
    expect((await call('Render__make')).text).toBe('This call is held for your owner. End your turn now.')
    expect(sent).toEqual(['mcp__Render__peek'])
    await finish(f, turn.payload)
    const action = f.bots.actions.forWork(workId)!
    expect(action.status).toBe('open')
    await f.bots.actions.answer({ actionId: action.id, digest: action.args_digest, answer: 'send' })
    expect(sent).toEqual(['mcp__Render__peek', 'mcp__Render__make'])
    expect(f.bots.actions.get(action.id)!.status).toBe('done')

    // Held while it could use every account, answered once it is limited to some: not sent.
    const again = await f.bots.tools.work.start(a, chat.id, { title: 'Video', brief: 'Cut the video', key: 'video-2' })
    const next = await start(f, again.workId)
    expect((await callForBot({ bot: next.prepared.authority, name: 'Render__make', args: { clip: 2 }, toolCallId: 'call-again', signal: new AbortController().signal, mcp: asking })).text).toBe('This call is held for your owner. End your turn now.')
    await finish(f, next.payload)
    const second = f.bots.actions.forWork(again.workId)!
    accounts = 'only-orders'
    await expect((async () => f.bots.actions.answer({ actionId: second.id, digest: second.args_digest, answer: 'send' }))()).rejects.toThrow()
    expect(sent).toHaveLength(2)
  })
})

describe('one caller-aware extension policy for relay, Pi and skills (R1, R10)', () => {
  const PROJECT = 'p1'
  // A bot of this computer launched `bot-thread`; `bot-child` is a subagent below it with no bot marker of its own.
  const threads = new Map<string, Record<string, unknown>>([
    ['bot-thread', { id: 'bot-thread', projectId: PROJECT, startedByBot: { botId: 'plain' } }],
    ['bot-child', { id: 'bot-child', projectId: PROJECT, lineage: { relationship: 'subagent', parentThreadId: 'bot-thread', rootThreadId: 'bot-thread' } }],
    ['cutter-thread', { id: 'cutter-thread', projectId: PROJECT, startedByBot: { botId: 'cutter' } }],
    ['own', { id: 'own', projectId: PROJECT }],
    ['muted', { id: 'muted', projectId: PROJECT }]
  ])
  const record = (threadPolicy: 'all' | 'off') => ({
    extensionId: EXT,
    generation: 1,
    status: 'ready',
    threadPolicy,
    sha256: 'a'.repeat(64),
    target: 'universal',
    manifest: { id: EXT, name: 'Acme Video', contributes: { mcpServers: [{ id: 'render', transport: 'stdio', command: '${extensionRoot}/bin/render' }] } },
    approvedAuthority: { permissions: [] }
  }) as never

  function setup(threadPolicy: 'all' | 'off') {
    const installed = record(threadPolicy)
    const store = {
      listInstalled: () => [installed],
      getInstalled: (id: string) => (id === EXT ? installed : undefined),
      readConnections: async () => ({ overrides: {}, mutes: { muted: [EXT] } }),
      blobDir: (sha: string) => `/blobs/${sha}`
    }
    const bridge = new ExtensionIntegrationBridge({ store: store as never, isGenerationActive: () => true, platform: 'linux', arch: 'x64' })
    const connected = (botId: string, extensionId: string) => botId === 'cutter' && extensionId === EXT
    bridge.setBotExtensionChecker(connected)
    const root = mkdtempSync(join(tmpdir(), 'mousse-ext-policy-'))
    roots.push(root)
    const { orchestrator } = testOrchestrator(new AgentRegistry(), new TaskQueue(), new WorktreeManager(root), new PtyManager(), { get: () => getDefaultSettings() } as never, { getConnectedProviders: () => [] } as never)
    orchestrator.setThreadStore({ getThread: (id: string) => threads.get(id), setNameGuard: () => {}, setMessageQueue: () => {} } as never)
    orchestrator.setBotExtensionChecker(connected)
    orchestrator.setThreadExtensionChecker((extensionId, subject) => bridge.isEnabledForNow(extensionId, subject))
    return { bridge, orchestrator }
  }
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  it('R10: discovery lists the extension whatever the thread policy; a thread mute and a policy off apply per caller', async () => {
    for (const policy of ['all', 'off'] as const) {
      const { bridge, orchestrator } = setup(policy)
      // Discovery is never cut by a thread policy: a connected bot's servers come from it.
      expect((await bridge.listMcpServers({})).map((server) => server.id)).toEqual([EXT_SERVER])
      await bridge.refreshConnections()
      expect(orchestrator.relayServerHidden('own', EXT_SERVER)).toBe(policy === 'off')
      expect(orchestrator.relayServerHidden('muted', EXT_SERVER)).toBe(true)
      // A bot connected to it keeps it with Threads off; a thread an unconnected bot launched never gets it.
      expect(orchestrator.relayServerHidden('cutter-thread', EXT_SERVER)).toBe(false)
      expect(orchestrator.relayServerHidden('bot-thread', EXT_SERVER)).toBe(true)
      expect(orchestrator.relayServerHidden('bot-child', EXT_SERVER)).toBe(true)
      expect(bridge.isSkillAllowedForTurn(EXT_SKILL, { threadId: 'muted', projectId: PROJECT })).toBe(false)
      expect(bridge.isSkillAllowedForTurn(EXT_SKILL, { botId: 'cutter' })).toBe(true)
      expect(bridge.isServerAllowedForTurn('srv-notes', { threadId: 'muted' })).toBe(true)
      // Another server is never touched by the extension policy.
      expect(orchestrator.relayServerHidden('bot-child', 'srv-notes')).toBe(false)
    }
  })

  it('R1: Pi\'s proxy neither lists nor calls an extension server on a thread an unconnected bot launched (or below it)', async () => {
    const { bridge, orchestrator } = setup('all')
    await bridge.refreshConnections()
    const settings = settingsStore((value) => {
      value.integrations.mcp.enabled = true
      value.integrations.mcp.enableForMainAgent = true
      value.integrations.mcp.enabledServers = ['inst-echo', EXT_SERVER]
    })
    const configs = [testServerConfig(), testServerConfig({ id: EXT_SERVER, installationId: EXT_SERVER, name: 'render' })]
    const manager = new McpManager({ context: testProfileContext(), discover: async () => ({ servers: configs, sources: [], diagnostics: [] }) }, settings as never, async () => {}, { clientFactory: injectedFactory() })
    const actors: unknown[] = []
    const base = userMcpProxy(manager)
    const proxy = { ...base, call: (...args: Parameters<typeof base.call>) => { actors.push(args[4]); return base.call(...args) } }
    const turns = new AppToolTurns()
    const active = new Map([['bot-child', 'r-child'], ['own', 'r-own']])
    const registry = new ToolRegistry({ activeRunId: (threadId: string) => active.get(threadId), turns, userMcp: proxy, hiddenServer: (threadId, installationId) => orchestrator.relayServerHidden(threadId, installationId) })
    turns.register(appTurn({ threadId: 'bot-child', runId: 'r-child', turnToken: 'tc' }))
    turns.register(appTurn({ threadId: 'own', runId: 'r-own', turnToken: 'to' }))
    const call = (threadId: string, runId: string, token: string, name: string) => registry.call(name, { text: 'hi', [TURN_TOKEN_KEY]: token }, {
      credential: { threadId, runId, provider: 'pi', binding: 'per_call', current: () => true },
      toolCallId: 'mcp:c1',
      signal: new AbortController().signal
    })

    const child = await registry.userMcpForTurn('bot-child', 'r-child')
    const own = await registry.userMcpForTurn('own', 'r-own')
    expect(child.map((tool) => tool.installationId)).toEqual(['inst-echo'])
    expect(own.map((tool) => tool.installationId).sort()).toEqual([EXT_SERVER, 'inst-echo'].sort())
    const extTool = own.find((tool) => tool.installationId === EXT_SERVER)!.providerName
    const echoTool = own.find((tool) => tool.installationId === 'inst-echo')!.providerName
    expect((await registry.userMcpListingForTurn('bot-child', 'r-child')).map((tool) => tool.name)).not.toContain(extTool)
    // Never offered to the child: unknown.
    await expect(call('bot-child', 'r-child', 'tc', extTool)).rejects.toMatchObject({ code: 'mousse_unknown_tool' })
    // Offered to `own`, then the thread turns out to be an unconnected bot's: refused at dispatch, nothing sent.
    const before = actors.length
    threads.set('own', { id: 'own', projectId: PROJECT, startedByBot: { botId: 'plain' } })
    try {
      await expect(call('own', 'r-own', 'to', extTool)).rejects.toMatchObject({ code: 'mousse_unknown_tool' })
    } finally {
      threads.set('own', { id: 'own', projectId: PROJECT })
    }
    expect(actors).toHaveLength(before)
    // R4: the proxied call carries the caller's run, so an extension server learns its session.
    expect((await call('own', 'r-own', 'to', echoTool)).isError).toBeFalsy()
    expect(actors.at(-1)).toMatchObject({ kind: 'main', runId: 'r-own' })
  })

  it('R1 & R10: mid-connect mute or bot disconnect aborts inside McpManager before sending the tool call', async () => {
    const { bridge, orchestrator } = setup('all')
    await bridge.refreshConnections()
    const settings = settingsStore((value) => {
      value.integrations.mcp.enabled = true
      value.integrations.mcp.enableForMainAgent = true
      value.integrations.mcp.enabledServers = [EXT_SERVER]
    })
    const configs = [testServerConfig({ id: EXT_SERVER, installationId: EXT_SERVER, name: 'render', source: 'extension' })]
    let sentCalls = 0
    let connectIntercepted = false
    let onConnect: (() => void) | undefined
    const clientFactory = {
      connect: async () => {
        onConnect?.()
        return {
          listTools: async () => ({ tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] }),
          callTool: async () => {
            sentCalls += 1
            return { content: [{ type: 'text', text: 'sent' }] }
          },
          close: async () => {}
        }
      }
    }
    const manager = new McpManager({ context: testProfileContext(), discover: async () => ({ servers: configs, sources: [], diagnostics: [] }) }, settings as never, async () => {}, { clientFactory })
    const turns = new AppToolTurns()
    const registry = new ToolRegistry({
      activeRunId: (threadId: string) => (threadId === 'own' ? 'r-own' : undefined),
      turns,
      userMcp: userMcpProxy(manager),
      hiddenServer: (threadId, installationId) => orchestrator.relayServerHidden(threadId, installationId)
    })
    turns.register(appTurn({ threadId: 'own', runId: 'r-own', turnToken: 'to' }))
    const offered = await registry.userMcpForTurn('own', 'r-own')
    const extTool = offered.find((tool) => tool.installationId === EXT_SERVER)!.providerName
    await manager.closeExtensionConnections([])
    // Simulate policy flip (mute/disconnect) arriving while McpManager.connect() is awaiting setup.
    onConnect = () => {
      connectIntercepted = true
      threads.set('own', { id: 'own', projectId: PROJECT, startedByBot: { botId: 'plain' } })
    }
    try {
      await expect(registry.call(extTool, { text: 'hi', [TURN_TOKEN_KEY]: 'to' }, {
        credential: { threadId: 'own', runId: 'r-own', provider: 'pi', binding: 'per_call', current: () => true },
        toolCallId: 'mcp:c2',
        signal: new AbortController().signal
      })).rejects.toMatchObject({ code: 'mousse_unknown_tool' })
    } finally {
      threads.set('own', { id: 'own', projectId: PROJECT })
    }
    expect(connectIntercepted).toBe(true)
    expect(sentCalls).toBe(0)
  })
})
