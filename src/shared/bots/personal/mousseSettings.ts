import { bindingFor, COMMANDS, defaultBindingFor, formatBinding, parseBinding, reservedMatches, serializeBinding, type CommandId } from '../../commands'
import { normalizeFontChoice, sameFontChoice } from '../../fontSettings'
import { GROUPS_PREVIEW } from '../../groupsPreview'
import { modelChoiceOf } from '../../modelChoice'
import { DEFAULT_PILL_SETTINGS } from '../../pill'
import {
  ANIMATION_SPEEDS,
  CHAT_WIDTHS,
  FROSTED_COMPOSER_RANGES,
  getDefaultSettings,
  normalizeSpeechSettings,
  THREAD_NOTIFICATION_EVENTS,
  threadNotificationChannels,
  TURN_CHANGED_FILES_MODES,
  type MousseSettings,
  type NotificationChannels,
  type ThreadNotificationEvent
} from '../../settings'
import { SPEECH_SPEEDS } from '../../speechRelay'
import { activeUserTheme } from '../../themes/userThemes'
import { EXPIRY_PRESETS } from '../../threadExpiry'

/**
 * What a bot may do with each of Mousse's settings when its owner asks (docs/bots.md, "Mousse's settings"): change it
 * (`change`), tell what it is (`tell`), or neither (`closed`). It changes only what does no harm when words from outside
 * talk it into it: never what agents and bots may do and where they work, what goes on or records by itself, or which
 * tools, servers and accounts there are. What it reads names no key, sign-in or address. Browser-safe.
 *
 * `SETTINGS` names every setting Mousse has: a new one does not compile until it is put on a side.
 */

/** The values a setting takes. */
export type SettingKind =
  | { type: 'switch' }
  | { type: 'choice'; choices: ReadonlyArray<string | number> }
  | { type: 'number'; min: number; max: number; whole?: true }
  | { type: 'text'; max: number }
  | { type: 'color' }
  | { type: 'font' }
  /** A model by its name, or by its entry and id; `words` are the choices that name no model. */
  | { type: 'model'; of: 'default' | 'title' | 'bots'; words: readonly string[] }
  /** One of the owner's bots, or null for the built-in one. */
  | { type: 'bot' }
  /** A keyboard shortcut, null for none, or `default`. */
  | { type: 'shortcut'; command: CommandId }

type Side = { change: string; as: SettingKind } | { tell: string } | 'closed'
type Sides<T> = { readonly [K in keyof Required<T>]: Side | (NonNullable<T[K]> extends readonly unknown[] ? never : NonNullable<T[K]> extends object ? Sides<NonNullable<T[K]>> : never) }

const onOff = (change: string): Side => ({ change, as: { type: 'switch' } })
const oneOf = (change: string, choices: ReadonlyArray<string | number>): Side => ({ change, as: { type: 'choice', choices } })
const from = (change: string, min: number, max: number, whole?: true): Side => ({ change, as: { type: 'number', min, max, ...(whole ? { whole } : {}) } })
const channels = (event: string): Sides<NotificationChannels> => ({
  toast: onOff(`Notify in the app when a thread ${event}`),
  system: onOff(`System notification when a thread ${event}`),
  sound: onOff(`Sound when a thread ${event}`)
})

