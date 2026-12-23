import {
  BOT_SETTING_GROUPS,
  BOT_SETTINGS,
  botSetting,
  settingChanges,
  settingValue,
  type BotSetting,
  type SettingChange,
  type SettingChanged,
  type SettingKind,
  type SettingModelValue
} from '../../../../shared/bots/personal/mousseSettings'
import type { BotSettingsUndo } from '../../../../shared/bots/personal/cards'
import { BOT_SETTINGS_READ_TOOL, BOT_SETTINGS_SET_TOOL } from '../../../../shared/bots/personal/manifest'
import { modelsNamedBy, ownerNamesModel, plainLabel } from '../../../../shared/bots/personal/modelSlots'
import { findConflicts, getCommand, type ShortcutOverrides } from '../../../../shared/commands'
import { shortModelName } from '../../../../shared/modelNames'
import type { MousseSettings, MousseSettingsUpdate } from '../../../../shared/settings'
import { activeUserTheme } from '../../../../shared/themes/userThemes'
import type { BotAppToolDeps } from './bots'
import type { AppToolHost } from './host'
import { json, type AppToolTurn, type MousseTool, type ToolCallContext, type ToolOutcome } from './types'

/** A model one of the model settings can be set to. */
export interface SettingModelOption {
  instanceId: string
  /** The account or API it runs on, by the name Settings shows. */
  entry: string
  /** The entry's provider, stored with the choice. */
  llmProvider: string
  model: string
  label: string
  efforts: readonly string[]
  names?: readonly string[]
}

/** What the settings tools reach: the profile's settings, saved as Settings saves them. */
export interface SettingsToolHost {
  get(): MousseSettings
  /** Saves `patch` and tells every window; throws when Settings would refuse it. */
  set(patch: MousseSettingsUpdate): MousseSettings
  /** The models `of` can be set to now. */
  models(of: 'default' | 'title' | 'bots'): Promise<SettingModelOption[]>
  /** The owner's bots, for the pill. */
  bots(): Array<{ id: string; name: string }>
}

/** The model a new value names, among what this setting offers now. */
function modelFor(value: SettingModelValue, options: readonly SettingModelOption[], name: string): { option: SettingModelOption; effort?: string } {
  if (typeof value !== 'string') {
    const option = options.find((candidate) => candidate.instanceId === value.instanceId && candidate.model === value.model)
    if (!option) throw new Error(`${name} can't use ${plainLabel(value.model)} now.`)
    if (value.effort && !option.efforts.includes(value.effort)) throw new Error(option.efforts.length ? `${plainLabel(option.label)} takes effort ${option.efforts.join(', ')}.` : `${plainLabel(option.label)} has no effort to choose.`)
    return { option, ...(value.effort ? { effort: value.effort } : {}) }
  }
  const found = modelsNamedBy(value, options, shortModelName, true).flatMap((model) => model.options)
  const onEntry = found.filter((option) => ownerNamesModel(value, [option.entry]))
  const named = onEntry.length ? onEntry : found
  if (named.length === 1) return { option: named[0]! }
  const shown = (named.length ? named : options).slice(0, 40).map((option) => ({ instanceId: option.instanceId, entry: plainLabel(option.entry, 40), model: option.model, name: plainLabel(shortModelName(option.label)) }))
  throw new Error(`${named.length ? 'More than one model' : 'No model'} here is called ${JSON.stringify(value)}. Give one of these as {instanceId, model}: ${JSON.stringify(shown)}`)
}

const ACCENT = 'appearance.accentColor'
const section = (setting: BotSetting) => setting.id.split('.')[0] as 'provider' | 'title' | 'botModel'

/**
 * What a setting holds, whole, as `updateOf` puts it there: for a model its entry, level and name too; for the accent, the
 * owner's theme that has one of its own; for the others, their value.
 */
function kept(setting: BotSetting, settings: MousseSettings, platform: string): unknown {
  if (setting.kind?.type === 'model') {
    const { instanceId, llmProvider, model, effort, name, mode } = settings[section(setting)] as Partial<Record<string, string>>
    return { instanceId: instanceId ?? '', llmProvider: llmProvider ?? '', model: model ?? '', ...(effort ? { effort } : {}), ...(name ? { name } : {}), ...(setting.kind.of === 'title' ? { mode: mode || 'auto' } : {}) }
  }
  return setting.id === ACCENT ? accent(settingValue(setting, settings, platform), settings) : settingValue(setting, settings, platform)
}

/** An accent, and the owner's theme it is kept in when it is that theme's own. */
interface Accent { color: unknown; theme?: string }

/** A theme with an accent of its own shows that one, so that one is changed, as Settings does. */
function accent(color: unknown, settings: MousseSettings): Accent {
  const theme = activeUserTheme(settings.appearance)
  return { color, ...(theme?.accent ? { theme: theme.id } : {}) }
}

