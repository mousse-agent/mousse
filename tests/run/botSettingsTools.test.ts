/**
 * Mousse's settings through the app tools, as a bot's turn reaches them: the grant compiled for the turn, its authority,
 * the registry, and the settings tools over a real settings store, wired by the daemon's own `settingsToolHost`.
 *
 * Inputs:
 * - Each setting: every one a bot may change, with another value of its kind; the ones it is only told, and the ones it
 *   is not (`CLOSED`): what agents and bots may do and where they work, what goes on or records by itself, the tools,
 *   servers and accounts there are.
 * - Values: one the setting does not take, a mix with a good one, an unknown id, none at all.
 * - A model: by name, by a name two accounts have, by a name none has, by id, with a level, and the words for none.
 * - Shortcuts: the app's and the pill's, one Mousse keeps for itself, one in use already, none, the default one.
 * - Who asks: a chat turn, work, a consult, a subagent, a chat Group, a thread's own agent.
 * - What stops a save: a meeting that records; a theme edited while the models are looked up.
 * - Mousse's line about a change, and what its Undo puts back: each setting, a model with its level and name, a theme's
 *   own accent, a theme gone since, what was changed again since.
 * - What a bot reads, over a profile with an API key, a server's token and an account's address in it.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { MousseConfigStore } from '../../src/mms/config/MousseConfigStore'
import { putSettingsBack } from '../../src/mms/run/mcp/appTools/settings'
import { entryLabel, settingsToolHost } from '../../src/mms/settings/saveSettings'
import { SettingsStore } from '../../src/mms/settings/SettingsStore'
import type { BotSettingsUndo } from '../../src/shared/bots/personal/cards'
import { BOT_SETTINGS_TOOLS, botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { BOT_SETTINGS, settingChanges, settingValue, settingValueText, type SettingChanged, type SettingKind } from '../../src/shared/bots/personal/mousseSettings'
import { COMMANDS, defaultBindingFor } from '../../src/shared/commands'
import { getDefaultSettings, threadNotificationChannels, type LlmProviderOption, type MousseSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

/** Every setting a bot is neither given nor told: a group of them by its name when a bot has nothing in it. */
const CLOSED = [
  'agents',
  'appearance.theme', 'appearance.userTheme', 'appearance.userThemes',
  'botModel.instanceId', 'botModel.llmProvider',
  'integrations.mcp.enableForAgents', 'integrations.mcp.enableForMainAgent', 'integrations.mcp.enabledServers', 'integrations.mcp.relay',
  'integrations.skills.enableForAgents', 'integrations.skills.enableForMainAgent', 'integrations.skills.enabledSkills', 'integrations.skills.model',
  'integrations.tools.enabledTools',
  'notifications.threadCompletionSound',
  'profile',
  'provider.instanceId', 'provider.llmProvider',
  'storage',
  'title.instanceId', 'title.llmProvider'
]
const TOLD = [
  'agentAccess.computerDriver', 'agentAccess.computerUse',
  'branches.instructions',
  'errorReports.anonymous', 'errorReports.enabled',
  'experimental.botAsksFirstOff', 'experimental.profiler.enabled', 'experimental.subagentWorktrees',
  'guardrails.botExchangeLimit', 'guardrails.botMessageMaxChars', 'guardrails.chainNudgeAt', 'guardrails.chainPauseAt', 'guardrails.commandMaxHours', 'guardrails.secretWaitMinutes',
  'integrations.mcp.enabled', 'integrations.skills.enabled', 'integrations.tools.enabled',
  'permissions.defaultMode', 'pill.meeting.sources',
  'runs.goalTurnLimit', 'runs.newThreadWorktree', 'runs.resumeAfterRestart', 'runs.resumeAfterUsageLimit', 'runs.usageLimitPauseCap',
  'shortcuts.approval.allow', 'shortcuts.approval.deny', 'shortcuts.composer.dictate', 'shortcuts.pill.dictate', 'shortcuts.pill.meetingNotes', 'shortcuts.pill.voiceChat', 'title.prompt'
]

const model = (id: string, label: string, title: 'held' | 'unavailable' = 'held') => ({ id, label, efforts: ['low', 'high'], title: { state: title } })
const PROVIDERS = [
  { id: 'claude', instanceId: 'claude', label: 'Claude Code', models: [model('opus', 'Opus 5.6'), model('haiku', 'Haiku 5.5')] },
  { id: 'claude', instanceId: 'claude_2', label: 'Studio', models: [model('opus', 'Opus 5.6')] },
  { id: 'codex', instanceId: 'codex', label: 'Codex', models: [model('gpt-6.2-sol', 'GPT-6.2 Sol', 'unavailable')] }
] as unknown as LlmProviderOption[]