const SETTINGS: Sides<MousseSettings> = {
  // What bots call the owner has a tool of its own (`save_owner_name`).
  profile: 'closed',
  appearance: {
    // The theme tools change these, and keep the way back.
    theme: 'closed',
    userThemes: 'closed',
    userTheme: 'closed',
    accentColor: { change: 'Accent color', as: { type: 'color' } },
    acrylic: onOff('Window transparency'),
    acrylicIntensity: from('Transparency amount', 0, 100, true),
    appGlass: onOff('In-app glass'),
    appGlassIntensity: from('Glass amount', 0, 100, true),
    renderMath: onOff('Render math'),
    replyPacing: onOff('Replies by paragraph'),
    interfaceFont: { change: 'Interface font', as: { type: 'font' } },
    codeFont: { change: 'Code font', as: { type: 'font' } },
    threadProjectColors: oneOf('Project colors on threads', ['off', 'outline', 'fill', 'gradient']),
    replyPreviews: onOff('Reply previews'),
    threadPathInTitleBar: onOff('Thread path in title bar'),
    animationSpeed: oneOf('Animation speed', ANIMATION_SPEEDS),
    turnChangedFiles: oneOf('Changed files after each turn', TURN_CHANGED_FILES_MODES),
    chatWidth: oneOf('Chat width', CHAT_WIDTHS),
    frostedComposer: onOff('Frosted composer'),
    frostedComposerOpacity: from('Frosted composer opacity', FROSTED_COMPOSER_RANGES.frostedComposerOpacity.min, FROSTED_COMPOSER_RANGES.frostedComposerOpacity.max, true),
    frostedComposerBlur: from('Frosted composer blur', FROSTED_COMPOSER_RANGES.frostedComposerBlur.min, FROSTED_COMPOSER_RANGES.frostedComposerBlur.max, true),
    frostedComposerSaturation: from('Frosted composer color boost', FROSTED_COMPOSER_RANGES.frostedComposerSaturation.min, FROSTED_COMPOSER_RANGES.frostedComposerSaturation.max),
    contextRingInComposer: onOff('Context ring'),
    openBotThreadsInSidePanel: onOff('Open bot threads beside the chat'),
    openSubagentsInSidePanel: onOff('Open subagents beside the thread')
  },
  notifications: {
    // Stands in for a sound not chosen yet: the sound of each event is the setting.
    threadCompletionSound: 'closed',
    allRemoteThreads: onOff('Notify for all threads on my other devices'),
    botThreads: onOff('Notify for bot threads'),
    groupMessages: GROUPS_PREVIEW ? onOff('Group messages') : 'closed',
    events: { completed: channels('has finished'), question: channels('needs you'), idle: channels('has stopped') },
    memoryNotices: onOff('Memory notices')
  },
  // One setting per command, the pill's among them (`shortcuts.<command>`).
  shortcuts: 'closed',
  pill: {
    enabled: onOff('Show the pill'),
    botId: { change: 'Bot for the pill', as: { type: 'bot' } },
    size: oneOf('Pill size', ['small', 'medium', 'large']),
    restOpacity: from('Pill opacity at rest', 0.1, 1),
    toastSeconds: from('Seconds a reply stays above the pill', 1, 60, true),
    shortcuts: 'closed',
    // Where the person dragged it on each screen.
    position: 'closed',
    voice: {
      endOfTurnMs: from('Voice chat: pause before sending, in milliseconds', 500, 1500, true),
      processingCues: onOff('Voice chat: say when a reply is slow')
    },
    meeting: { sources: { tell: 'Meeting notes record' } }
  },
  speech: { speed: oneOf('Read aloud speed', SPEECH_SPEEDS) },
  permissions: { defaultMode: { tell: 'Default permission mode' } },
  agentAccess: { computerUse: { tell: 'Agents can use this computer' }, computerDriver: { tell: 'Computer use driver' } },
  runs: {
    // Runs that go on, and spend, by themselves.
    resumeAfterUsageLimit: { tell: 'Resume after usage limits reset' },
    usageLimitPauseCap: { tell: 'Times in a row a run resumes after a usage limit' },
    resumeAfterRestart: { tell: 'Carry on after a restart' },
    // Whose files agents work on: the project's own, or a copy.
    newThreadWorktree: { tell: 'New threads start in a worktree' },
    privateThreadExpiry: oneOf('Archive private threads after', ['never', ...EXPIRY_PRESETS.map((preset) => preset.id)]),
    // Settings lists it with the guardrails: how long an agent goes on by itself.
    goalTurnLimit: { tell: 'Goal turn limit' },
    keepAwake: onOff('Keep computer awake')
  },
  guardrails: {
    chainNudgeAt: { tell: 'Agent chain nudge' },
    chainPauseAt: { tell: 'Agent chain pause' },
    botExchangeLimit: { tell: 'Bot-to-bot exchange limit' },
    botMessageMaxChars: { tell: 'Bot message length' },
    commandMaxHours: { tell: 'Max background command time, in hours' },
    secretWaitMinutes: { tell: 'Secret request wait, in minutes' }
  },
  experimental: {
    botAsksFirstOff: { tell: 'Bots send without asking first' },
    subagentWorktrees: { tell: 'Worktree per subagent' },
    sidebarAnimations: onOff('Sidebar animations'),
    newChatAnimations: onOff('New chat animations'),
    shimmerAnimations: onOff('Shimmer animations'),
    // On gives every agent the profiler's tools.
    profiler: { enabled: { tell: 'Profiler' } }
  },
  storage: 'closed',
  branches: {
    mode: oneOf('Worktree branch naming', ['static', 'semantic', 'custom']),
    prefix: { change: 'Branch prefix', as: { type: 'text', max: 100 } },
    // Words every later thread's naming follows, as the title prompt's are.
    instructions: { tell: 'Branch naming instructions' }
  },
  errorReports: { enabled: { tell: 'Report button' }, anonymous: { tell: 'File reports without your name' } },
  // A model and what goes with it (its entry, level and name) are one setting.
  provider: {
    llmProvider: 'closed',
    model: { change: 'Default model', as: { type: 'model', of: 'default', words: [] } },
    effort: 'closed',
    name: 'closed',
    instanceId: 'closed',
    // The accounts and what they are signed in with.
    instances: 'closed'
  },
  title: {
    llmProvider: 'closed',
    model: { change: 'Thread titles', as: { type: 'model', of: 'title', words: ['automatic', 'first line only'] } },
    effort: 'closed',
    instanceId: 'closed',
    prompt: { tell: 'Title prompt' },
    mode: 'closed'
  },
  botModel: { llmProvider: 'closed', model: { change: 'Bot model', as: { type: 'model', of: 'bots', words: ['automatic'] } }, instanceId: 'closed' },
  agents: 'closed',
  integrations: {
    tools: { enabled: { tell: 'Mousse tools' }, enabledTools: 'closed', knownTools: 'closed' },
    mcp: { enabled: { tell: 'MCP servers' }, enabledServers: 'closed', relay: 'closed', enableForMainAgent: 'closed', enableForAgents: 'closed' },
    skills: { enabled: { tell: 'Skills' }, enabledSkills: 'closed', model: 'closed', enableForMainAgent: 'closed', enableForAgents: 'closed' }
  }
}