/** The accent kept now where `at` is, whatever theme is on. */
function accentOf({ theme }: Accent, { appearance }: MousseSettings): Accent {
  return theme ? { color: appearance.userThemes.find((each) => each.id === theme)?.accent, theme } : { color: appearance.accentColor }
}

/** `value` at `id` of a settings update, over what the update holds already. */
function put(patch: Record<string, unknown>, id: readonly string[], value: unknown): void {
  const [key, ...rest] = id
  if (!rest.length) patch[key!] = value
  else put((patch[key!] ??= {}) as Record<string, unknown>, rest, value)
}

/** The settings update that puts each value (`kept`, by setting id) where it is kept. */
function updateOf(values: Record<string, unknown>, settings: MousseSettings): MousseSettingsUpdate {
  const patch: Record<string, unknown> = {}
  for (const [id, value] of Object.entries(values)) {
    const setting = botSetting(id)
    if (!setting?.kind) continue
    const { kind } = setting
    if (kind.type === 'shortcut') put(patch, [...(getCommand(kind.command).scope === 'global' ? ['pill'] : []), 'shortcuts', kind.command], value)
    else if (kind.type === 'model') put(patch, [section(setting)], value)
    else if (id === ACCENT) {
      const { color, theme } = value as Accent & { color: string }
      if (theme) put(patch, ['appearance', 'userThemes'], settings.appearance.userThemes.map((each) => (each.id === theme ? { ...each, accent: color } : each)))
      else put(patch, id.split('.'), color)
    } else put(patch, id.split('.'), value)
  }
  return patch as MousseSettingsUpdate
}

/**
 * The owner's Undo (`bots.settings.undo`): each setting a bot changed holds again what it held before, unless it was
 * changed since. Returns the names of those.
 */
export function putSettingsBack(undo: BotSettingsUndo, tools: Pick<SettingsToolHost, 'get' | 'set'>, platform: string = process.platform): string[] {
  const settings = tools.get()
  const left: string[] = []
  const back: Record<string, unknown> = {}
  for (const [id, { from, to }] of Object.entries(undo)) {
    const setting = botSetting(id)
    if (!setting?.kind) continue
    if (JSON.stringify(id === ACCENT ? accentOf(to as Accent, settings) : kept(setting, settings, platform)) === JSON.stringify(to)) back[id] = from
    else left.push(setting.name)
  }
  if (Object.keys(back).length) tools.set(updateOf(back, settings))
  return left
}

/** What `value` names, looked up: a model with its entry, or a bot. */
async function lookedUp({ setting, value }: SettingChange, tools: SettingsToolHost): Promise<unknown> {
  const { kind } = setting
  if (kind.type === 'model') {
    const mode = kind.of === 'title' ? { mode: value === 'first line only' ? 'off' : 'auto' } : {}
    if (kind.words.includes(value as string)) return { instanceId: '', llmProvider: '', model: '', ...mode }
    const { option: { instanceId, llmProvider, model }, effort } = modelFor(value as SettingModelValue, await tools.models(kind.of), setting.name)
    return { instanceId, llmProvider, model, ...(effort ? { effort } : {}), ...mode }
  }
  if (kind.type !== 'bot' || value === null) return value
  const bots = tools.bots()
  const named = bots.filter((bot) => bot.id === value || bot.name.toLowerCase() === (value as string).toLowerCase())
  if (named.length !== 1) throw new Error(`${named.length ? 'More than one bot' : 'No bot'} here is called ${JSON.stringify(value)}: ${JSON.stringify(bots)}`)
  return named[0]!.id
}

/** What else uses the keys a shortcut was just given. */
function sharedKeys(changes: readonly SettingChange[], overrides: ShortcutOverrides, platform: string): string[] {
  const given = new Set(changes.flatMap(({ setting: { kind } }) => (kind.type === 'shortcut' ? [kind.command] : [])))
  return findConflicts(overrides, platform).flatMap((conflict) =>
    conflict.kind === 'command' ? (conflict.commands.some((id) => given.has(id)) ? [`${conflict.commands.map((id) => getCommand(id).title).join(' and ')} now share ${conflict.binding}; ${getCommand(conflict.winner).title} runs.`] : [])
      : given.has(conflict.command) ? [`${conflict.binding}: ${conflict.reason}.`] : [])
}

/** The values a setting takes, for the bot to choose from. */
function takes(kind: SettingKind): Record<string, unknown> {
  switch (kind.type) {
    case 'choice': return { choices: kind.choices }
    case 'number': return { min: kind.min, max: kind.max }
    case 'model': return kind.words.length ? { choices: [...kind.words, 'a model'] } : {}
    default: return {}
  }
}

const NOT_YOURS = 'Mousse\'s settings are read and changed by a bot itself, not by a subagent or a consult.'

