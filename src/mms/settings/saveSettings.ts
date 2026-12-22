import { STOP_MEETING_RECORDING_MESSAGE } from '../../shared/pill'
import type { MousseSettings, MousseSettingsUpdate } from '../../shared/settings'
import type { MmsProfileServices } from '../MmsProfileServices'
import { DomainRpcError } from '../protocol/domainRegistry'
import type { SettingsToolHost } from '../run/mcp/appTools/settings'

type Saves = Pick<MmsProfileServices, 'settings' | 'meetings' | 'harness'>

/** Saves a settings update as Settings does (`settings.set`), whoever asks for it: a window, the CLI or a bot. */
export function saveSettings(mms: Saves, partial: MousseSettingsUpdate): MousseSettings {
  if (partial.pill?.enabled === false && mms.meetings.isActive()) throw new DomainRpcError('meeting_recording', STOP_MEETING_RECORDING_MESSAGE)
  // A default model chosen here carries its name, for the CLI and devices that have no listing of it.
  const chosen = partial.provider
  if (chosen?.model && !chosen.name && mms.harness) {
    const instanceId = chosen.instanceId ?? mms.settings.get().provider.instanceId
    if (instanceId) partial = { ...partial, provider: { ...chosen, name: mms.harness.modelName(instanceId, chosen.model) } }
  }
  return mms.settings.set(partial)
}

/** What the settings tools call an account or API (`SettingModelOption.entry`): the name Settings shows. */
export function entryLabel(mms: Pick<MmsProfileServices, 'harness'>, instanceId: string): string | undefined {
  return mms.harness?.listedLlmProviders({ kind: 'device' }).find((entry) => entry.instanceId === instanceId)?.label
}

/** The profile's settings as a bot's `settings_read` and `settings_set` reach them. `saved` tells every window. */
export function settingsToolHost(mms: Saves & Pick<MmsProfileServices, 'botModels' | 'personalBots'>, saved: (settings: MousseSettings) => void): SettingsToolHost {
  return {
    get: () => mms.settings.get(),
    set: (patch) => {
      const settings = saveSettings(mms, patch)
      saved(settings)
      return settings
    },
    // What Settings offers for each: any model here, one that can name a thread, or one a bot can run on.
    models: async (of) => {
      const listed = mms.harness?.listedLlmProviders({ kind: 'device' }) ?? []
      if (of === 'bots') return (await mms.botModels.pickable()).map((option) => ({ ...option, llmProvider: listed.find((entry) => entry.instanceId === option.instanceId)?.id ?? '' }))
      return listed.flatMap(({ id, instanceId, label, models }) => (instanceId ? models.filter((model) => of === 'default' || model.title?.state !== 'unavailable')
        .map((model) => ({ instanceId, entry: label, llmProvider: id, model: model.id, label: model.label, efforts: model.efforts ?? [] })) : []))
    },
    bots: () => mms.personalBots?.list().map(({ id, name }) => ({ id, name })) ?? []
  }
}