/** A setting a bot may change (`kind`), or only tell its owner about. `id` is where it is kept. */
export interface BotSetting {
  id: string
  name: string
  kind?: SettingKind
}

function listed(node: object, path: string[]): BotSetting[] {
  return Object.entries(node).flatMap(([key, side]: [string, Side | object]): BotSetting[] => {
    const at = [...path, key]
    const id = at.join('.')
    if (side === 'closed') return []
    if ('change' in side) return [{ id, name: side.change, kind: side.as }]
    if ('tell' in side) return [{ id, name: side.tell }]
    return listed(side, at)
  })
}

const SHORTCUT = 'shortcuts.'
/** The keys that answer an agent's permission request, or turn on the microphone. */
const OWNER_KEYS: ReadonlySet<CommandId> = new Set(['approval.allow', 'approval.deny', 'composer.dictate', 'pill.voiceChat', 'pill.dictate', 'pill.meetingNotes'])

/** Every setting a bot may change or tell, the shortcuts last. */
export const BOT_SETTINGS: readonly BotSetting[] = [
  ...listed(SETTINGS, []),
  ...COMMANDS.filter((command) => !command.fixed).map(({ id, title }): BotSetting => ({ id: `${SHORTCUT}${id}`, name: `Shortcut: ${title}`, ...(OWNER_KEYS.has(id) ? {} : { kind: { type: 'shortcut', command: id } }) }))
]