/**
 * `settings_read` and `settings_set`: a bot reads Mousse's settings and changes one when its owner asks. What it may
 * change is `BOT_SETTINGS`. A turn that has read something from outside waits for the owner's tap first
 * (`BotEngine.settingsAsk`).
 */
export function settingsTools(host: AppToolHost, bots?: () => BotAppToolDeps | undefined, platform: string = process.platform): MousseTool[] {
  const reach = (): SettingsToolHost => {
    const tools = host.settings?.()
    if (!tools) throw new Error('Settings are not available in this profile.')
    return tools
  }
  const available = (turn: AppToolTurn) => (turn.bot?.role === 'activation' ? true : NOT_YOURS)
  const listed: MousseTool['listed'] = (listing) => listing.botRole === 'activation' && Boolean(host.settings?.())
  return [
    {
      name: BOT_SETTINGS_READ_TOOL,
      description: 'Read Mousse\'s settings: each one\'s id, name, value and what it takes. Under yourOwnerChanges are the ones only your owner changes, in Settings. Shortcuts come only with group "shortcuts". The theme has its own tools (theme_read, theme_set).',
      inputSchema: {
        type: 'object',
        properties: { group: { type: 'string', enum: [...BOT_SETTING_GROUPS], description: 'Only this group.' } }
      },
      access: 'reads',
      class: 'read',
      listed,
      available,
      describe: () => 'Read Mousse\'s settings',
      handler: (args): ToolOutcome => {
        const { group } = args
        if (group !== undefined && !BOT_SETTING_GROUPS.includes(group as string)) return { text: `group is one of ${BOT_SETTING_GROUPS.join(', ')}.`, isError: true }
        const settings = reach().get()
        const shown = BOT_SETTINGS.filter((setting) => setting.id.startsWith('shortcuts.') === (group === 'shortcuts') && (group === undefined || setting.id.startsWith(`${group as string}.`)))
        const row = (setting: BotSetting) => ({ setting: setting.id, name: setting.name, value: settingValue(setting, settings, platform), ...(setting.kind ? takes(setting.kind) : {}) })
        const told = shown.filter((setting) => !setting.kind).map(row)
        return json({ settings: shown.filter((setting) => setting.kind).map(row), ...(told.length ? { yourOwnerChanges: told } : {}) })
      }
    },
    {
      name: BOT_SETTINGS_SET_TOOL,
      description: 'Change Mousse\'s settings, when your owner asks: changes is each setting\'s id from settings_read and its new value. A model can be given by its name. It applies at once in every window. Mousse shows your owner each change in the chat, with Undo. The answer has each value before and now.',
      inputSchema: {
        type: 'object',
        properties: { changes: { type: 'object', additionalProperties: true, description: 'For example {"appearance.animationSpeed": "fast", "notifications.events.completed.sound": false}.' } },
        required: ['changes']
      },
      access: 'actsAsCaller',
      class: 'mutation',
      listed,
      available,
      describe: () => 'Change Mousse\'s settings',
      handler: async (args, ctx): Promise<ToolOutcome> => {
        const changes = settingChanges(args.changes, platform)
        if ('problem' in changes) return { text: `${changes.problem} Nothing was changed.`, isError: true }
        const tools = reach()
        try {
          const values: Record<string, unknown> = {}
          for (const change of changes) values[change.setting.id] = await lookedUp(change, tools)
          const turn = bots?.()?.host
          const activationId = turn?.activationOf(ctx.caller.threadId)?.activationId
          // Everything is looked up: from here on nothing else can change a setting before this is saved. What the turn read,
          // or another call made of the same Allow, while this one looked: the owner is asked again.
          const held = activationId ? turn!.settingsHeld?.(activationId, args.changes) : undefined
          if (held) return { text: held, isError: true }
          const before = tools.get()
          if (ACCENT in values) values[ACCENT] = accent(values[ACCENT], before)
          const now = tools.set(updateOf(values, before))
          const all = changes.map(({ setting }): SettingChanged => ({ setting, from: settingValue(setting, before, platform), to: settingValue(setting, now, platform) }))
          const changed = all.filter(({ from, to }) => JSON.stringify(from) !== JSON.stringify(to))
          if (activationId && changed.length) turn!.settingsChanged?.(activationId, changed, Object.fromEntries(changed.map(({ setting }) => [setting.id, { from: kept(setting, before, platform), to: kept(setting, now, platform) }])))
          const notes = sharedKeys(changes, now.shortcuts, platform)
          return json({ changed: all.map(({ setting, from, to }) => ({ setting: setting.id, name: setting.name, before: from, now: to })), ...(notes.length ? { notes } : {}) })
        } catch (error) {
          return { text: `${(error instanceof Error ? error.message : String(error)).replace(/\.$/, '')}. Nothing was changed.`, isError: true }
        }
      }
    }
  ]
}