const changeable = BOT_SETTINGS.filter((setting) => setting.kind)
/** The shortcuts only the owner sets: they answer an agent's permission request, or start a recording. */
const OWNER_KEYS = ['shortcuts.approval.allow', 'shortcuts.approval.deny', 'shortcuts.composer.dictate', 'shortcuts.pill.voiceChat', 'shortcuts.pill.dictate', 'shortcuts.pill.meetingNotes']
const SHORTCUTS = COMMANDS.filter((command) => !command.fixed && !OWNER_KEYS.includes(`shortcuts.${command.id}`))

/** Another value the setting takes than `now`. */
function another(kind: SettingKind, now: unknown): unknown {
  switch (kind.type) {
    case 'switch': return !now
    case 'choice': return kind.choices.find((choice) => choice !== now)
    case 'number': return now === kind.min ? kind.max : kind.min
    case 'text': return 'in-a-few-words'
    case 'color': return '#123456'
    case 'font': return { source: 'installed', family: 'Test Sans' }
    case 'model': return { instanceId: 'claude', model: 'haiku' }
    case 'bot': return 'bot-2'
    case 'shortcut': return 'CommandOrControl+Alt+Shift+F9'
  }
}

describe('a bot\'s settings tools', () => {
  let fx: DelegationFixture | undefined
  let home: string | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const world = async (options: { botTools?: Partial<NonNullable<CompileInput['botTools']>>; role?: 'activation' | 'context' | 'subagent'; thread?: true } = {}) => {
    fx = delegationFixture()
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bot-settings-')))
    const settings = new SettingsStore(MousseConfigStore.loadProfile(home))
    const told: MousseSettings[] = []
    let recording = false
    let looking = async () => {}
    const lines: Array<{ changed: string[]; undo: BotSettingsUndo }> = []
    let held: string | undefined
    const words = ({ setting, from, to }: SettingChanged) => `${setting.name}: ${[from, to].map((value) => settingValueText(setting.kind, value, process.platform, (_of, id) => `«${id}»`)).join(' → ')}`
    const host = settingsToolHost({
      settings,
      meetings: { isActive: () => recording },
      harness: { listedLlmProviders: () => PROVIDERS, modelName: (_: string, id: string) => (id === 'retired' ? undefined : `Name of ${id}`) },
      botModels: { pickable: async () => (await looking(), [{ instanceId: 'codex', entry: 'Codex', model: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: [], names: ['sol'] }, { instanceId: 'claude', entry: 'Claude Code', model: 'haiku', label: 'Haiku 5.5', efforts: [] }]) },
      personalBots: { list: () => [{ id: 'bot-1', name: 'Alpha' }, { id: 'bot-2', name: 'Beta' }, { id: 'bot-3', name: 'Twin' }, { id: 'bot-4', name: 'twin' }] }
    } as never, (saved) => told.push(saved))
    const profile = join(home, 'profile')
    const scratch = join(profile, 'bots', 'scratch', 'act-1')
    const files = join(profile, 'bots', 'files', 'alpha')
    for (const folder of [scratch, files]) mkdirSync(folder, { recursive: true })
    const grant = botStarterManifest()
    const compiled = compileBotThread({
      grant, digest: botManifestDigest(grant), thread: {}, scratch, profileHome: profile, filesFolder: files,
      nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 600_000 },
      botTools: { escalate: true, consult: false, memory: true, themes: true, ...options.botTools }
    })
    if (!compiled.ok) throw new Error(compiled.error.message)
    const role = options.role ?? 'activation'
    const authority = createBotAuthority({
      files: NO_FILE_SCOPE, activationId: 'act-1', role, permissions: compiled.permissions, waiting: () => false,
      counters: { charge: () => ({ ok: true, count: 1 }) }, time: { deadline: () => 0, signal: new AbortController().signal }, spend: null
    })
    const run = await fx.runningRun('home')
    const fake = fakeAppToolHost({ settings: () => host, botRole: (id) => (id === 'home' && !options.thread ? role : undefined), permissionModeFor: () => 'ask' })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host, { bots: () => ({ host: {
      activationOf: () => ({ botId: 'bot-1', activationId: 'act-1', lane: 'chat', role }),
      settingsHeld: (activationId: string, changes: unknown) => (expect([activationId, typeof changes]).toEqual(['act-1', 'object']), held),
      settingsChanged: (activationId: string, changed: readonly SettingChanged[], undo: BotSettingsUndo) => {
        expect(activationId).toBe('act-1')
        lines.push({ changed: changed.map(words), undo })
      }
    } as never }) })
    turns.register(appTurn({ threadId: 'home', runId: run.runId, approvals: 'never', ...(options.thread ? {} : { bot: authority }), ...(role === 'subagent' ? { subagent: true } : {}) }))
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const outcome = await registry.call(name, args, request({ threadId: 'home', runId: run.runId }))
      return { error: outcome.isError === true, text: refusalOf(outcome)?.message ?? outcome.text }
    }
    /** What a call that must work answers. */
    const answers = async (name: string, args: Record<string, unknown> = {}) => {
      const { error, text } = await call(name, args)
      if (error) throw new Error(text)
      return JSON.parse(text)
    }
    const set = (changes: Record<string, unknown>) => answers('settings_set', { changes })
    /** The words of a call that changes nothing. */
    const refused = async (changes: unknown) => {
      const before = settings.get()
      const saved = told.length
      const { error, text } = await call('settings_set', { changes })
      expect(error).toBe(true)
      expect(settings.get()).toEqual(before)
      expect(told).toHaveLength(saved)
      return text
    }
    const listed = () => registry.listForThread('home', run.runId).map((tool) => tool.name).filter((name) => name.startsWith('settings_')).sort()
    return { settings, told, call, answers, set, refused, listed, record: (on: boolean) => { recording = on }, whileLooking: (then: () => void) => { looking = async () => then() }, hold: (words: string) => { held = words }, lines, undo: (line = lines.at(-1)!) => putSettingsBack(JSON.parse(JSON.stringify(line.undo)), host) }
  }

  describe('what a bot may change', () => {
    /** Every setting of a new profile that is on no list of a bot's, or the highest group with none that is. */
    const unlisted = (node: object, path: string[] = []): string[] => Object.entries(node).flatMap(([key, value]): string[] => {
      const id = [...path, key].join('.')
      if (BOT_SETTINGS.some((setting) => setting.id === id)) return []
      return BOT_SETTINGS.some((setting) => setting.id.startsWith(`${id}.`)) ? unlisted(value ?? {}, [...path, key]) : [id]
    })

    it('leaves out each setting named here, and no other a new profile has', () => {
      expect(unlisted(getDefaultSettings()).sort()).toEqual(CLOSED)
      expect(BOT_SETTINGS.filter((setting) => !setting.kind).map((setting) => setting.id).sort()).toEqual(TOLD)
    })

    it('is nothing about what agents and bots may do, where they work, what goes on by itself, or the tools, servers and accounts there are', () => {
      expect(changeable.filter((setting) => /^(permissions|agentAccess|guardrails|integrations|errorReports|storage|agents|profile|provider\.instances)\b|resume|worktree|record|meeting|prompt|instructions/i.test(setting.id))).toEqual([])
    })

    it.each(['darwin', 'win32', 'linux'])('takes keys, none and the default for each shortcut on %s, never keys Mousse keeps for itself', (platform) => {
      for (const { id } of SHORTCUTS) {
        const value = (given: unknown) => { const changes = settingChanges({ [`shortcuts.${id}`]: given }, platform); return 'problem' in changes ? 'refused' : changes[0]!.value }
        expect(value('CommandOrControl+Alt+Shift+F9'), id).toBe('CommandOrControl+Alt+Shift+F9')
        expect(value(null), id).toBeNull()
        expect(value('default'), id).toBe(defaultBindingFor(id, platform))
        expect([value('CommandOrControl+C'), value('nonsense'), value(3)], id).toEqual(['refused', 'refused', 'refused'])
      }
    })

    it('has every shortcut a person can change but the ones that answer an agent\'s permission request or turn on the microphone', () => {
      const all = COMMANDS.filter((command) => !command.fixed).map((command) => `shortcuts.${command.id}`)
      expect(all).toEqual(expect.arrayContaining(OWNER_KEYS))
      expect(changeable.filter((setting) => setting.kind!.type === 'shortcut').map((setting) => setting.id)).toEqual(all.filter((id) => !OWNER_KEYS.includes(id)))
    })
  })

  it('changes each of them, tells every window, says so in a line of Mousse\'s own, and Undo puts back what it was', async () => {
    const t = await world()
    for (const setting of changeable) {
      const was = t.settings.get()
      const before = settingValue(setting, was, process.platform)
      const value = another(setting.kind!, before)
      const { changed } = await t.set({ [setting.id]: value })
      expect(changed, setting.id).toEqual([{ setting: setting.id, name: setting.name, before, now: value }])
      expect(t.told.at(-1), setting.id).toEqual(t.settings.get())
      expect(t.lines.at(-1)!.changed, setting.id).toEqual([expect.stringMatching(/^.+: .+ → .+$/)])
      expect(t.undo(), setting.id).toEqual([])
      expect(settingValue(setting, t.settings.get(), process.platform), setting.id).toEqual(before)
      expect(t.told.at(-1), setting.id).toEqual(t.settings.get())
    }
    expect(t.lines).toHaveLength(changeable.length)
    // Nothing else moved: each one of them holds what a new profile's does.
    for (const setting of BOT_SETTINGS) expect(settingValue(setting, t.settings.get(), process.platform), setting.id).toEqual(settingValue(setting, getDefaultSettings(), process.platform))
  })

  it('reads every setting but the shortcuts, or one group, with what each takes, and the ones only the owner changes apart', async () => {
    const t = await world()
    const all = await t.answers('settings_read')
    expect(all.settings.map((row: { setting: string }) => row.setting)).toEqual(changeable.filter((setting) => setting.kind!.type !== 'shortcut').map((setting) => setting.id))
    expect(all.yourOwnerChanges.map((row: { setting: string }) => row.setting).sort()).toEqual(TOLD.filter((id) => !id.startsWith('shortcuts.')))
    expect(all.settings).toContainEqual({ setting: 'appearance.animationSpeed', name: 'Animation speed', value: 'normal', choices: expect.arrayContaining(['off', 'normal']) })
    expect(all.settings).toContainEqual({ setting: 'pill.toastSeconds', name: 'Seconds a reply stays above the pill', value: expect.any(Number), min: 1, max: 60 })
    const shortcuts = await t.answers('settings_read', { group: 'shortcuts' })
    expect(shortcuts.settings).toHaveLength(SHORTCUTS.length)
    expect(shortcuts.yourOwnerChanges.map((row: { setting: string }) => row.setting)).toEqual(OWNER_KEYS)
    expect((await t.answers('settings_read', { group: 'speech' }))).toEqual({ settings: [expect.objectContaining({ setting: 'speech.speed' })] })
    expect((await t.call('settings_read', { group: 'secrets' })).error).toBe(true)
  })

  it('reads a sound or notice never chosen as the app plays it', async () => {
    const t = await world()
    const sounds = async () => (await t.answers('settings_read', { group: 'notifications' })).settings.filter((row: { setting: string }) => /^notifications\.events\.completed\./.test(row.setting)).map((row: { value: unknown }) => row.value)
    const played = () => Object.values(threadNotificationChannels(t.settings.get().notifications, 'completed'))
    const first = await sounds()
    expect([...first].sort()).toEqual(played().sort())
    t.settings.set({ notifications: { threadCompletionSound: !t.settings.get().notifications.threadCompletionSound } })
    expect(await sounds()).not.toEqual(first)
    expect((await sounds()).sort()).toEqual(played().sort())
  })

  it('refuses every closed setting and the ones only the owner changes, and saves nothing', async () => {
    const t = await world()
    for (const id of [...CLOSED, 'nothing', 'toString', 'provider', 'appearance']) expect(await t.refused({ [id]: true }), id).toMatch(/There is no setting/)
    for (const id of TOLD) expect(await t.refused({ [id]: true }), id).toMatch(/is changed by your owner, in Settings/)
  })

  it.each([
    ['a word where it takes true or false', { 'appearance.acrylic': 'off' }, 'appearance.acrylic takes true or false.'],
    ['a choice it does not have', { 'appearance.animationSpeed': 'warp' }, 'appearance.animationSpeed takes '],
    ['a number outside its range', { 'pill.toastSeconds': 61 }, 'pill.toastSeconds takes a whole number from 1 to 60.'],
    ['part of a number', { 'pill.toastSeconds': 1.5 }, 'pill.toastSeconds takes a whole number'],
    ['a color by name', { 'appearance.accentColor': 'red' }, 'takes a color as #rrggbb'],
    ['a font with no family', { 'appearance.codeFont': { source: 'installed' } }, 'appearance.codeFont takes {source'],
    ['a font Settings downloads', { 'appearance.codeFont': { source: 'google', family: 'Fira Code' } }, 'your owner picks a Google font in Settings'],
    ['text past its length', { 'branches.prefix': 'x'.repeat(101) }, 'branches.prefix takes text of at most 100 characters.'],
    ['keys Mousse keeps for itself', { [`shortcuts.${COMMANDS.find((command) => !command.fixed)!.id}`]: 'CommandOrControl+C' }, 'takes keys such as'],
    ['a good change beside a bad one', { 'appearance.renderMath': false, 'appearance.acrylic': 'off' }, 'appearance.acrylic takes true or false.'],
    ['nothing', {}, 'changes is an object of settings'],
    ['a list', ['appearance.acrylic'], 'changes is an object of settings']
  ])('refuses %s, says what it takes, and saves nothing', async (_name, changes, words) => {
    const t = await world()
    expect(await t.refused(changes)).toContain(words)
  })

  describe('a model', () => {
    it('is set by its name, with its account, provider and shown name, as Settings saves it', async () => {
      const t = await world()
      await t.set({ 'provider.model': 'haiku' })
      expect(t.settings.get().provider).toMatchObject({ instanceId: 'claude', llmProvider: 'claude', model: 'haiku', name: 'Name of haiku' })
      await t.set({ 'botModel.model': 'Sol', 'title.model': 'Haiku' })
      expect(t.settings.get().botModel).toMatchObject({ instanceId: 'codex', llmProvider: 'codex', model: 'gpt-6.2-sol' })
      expect(t.settings.get().title).toMatchObject({ instanceId: 'claude', model: 'haiku' })
    })

    it('two accounts have is named with the account, or answered with both', async () => {
      const t = await world()
      const text = await t.refused({ 'provider.model': 'opus' })
      expect(text).toContain('More than one model')
      expect(text).toContain('"instanceId":"claude_2"')
      await t.set({ 'provider.model': 'opus on Studio' })
      expect(t.settings.get().provider).toMatchObject({ instanceId: 'claude_2', model: 'opus' })
    })

    it('that is not here, or can\'t do this, is refused with what can', async () => {
      const t = await world()
      expect(await t.refused({ 'provider.model': 'Nova' })).toMatch(/No model here is called "Nova".*gpt-6\.2-sol/)
      expect(await t.refused({ 'title.model': { instanceId: 'codex', model: 'gpt-6.2-sol' } })).toContain('can\'t use')
      expect(await t.refused({ 'botModel.model': { instanceId: 'claude_2', model: 'opus' } })).toContain('can\'t use')
    })

    it('takes a level it has, and drops the last model\'s', async () => {
      const t = await world()
      await t.set({ 'provider.model': { instanceId: 'claude', model: 'haiku', effort: 'high' } })
      expect(t.settings.get().provider.effort).toBe('high')
      expect(await t.refused({ 'provider.model': { instanceId: 'claude', model: 'haiku', effort: 'huge' } })).toContain('takes effort low, high')
      await t.set({ 'provider.model': 'GPT-6.2 Sol' })
      expect(t.settings.get().provider).not.toHaveProperty('effort')
    })

    it('goes back to automatic, and titles to the first line only', async () => {
      const t = await world()
      await t.set({ 'title.model': 'haiku', 'botModel.model': 'haiku' })
      expect((await t.set({ 'title.model': 'first line only', 'botModel.model': 'automatic' })).changed.map((change: { now: unknown }) => change.now)).toEqual(['first line only', 'automatic'])
      expect(t.settings.get().title).toMatchObject({ instanceId: '', model: '', mode: 'off' })
      expect((await t.set({ 'title.model': 'automatic' })).changed[0]).toMatchObject({ before: 'first line only', now: 'automatic' })
      expect(t.settings.get().title).not.toHaveProperty('mode')
      expect(await t.refused({ 'provider.model': 'automatic' })).toContain('No model')
    })
  })

  describe('a shortcut', () => {
    const [first, second] = SHORTCUTS.filter((command) => command.scope !== 'global')
    const pill = COMMANDS.find((command) => !command.fixed && command.scope === 'global')!

    it('of the app and of the pill is kept where Settings keeps it, goes off, and goes back to its default', async () => {
      const t = await world()
      const before = (await t.set({ [`shortcuts.${first!.id}`]: null, [`shortcuts.${pill.id}`]: 'CommandOrControl+Alt+Shift+F9' })).changed
      expect(t.settings.get().shortcuts).toEqual({ [first!.id]: null })
      expect(t.settings.get().pill?.shortcuts).toEqual({ [pill.id]: 'CommandOrControl+Alt+Shift+F9' })
      const after = (await t.set({ [`shortcuts.${first!.id}`]: 'default', [`shortcuts.${pill.id}`]: 'default' })).changed
      expect(after.map((change: { now: unknown }) => change.now)).toEqual(before.map((change: { before: unknown }) => change.before))
      expect(t.settings.get().shortcuts).toEqual({})
    })

    it('given keys something else has says so', async () => {
      const t = await world()
      expect(await t.set({ [`shortcuts.${first!.id}`]: 'CommandOrControl+Alt+Shift+F9' })).not.toHaveProperty('notes')
      const { notes } = await t.set({ [`shortcuts.${second!.id}`]: 'CommandOrControl+Alt+Shift+F9' })
      expect(notes).toEqual([expect.stringContaining('now share')])
      expect(notes[0]).toContain(first!.title)
    })
  })

  it('changes the accent of the owner\'s theme when it has one, as Settings does', async () => {
    const t = await world()
    const theme = (id: string, accent: string) => ({ id, name: id, base: 'dark' as const, colors: {}, css: '', accent })
    t.settings.set({ appearance: { userThemes: [theme('user-one', '#aa0000'), theme('user-two', '#00aa00')], userTheme: 'user-one', accentColor: '#0000aa' } })
    expect((await t.set({ 'appearance.accentColor': '#ABCDEF' })).changed[0]).toMatchObject({ before: '#aa0000', now: '#abcdef' })
    const { userThemes, accentColor } = t.settings.get().appearance
    expect(userThemes.map((each) => each.accent)).toEqual(['#abcdef', '#00aa00'])
    expect(accentColor).toBe('#0000aa')
  })

  it('gives the pill to a bot by name, and names them when none or two are called that', async () => {
    const t = await world()
    await t.set({ 'pill.botId': 'beta' })
    expect(t.settings.get().pill?.botId).toBe('bot-2')
    expect(await t.refused({ 'pill.botId': 'Gamma' })).toMatch(/No bot here is called "Gamma".*Alpha/)
    expect(await t.refused({ 'pill.botId': 'Twin' })).toContain('More than one bot')
    await t.set({ 'pill.botId': null })
    expect(t.settings.get().pill?.botId).toBeNull()
  })

  it('does not hide the pill while a meeting records', async () => {
    const t = await world()
    await t.set({ 'pill.enabled': true })
    t.record(true)
    expect(await t.refused({ 'pill.enabled': false })).toBe('Stop the meeting recording first. Nothing was changed.')
    t.record(false)
    await t.set({ 'pill.enabled': false })
  })

  describe('Mousse\'s line about a change', () => {
    it('has every setting of the call that is another now, and there is none for a call that changed nothing', async () => {
      const t = await world()
      await t.refused({ 'appearance.acrylic': 'off' })
      await t.answers('settings_read')
      await t.set({ 'appearance.renderMath': t.settings.get().appearance.renderMath })
      expect(t.lines).toEqual([])
      await t.set({ 'appearance.renderMath': true, 'appearance.chatWidth': 'full', 'pill.botId': 'Beta', 'appearance.animationSpeed': 'fast' })
      expect(t.lines.map((line) => line.changed)).toEqual([['Chat width: normal → full', 'Bot for the pill: the built-in bot → «bot-2»', 'Animation speed: normal → fast']])
      t.undo()
      expect([t.settings.get().appearance.chatWidth, t.settings.get().pill?.botId, t.settings.get().appearance.animationSpeed]).toEqual(['normal', null, 'normal'])
    })

    it('names the account of a model, and its Undo brings the last one back with its level and name', async () => {
      const t = await world()
      await t.set({ 'provider.model': { instanceId: 'claude', model: 'haiku', effort: 'high' }, 'title.model': 'first line only', 'botModel.model': 'sol' })
      const was = t.settings.get()
      await t.set({ 'provider.model': { instanceId: 'claude_2', model: 'opus' }, 'title.model': 'Haiku on Claude Code', 'botModel.model': 'automatic' })
      expect(t.lines.at(-1)!.changed).toEqual([
        expect.stringMatching(/^Default model: .*haiku.*, high, «claude» → .*opus.*, «claude_2»$/i),
        expect.stringMatching(/^Thread titles: first line only → .*haiku.*, «claude»$/i),
        expect.stringMatching(/^Bot model: .*gpt.*, «codex» → automatic$/i)
      ])
      t.undo()
      expect([t.settings.get().provider, t.settings.get().title, t.settings.get().botModel]).toEqual([was.provider, was.title, was.botModel])
      // One no account lists any more keeps the name it was chosen by.
      t.settings.set({ provider: { instanceId: 'claude', llmProvider: 'claude', model: 'retired', name: 'Old One' } })
      await t.set({ 'provider.model': 'haiku' })
      t.undo()
      expect(t.settings.get().provider).toMatchObject({ model: 'retired', name: 'Old One' })
    })

    it('names two accounts of one provider apart, by the names Settings shows', () => {
      const name = (id: string) => entryLabel({ harness: { listedLlmProviders: () => PROVIDERS } } as never, id)
      expect([name('claude'), name('claude_2'), name('gone')]).toEqual([...['claude', 'claude_2'].map((id) => PROVIDERS.find((entry) => entry.instanceId === id)!.label), undefined])
      expect(name('claude')).not.toBe(name('claude_2'))
      expect(entryLabel({ harness: undefined } as never, 'claude')).toBeUndefined()
    })

    it('has an Undo that leaves alone what was changed since, names it, and puts back the rest', async () => {
      const t = await world()
      const values = () => [t.settings.get().appearance.animationSpeed, t.settings.get().appearance.chatWidth]
      await t.set({ 'appearance.animationSpeed': 'fast', 'appearance.chatWidth': 'full' })
      t.settings.set({ appearance: { animationSpeed: 'off' } })
      expect(t.undo()).toEqual(['Animation speed'])
      expect(values()).toEqual(['off', 'normal'])
      // Both changed since: nothing is saved.
      const saved = t.told.length
      expect(t.undo()).toEqual(['Animation speed', 'Chat width'])
      expect([values(), t.told.length]).toEqual([['off', 'normal'], saved])
    })

    it.each([
      ['the level of a model', { 'provider.model': { instanceId: 'claude', model: 'haiku' } }, { provider: { effort: 'high' } }, 'Default model'],
      ['an accent', { 'appearance.accentColor': '#abcdef' }, { appearance: { accentColor: '#123456' } }, 'Accent color'],
      ['a shortcut', { 'shortcuts.thread.new': 'CommandOrControl+Alt+Shift+F9' }, { shortcuts: { 'thread.new': 'CommandOrControl+Alt+Shift+F8' } }, 'Shortcut: New thread']
    ] as const)('has an Undo that sees %s was changed since', async (_name, changes, later, name) => {
      const t = await world()
      await t.set(changes)
      t.settings.set(later as never)
      const kept = t.settings.get()
      expect(t.undo()).toEqual([name])
      expect(t.settings.get()).toEqual(kept)
    })

    it('puts the accent back on the theme it was taken from, whatever theme is on by then, and nowhere once that theme is gone', async () => {
      const t = await world()
      const theme = (id: string, accent: string) => ({ id, name: id, base: 'dark' as const, colors: {}, css: '', accent })
      t.settings.set({ appearance: { userThemes: [theme('user-one', '#aa0000'), theme('user-two', '#00aa00')], userTheme: 'user-one', accentColor: '#0000aa' } })
      await t.set({ 'appearance.accentColor': '#abcdef' })
      t.settings.set({ appearance: { userTheme: 'user-two' } })
      expect(t.undo()).toEqual([])
      const accents = () => t.settings.get().appearance.userThemes.map((each) => [each.id, each.accent])
      expect(accents()).toEqual([['user-one', '#aa0000'], ['user-two', '#00aa00']])
      t.settings.set({ appearance: { userThemes: [theme('user-one', '#cc0000'), theme('user-two', '#00aa00')] } })
      expect(t.undo()).toEqual(['Accent color'])
      expect(accents()).toEqual([['user-one', '#cc0000'], ['user-two', '#00aa00']])
      t.settings.set({ appearance: { userThemes: [theme('user-two', '#00aa00')] } })
      expect(t.undo()).toEqual(['Accent color'])
      expect(accents()).toEqual([['user-two', '#00aa00']])
      expect(t.settings.get().appearance.accentColor).toBe('#0000aa')
    })

    it('is not undone while Settings would refuse it: the pill stays while a meeting records', async () => {
      const t = await world()
      await t.set({ 'pill.enabled': true })
      t.record(true)
      expect(() => t.undo()).toThrow('Stop the meeting recording first')
      expect(t.settings.get().pill?.enabled).toBe(true)
    })
  })

  it('saves nothing when the change came to wait for the owner while it looked a model up', async () => {
    const t = await world()
    t.whileLooking(() => t.hold('Ask first.'))
    expect(await t.refused({ 'appearance.animationSpeed': 'fast', 'botModel.model': 'sol' })).toBe('Ask first.')
    expect(t.lines).toEqual([])
  })

  it('keeps an edit of the theme made while it looked a model up', async () => {
    const t = await world()
    const theme = { id: 'user-one', name: 'One', base: 'dark' as const, colors: {}, css: '', accent: '#aa0000' }
    t.settings.set({ appearance: { userThemes: [theme], userTheme: 'user-one' } })
    t.whileLooking(() => t.settings.set({ appearance: { userThemes: [{ ...theme, name: 'Renamed' }] } }))
    await t.set({ 'appearance.accentColor': '#abcdef', 'botModel.model': 'sol' })
    expect(t.settings.get().appearance.userThemes).toEqual([expect.objectContaining({ name: 'Renamed', accent: '#abcdef' })])
  })

  it('reads no key, sign-in or address, whatever the profile keeps', async () => {
    const t = await world()
    const get = t.settings.get.bind(t.settings)
    t.settings.get = () => ({
      ...get(),
      profile: { name: 'HIDDEN-owner' },
      provider: { ...get().provider, instances: { proxy: { driver: 'pi', enabled: true, config: { apiKey: 'HIDDEN-key', baseUrl: 'https://HIDDEN-host' } } } },
      integrations: { ...get().integrations, mcp: { ...get().integrations.mcp, enabledServers: ['HIDDEN-server'], relay: { runtimes: { 'HIDDEN-relay': true } } } },
      agents: { HIDDEN: 'HIDDEN-agent' },
      storage: { ...get().storage, worktreeFolder: { kind: 'custom', path: '//HIDDEN-share/work' } }
    }) as never
    const groups = ['shortcuts', undefined, ...new Set(BOT_SETTINGS.map((setting) => setting.id.split('.')[0]!))]
    for (const group of groups) expect((await t.call('settings_read', group ? { group } : {})).text, group).not.toContain('HIDDEN')
    expect((await t.call('settings_set', { changes: { 'appearance.renderMath': false } })).text).not.toContain('HIDDEN')
    expect(JSON.stringify(t.lines)).not.toContain('HIDDEN')
  })

  it.each([
    ['a chat turn', { botTools: { frontDesk: true } }, true],
    ['work', {}, true],
    ['a consult', { botTools: { themes: undefined }, role: 'context' as const }, false],
    ['a consult, even were the tools to reach it', { role: 'context' as const }, false],
    ['a subagent, even were the tools to reach it', { role: 'subagent' as const }, false],
    ['a chat Group', { botTools: { themes: undefined, frontDesk: true } }, false],
    ['a thread\'s agent', { thread: true as const }, false]
  ])('%s is offered and runs them: %#', async (_name, options, has) => {
    const t = await world(options)
    expect(t.listed()).toEqual(has ? [...BOT_SETTINGS_TOOLS] : [])
    for (const [name, args] of [['settings_read', {}], ['settings_set', { changes: { 'appearance.renderMath': false } }]] as const) expect((await t.call(name, args)).error, name).toBe(!has)
    expect(t.settings.get().appearance.renderMath).toBe(!has)
  })
})