const BY_ID: ReadonlyMap<string, BotSetting> = new Map(BOT_SETTINGS.map((setting) => [setting.id, setting]))

export function botSetting(id: string): BotSetting | undefined {
  return BY_ID.get(id)
}

/** The groups `settings_read` narrows to: the first part of an id. */
export const BOT_SETTING_GROUPS: readonly string[] = [...new Set(BOT_SETTINGS.map((setting) => setting.id.split('.')[0]!))]

function at(value: unknown, id: string): unknown {
  return id.split('.').reduce<unknown>((node, key) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined), value)
}

/** What a setting is now, as `settings_read` gives it and `settings_set` takes it. */
export function settingValue(setting: BotSetting, settings: MousseSettings, platform: string): unknown {
  if (setting.id.startsWith(SHORTCUT)) return bindingFor(setting.id.slice(SHORTCUT.length) as CommandId, { ...settings.shortcuts, ...settings.pill?.shortcuts }, platform)
  if (setting.kind?.type === 'model') {
    const { instanceId, model, ...rest } = setting.kind.of === 'default' ? settings.provider : setting.kind.of === 'title' ? settings.title : settings.botModel
    if (!instanceId || !model) return setting.kind.of === 'default' ? null : 'mode' in rest && rest.mode === 'off' ? 'first line only' : 'automatic'
    return { instanceId, model, ...('effort' in rest && rest.effort ? { effort: rest.effort } : {}) }
  }
  if (setting.id === 'appearance.accentColor') return activeUserTheme(settings.appearance)?.accent || settings.appearance.accentColor
  const [, , event, channel] = setting.id.split('.')
  if (setting.id.startsWith('notifications.events.') && (THREAD_NOTIFICATION_EVENTS as readonly string[]).includes(event!))
    return threadNotificationChannels(settings.notifications, event as ThreadNotificationEvent)[channel as keyof NotificationChannels]
  const value = at(settings, setting.id)
  if (value !== undefined) return value
  if (setting.id === 'speech.speed') return normalizeSpeechSettings().speed
  if (setting.kind?.type === 'text') return ''
  return at({ ...getDefaultSettings(), pill: DEFAULT_PILL_SETTINGS, notifications: { botThreads: false, groupMessages: true, memoryNotices: true } }, setting.id) ?? null
}

/** A model setting's new value: words, or a model by its name or by its entry and id. */
export type SettingModelValue = string | { instanceId: string; model: string; effort?: string }

/** What `value` must be, in words. */
export function settingTakes(kind: SettingKind): string {
  switch (kind.type) {
    case 'switch': return 'true or false'
    case 'choice': return kind.choices.join(', ')
    case 'number': return `a ${kind.whole ? 'whole ' : ''}number from ${kind.min} to ${kind.max}`
    case 'text': return `text of at most ${kind.max} characters`
    case 'color': return 'a color as #rrggbb'
    case 'font': return '{source: "default" or "system"}, or {source: "installed", family}; your owner picks a Google font in Settings, which downloads it'
    case 'model': return `${kind.words.map((word) => `"${word}", `).join('')}a model's name, or {instanceId, model${kind.of === 'default' ? ', effort' : ''}}`
    case 'bot': return 'a bot\'s name, or null for the built-in one'
    case 'shortcut': return 'keys such as CommandOrControl+Shift+K, null for none, or "default"'
  }
}

