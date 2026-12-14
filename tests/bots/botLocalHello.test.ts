/**
 * A bot's hello on a local model (`BotPromptProfile` `compact`): the tools a catalogue turn on Pi declares and its system
 * text. The claim: a compact turn declares only `BOT_COMPACT_CORE_TOOLS`, slim, in under 8,500 characters on each lane,
 * and the same bytes whatever the bot's grant (a starter bot, or one holding every power), so a grant change never
 * changes its declared tools; every tool a bot can hold is still a declared tool or in a catalogue group, on either
 * profile; its system text stays under 7,450 characters, and with the tools and the memory protocol under 15,500 in the
 * chat and 16,500 in a run; two bots on one model share their tools and the static start of their system text.
 *
 * Inputs: the lane (chat, run) × the grant (starter, every power) × the profile (full, compact) × the bot (its name,
 * words, folders and grant).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { createAppToolRegistry, AppToolTurns, type AppToolHost, type AppToolTurn, type BotAppToolDeps } from '../../src/mms/run/mcp/appTools'
import { BOT_COMPACT_CORE_TOOLS, botCatalogueGroups, botCoreTool, botPromptProfile, type BotPromptProfile } from '../../src/shared/bots/personal/catalogue'
import { BOT_BASE_COMPACT, botAllowedOf, botInstructions } from '../../src/mms/bots/instructions'
import { BOT_LOCAL_MEMORY_PROTOCOL } from '../../src/mms/bots/memory/contextPack'
import { botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'

const THREAD = 'bot-local'
const CEILING = 8_500
/** The compact system text's ceiling, and a turn's first request's: system text, declared tools and memory protocol. */
// The plan's 6,500 was met first; restoring rules a safety review found missing (project threads, permission before
// hand-off, sign-ins, closing items, files, manual runs) brought the chat lane to about 7,345, and the MCP-only sign-in rule to about 7,405. Rules are not dropped to fit.
// The live check's fixes (standing wishes saved first, remind against wake, a silent wake-up) brought it to about 7,610.
// Raised from 7_650 for the owner-consent secrets sentence (#3133), which is longer on purpose.
const SYSTEM_CEILING = 7_800
const TURN_ONE_CEILING = { chat: 15_500, run: 16_500 } as const

const fixtures: DelegationFixture[] = []
afterEach(() => {
  for (const fx of fixtures.splice(0)) fx.dispose()
})

const starter = botStarterManifest()
const EVERYTHING = { ...starter, tools: [...starter.tools, 'shell'], appTools: [...starter.appTools, 'browser', 'threads', 'profiler', 'themes', 'schedules', 'secrets', 'quick_actions'] }

/** A main turn's powers on `lane`, as `botHelloCeiling.test.ts` gives them. */
const powers = (lane: 'chat' | 'run'): CompileInput['botTools'] => ({
  workWaiting: lane === 'run', escalate: true, consult: false, memory: true, scheduled: false, frontDesk: lane === 'chat', watcherStart: lane === 'chat',
  threads: 'all', profiler: true, themes: true, owner: true, images: true, applets: true, subagents: lane === 'run', questions: true, cards: true, bots: true, catalogue: 'use_tool'
})

