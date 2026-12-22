import {
  BOT_SETTING_GROUPS,
  BOT_SETTINGS,
  settingChanges,
  settingValue,
  type BotSetting,
  type SettingChange,
  type SettingKind,
  type SettingModelValue
} from '../../../../shared/bots/personal/mousseSettings'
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

/** `value` at `id` of a settings update, over what the update holds already. */
function put(patch: Record<string, unknown>, id: readonly string[], value: unknown): void {
  const [key, ...rest] = id
  if (!rest.length) patch[key!] = value
  else put((patch[key!] ??= {}) as Record<string, unknown>, rest, value)
}

/** The settings update `changes` make. */
async function updateFor(changes: readonly SettingChange[], tools: SettingsToolHost): Promise<MousseSettingsUpdate> {
  const patch: Record<string, unknown> = {}
  for (const { setting, value } of changes) {
    const { kind } = setting
    if (kind.type === 'shortcut') {
      put(patch, [...(getCommand(kind.command).scope === 'global' ? ['pill'] : []), 'shortcuts', kind.command], value)
    } else if (kind.type === 'model') {
      const section = setting.id.split('.')[0]!
      const automatic = kind.words.includes(value as string)
      const chosen = automatic ? undefined : modelFor(value as SettingModelValue, await tools.models(kind.of), setting.name)
      put(patch, [section, 'instanceId'], chosen?.option.instanceId ?? '')
      put(patch, [section, 'llmProvider'], chosen?.option.llmProvider ?? '')
      put(patch, [section, 'model'], chosen?.option.model ?? '')
      if (chosen?.effort) put(patch, [section, 'effort'], chosen.effort)
      if (kind.of === 'title') put(patch, [section, 'mode'], value === 'first line only' ? 'off' : 'auto')
    } else if (kind.type === 'bot' && value !== null) {
      const bots = tools.bots()
      const named = bots.filter((bot) => bot.id === value || bot.name.toLowerCase() === (value as string).toLowerCase())
      if (named.length !== 1) throw new Error(`${named.length ? 'More than one bot' : 'No bot'} here is called ${JSON.stringify(value)}: ${JSON.stringify(bots)}`)
      put(patch, setting.id.split('.'), named[0]!.id)
    } else {
      const theme = setting.id === 'appearance.accentColor' ? activeUserTheme(tools.get().appearance) : undefined
      // A theme with an accent of its own shows that one, so that one is changed, as Settings does.
      if (theme?.accent) put(patch, ['appearance', 'userThemes'], tools.get().appearance.userThemes.map((each) => (each.id === theme.id ? { ...each, accent: value as string } : each)))
      else put(patch, setting.id.split('.'), value)
    }
  }
  return patch as MousseSettingsUpdate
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
    case 'choice': case 'list': return { choices: kind.choices }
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
  const report = (ctx: ToolCallContext, result: unknown): void => {
    const deps = bots?.()
    const at = deps?.host.activationOf(ctx.caller.threadId)
    if (at) deps?.activity?.onAppResult({ botId: at.botId, activationId: at.activationId, dispatchId: '' }, BOT_SETTINGS_SET_TOOL, result)
  }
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
        const shown = BOT_SETTINGS.filter((setting) => (group === undefined ? setting.kind?.type !== 'shortcut' : setting.id.startsWith(`${group as string}.`)))
        const row = (setting: BotSetting) => ({ setting: setting.id, name: setting.name, value: settingValue(setting, settings, platform), ...(setting.kind ? takes(setting.kind) : {}) })
        const told = shown.filter((setting) => !setting.kind).map(row)
        return json({ settings: shown.filter((setting) => setting.kind).map(row), ...(told.length ? { yourOwnerChanges: told } : {}) })
      }
    },
    {
      name: BOT_SETTINGS_SET_TOOL,
      description: 'Change Mousse\'s settings, when your owner asks: changes is each setting\'s id from settings_read and its new value. A model can be given by its name. It applies at once in every window, and the answer has each value before and now, so you can put it back.',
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
          const patch = await updateFor(changes, tools)
          const before = tools.get()
          const now = tools.set(patch)
          const changed = changes.map(({ setting }) => ({ setting: setting.id, name: setting.name, before: settingValue(setting, before, platform), now: settingValue(setting, now, platform) }))
          const notes = sharedKeys(changes, now.shortcuts, platform)
          const result = { changed, ...(notes.length ? { notes } : {}) }
          report(ctx, result)
          return json(result)
        } catch (error) {
          return { text: `${(error instanceof Error ? error.message : String(error)).replace(/\.$/, '')}. Nothing was changed.`, isError: true }
        }
      }
    }
  ]
}
