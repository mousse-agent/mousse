/**
 * Mousse Extensions Rule 7: an extension reaches a personal bot only while it is connected to that bot. Its skills never
 * come through `allSkills`, its MCP servers never through the owner's default servers, a thread a bot launched never
 * inherits the profile's thread defaults, and switching the connection off refuses the very next skill load or MCP call
 * of a running turn while the grant and its digest stay as they were.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBotAuthority, extensionServerOf, extensionSkillOf } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileResult } from '../../src/mms/bots/grants/compile'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { PI_NATIVE_TOOLS } from '../../src/mms/harness/pi/nativeTools'
import { isExtensionEnabledFor } from '../../src/mms/extensions/ExtensionIntegrationBridge'
import { botTurnSkills, lineageBotSkills, skillExtensionOf } from '../../src/mms/orchestrator/OrchestratorService'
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
})