/** `value` as the setting keeps it, or undefined when it does not take it. */
function accepted(kind: SettingKind, value: unknown, platform: string): { value: unknown } | undefined {
  switch (kind.type) {
    case 'switch': return typeof value === 'boolean' ? { value } : undefined
    case 'choice': return kind.choices.includes(value as string) ? { value } : undefined
    case 'number': return typeof value === 'number' && value >= kind.min && value <= kind.max && (!kind.whole || Number.isInteger(value)) ? { value } : undefined
    case 'text': return typeof value === 'string' && value.length <= kind.max ? { value } : undefined
    case 'color': return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? { value: value.toLowerCase() } : undefined
    case 'font': {
      const font = normalizeFontChoice(value)
      return value && typeof value === 'object' && font.source !== 'google' && sameFontChoice(font, value as typeof font) ? { value: font } : undefined
    }
    case 'bot': return value === null || (typeof value === 'string' && value.trim()) ? { value: value === null ? null : value.trim() } : undefined
    case 'model': {
      if (typeof value === 'string') return value.trim() ? { value: value.trim() } : undefined
      const { instanceId, model, effort } = (value ?? {}) as Record<string, unknown>
      if (typeof instanceId !== 'string' || !instanceId || typeof model !== 'string' || !model || (effort !== undefined && typeof effort !== 'string')) return undefined
      return { value: { instanceId, model, ...(effort && kind.of === 'default' ? { effort } : {}) } }
    }
    case 'shortcut': {
      if (value === null) return { value }
      if (value === 'default') return { value: defaultBindingFor(kind.command, platform) }
      const binding = typeof value === 'string' ? parseBinding(value) : null
      if (!binding || reservedMatches(value as string, platform, kind.command).some((entry) => entry.hard)) return undefined
      return { value: serializeBinding(binding) }
    }
  }
}

/** One setting to change, and the value it gets. */
export interface SettingChange {
  setting: BotSetting & { kind: SettingKind }
  value: unknown
}

/** A setting a call changed: what it was, and what it is now (`settingValue`). */
export interface SettingChanged {
  setting: SettingChange['setting']
  from: unknown
  to: unknown
}

/** The changes a `settings_set` call asks for, or why it asks for none. */
export function settingChanges(changes: unknown, platform: string): SettingChange[] | { problem: string } {
  const entries = changes && typeof changes === 'object' && !Array.isArray(changes) ? Object.entries(changes) : []
  if (!entries.length) return { problem: 'changes is an object of settings and their new values, by the ids settings_read gives.' }
  const out: SettingChange[] = []
  for (const [id, given] of entries) {
    const setting = botSetting(id)
    if (!setting) return { problem: `There is no setting ${JSON.stringify(id)}: settings_read lists them.` }
    const { kind } = setting
    if (!kind) return { problem: `${setting.name} is changed by your owner, in Settings.` }
    const value = accepted(kind, given, platform)
    if (!value) return { problem: `${id} takes ${settingTakes(kind)}.` }
    out.push({ setting: { ...setting, kind }, value: value.value })
  }
  return out
}

/** `changes` by setting id, as an ask keeps them (`BotSettingsAsk`). */
export function settingChangesById(changes: readonly SettingChange[]): Record<string, unknown> {
  return Object.fromEntries(changes.map(({ setting, value }) => [setting.id, value]))
}

/** A value in the words the chat shows. `nameOf`: the name of an account or API, or of a bot, by its id. */
export function settingValueText(kind: SettingKind, value: unknown, platform: string, nameOf: (of: 'entry' | 'bot', id: string) => string | undefined): string {
  if (typeof value === 'boolean') return value ? 'on' : 'off'
  if (kind.type === 'shortcut') return typeof value === 'string' ? formatBinding(value, platform) || value : 'none'
  if (value === null || value === '') return kind.type === 'bot' ? 'the built-in bot' : 'none'
  if (typeof value === 'object') {
    const { family, source, instanceId, model, effort } = value as Record<string, string | undefined>
    return model ? [modelChoiceOf({ provider: instanceId ?? '', model }).name, effort, nameOf('entry', instanceId ?? '')].filter(Boolean).join(', ') : family ?? source ?? ''
  }
  return (kind.type === 'bot' && nameOf('bot', String(value))) || String(value)
}