/** The setting is there by build (`GROUPS_PREVIEW`), so the tools load anew for each. */
describe.each([['without', false], ['with', true]])('the Group notifications setting in a build %s Groups', (_which, groups) => {
  afterEach(() => { vi.doUnmock('../../src/shared/groupsPreview'); vi.resetModules() })

  it(groups ? 'is told and can be changed' : 'is not told, and a change to it is refused', async () => {
    vi.resetModules()
    vi.doMock('../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: groups }))
    const { settingsTools } = await import('../../src/mms/run/mcp/appTools/settings')
    // The owner switched it off in an earlier build.
    let now = { ...getDefaultSettings(), notifications: { ...getDefaultSettings().notifications, groupMessages: false } }
    const set = (patch: { notifications?: object }) => (now = { ...now, notifications: { ...now.notifications, ...patch.notifications } })
    const tools = settingsTools({ settings: () => ({ get: () => now, set }) } as never)
    const call = async (name: string, args: object) => (await tools.find((tool) => tool.name === name)!.handler(args as never, { caller: { threadId: 'home' } } as never)) as { text: string; isError?: boolean }

    const told = JSON.parse((await call('settings_read', { group: 'notifications' })).text) as { settings: { setting: string; value: unknown }[]; yourOwnerChanges?: unknown[] }
    expect(told.settings.map((row) => row.setting)).toContain('notifications.botThreads')
    expect(told.settings.filter((row) => /group/i.test(row.setting))).toEqual(groups ? [{ setting: 'notifications.groupMessages', name: 'Group messages', value: false }] : [])
    expect(told.yourOwnerChanges).toBeUndefined()

    const changed = await call('settings_set', { changes: { 'notifications.groupMessages': true } })
    if (groups) expect(JSON.parse(changed.text)).toEqual({ changed: [{ setting: 'notifications.groupMessages', name: 'Group messages', before: false, now: true }] })
    else expect(changed).toMatchObject({ isError: true, text: expect.stringMatching(/no setting.*Nothing was changed/i) })
    expect(now.notifications.groupMessages).toBe(groups)
  })
})