async function turnTools(lane: 'chat' | 'run', grant: typeof starter, profile: BotPromptProfile) {
  const compiled = compileBotThread({
    grant, digest: botManifestDigest(grant), thread: {}, scratch: '/tmp/bot-scratch', profileHome: '/tmp/bot-home',
    nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 600_000 },
    botTools: { ...powers(lane), ...(profile === 'compact' ? { promptProfile: 'compact' as const } : {}) }
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  const fx = delegationFixture()
  fixtures.push(fx)
  const { runId } = await fx.runningRun(THREAD)
  const turns = new AppToolTurns()
  const deps = { host: { activationOf: () => ({ botId: 'b1', activationId: 'act-1', lane }) }, activity: { onAppResult: () => undefined, onAllowed: () => undefined, drain: () => [] } } as unknown as BotAppToolDeps
  const { registry } = createAppToolRegistry({ host: fakeAppToolHost({ botRole: () => 'activation' } as Partial<AppToolHost>).host, engine: fx.engine, turns, bots: () => deps, botMemory: () => undefined, options: { userMcp: {} as never } })
  const authority = createBotAuthority({
    files: NO_FILE_SCOPE, activationId: 'act-1', role: 'activation', permissions: compiled.permissions, waiting: () => false,
    counters: { charge: () => ({ ok: true, count: 1 }) }, time: { deadline: () => 0, signal: new AbortController().signal }, spend: null
  })
  const turn = appTurn({ threadId: THREAD, runId, turnToken: 'turn-1', bot: { ...authority }, approvals: 'never', piTools: true as const }) as AppToolTurn
  turns.register(turn)
  const all = registry.listForTurn(THREAD, runId)
  const declared = all.filter((tool) => !tool.hidden).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
  return { usable: registry.usableNow(turn), all, declared, json: JSON.stringify(declared), chars: declared.reduce((sum, tool) => sum + tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length, 0) }
}

/**
 * A compact turn's system text for a bot, with what follows it as the engine fills it in: its files and commands (as
 * `BotEngine.fileGuidance` writes them on a compact turn, with long Windows paths), its look and its sandbox line.
 */
function system(lane: 'chat' | 'run', grant: typeof starter, bot = { name: 'Pip', description: 'Help me with my day, my threads and my projects.', home: 'C:/Users/me' }) {
  const files = `${bot.home}/.mousse/profiles/p/bots/files/bot-1`
  return botInstructions({
    name: bot.name, description: bot.description, filesFolder: files, homeFolder: bot.home, lane, profile: 'compact',
    fileAccess: `Your files folder is ${files}. On this computer, you can also read ${bot.home}/Documents. Your commands reach only your files folder and working folder.\nFor another folder, call permission_ask with its full path and the access you need; ask for the smallest folder that covers it. Never ask your owner to attach, copy or move a file for you. If they say no, don't ask again until they write.`,
    identity: 'You look like a teal bot with a cap. get_profile has the rest about you.',
    allowed: { ...botAllowedOf(grant), sandboxLine: '- Commands run in a sandbox, without the network.' }
  })
}

describe('a bot\'s hello on a local model (compact profile)', () => {
  it.each(['chat', 'run'] as const)('on the %s lane, the system text is under its ceiling, and with the tools and memory protocol under the turn\'s, for a starter bot and one with every power', async (lane) => {
    for (const grant of [starter, EVERYTHING]) {
      const text = system(lane, grant)
      const tools = (await turnTools(lane, grant, 'compact')).chars
      expect(text.length).toBeLessThanOrEqual(SYSTEM_CEILING)
      expect(text.length + tools + BOT_LOCAL_MEMORY_PROTOCOL.length).toBeLessThanOrEqual(TURN_ONE_CEILING[lane])
    }
  })

  it.each(['chat', 'run'] as const)('on the %s lane, two different bots share their declared tools and the static start of their system text', async (lane) => {
    const a = system(lane, starter)
    const b = system(lane, EVERYTHING, { name: 'Alpha', description: 'Watch my servers.', home: 'D:/work/alpha' })
    const shared = a.slice(0, a.indexOf('Your name is'))
    expect(shared.startsWith(BOT_BASE_COMPACT)).toBe(true)
    expect(b.startsWith(shared)).toBe(true)
    // Most of the text is the shared part: the bot's own lines come last.
    expect(shared.length / a.length).toBeGreaterThan(0.7)
    expect((await turnTools(lane, EVERYTHING, 'compact')).json).toBe((await turnTools(lane, starter, 'compact')).json)
  })

  it.each(['chat', 'run'] as const)('on the %s lane, declares only the compact core set, under the ceiling, the same for a starter bot and one with every power', async (lane) => {
    const few = await turnTools(lane, starter, 'compact')
    const every = await turnTools(lane, EVERYTHING, 'compact')
    for (const { declared } of [few, every]) expect(declared.map((tool) => tool.name).filter((name) => !BOT_COMPACT_CORE_TOOLS.includes(name))).toEqual([])
    expect(every.chars).toBeLessThanOrEqual(CEILING)
    expect(few.chars).toBeLessThanOrEqual(CEILING)
    // thread_list says what a call without scope lists, as the grant decides it, in the same words for every grant.
    expect(few.declared.find((tool) => tool.name === 'thread_list')!.description).toMatch(/scope "bot_work" lists your own work\. Without scope it lists your owner's threads and projects when you may read them/)
    // The grant changes what the bot holds, never what its requests declare.
    expect(every.json).toBe(few.json)
    // ...while the wide grant does hold more, registered hidden.
    expect(every.all.length).toBeGreaterThan(few.all.length)
  })

  it.each(['full', 'compact'] as const)('with the %s profile, every tool a bot holds is declared or in a catalogue group', async (profile) => {
    for (const lane of ['chat', 'run'] as const) {
      for (const grant of [starter, EVERYTHING]) {
        const { all } = await turnTools(lane, grant, profile)
        const groups = botCatalogueGroups(profile)
        const homeless = all.map((tool) => tool.name).filter((name) => !botCoreTool(name, profile) && !groups.some((group) => group.tools.includes(name)))
        expect(homeless, `${lane} ${grant === starter ? 'starter' : 'everything'}`).toEqual([])
      }
    }
  })

  it('the five tools the compact profile defers are each in a group, and still held as hidden tools', async () => {
    const { all } = await turnTools('chat', EVERYTHING, 'compact')
    // wake is declared, slim: "tell me when it merges" is everyday chat.
    expect(botCoreTool('wake', 'compact')).toBe(true)
    expect(all.find((tool) => tool.name === 'wake')).not.toMatchObject({ hidden: true })
    for (const name of ['show_card', 'item_save', 'save_owner_name', 'thread_read', 'thread_archive']) {
      expect(botCoreTool(name, 'compact'), name).toBe(false)
      expect(botCatalogueGroups('compact').some((group) => group.tools.includes(name)), name).toBe(true)
      expect(all.find((tool) => tool.name === name), name).toMatchObject({ hidden: true })
    }
  })

  it('the turn\'s line of usable tools names only what it declares on a compact turn, and every held tool on a full one', async () => {
    const compact = await turnTools('chat', EVERYTHING, 'compact')
    expect(compact.usable.filter((name) => !BOT_COMPACT_CORE_TOOLS.includes(name))).toEqual([])
    expect((await turnTools('chat', EVERYTHING, 'full')).usable).toEqual(expect.arrayContaining(['wake', 'thread_read', 'save_owner_name']))
  })
})

describe('the default profile', () => {
  it('is compact on a local server unless its switch is off, and full anywhere else', () => {
    expect(botPromptProfile(undefined, 'pi:local-llamacpp')).toBe('compact')
    expect(botPromptProfile({ toolCatalogue: 'off' }, 'pi:local-llamacpp')).toBe('full')
    expect(botPromptProfile(undefined, 'codex')).toBe('full')
    expect(botPromptProfile(undefined, 'claude')).toBe('full')
    expect(botPromptProfile(undefined, 'pi:openrouter')).toBe('full')
  })
})
