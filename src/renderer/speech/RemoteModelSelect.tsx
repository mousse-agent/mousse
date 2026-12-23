import { useEffect, useState } from 'react'
import type { PhoneSpeechChoice, PhoneSpeechKind, PhoneSpeechOptions } from '../../shared/speechRelay'
import type { DictationSelection } from '../../shared/dictation'
import { listsItsVoiceModels, speaks, type Voice } from '../../shared/voiceModels'
import { Select, type SelectOption } from '../components/ui/Select'
import { FILTER_AFTER } from '../speechModels/SpeechModelSetting'
import { voiceAbility } from '../speechModels/voiceAbility'
import { fetchRemoteSpeechOptions } from './remoteSpeechClient'
import { useSpeechPreferences, type RemoteSpeechModel } from './speechPreferences'

const keyOf = (model: PhoneSpeechChoice): string => (model.source === 'local' ? `local:${model.modelId}` : `provider:${model.providerId}:${model.modelId}`)

/** The voices of a model of another computer: as that computer names them (`modelVoices`), else as they are known here. */
export function voicesThere(model: PhoneSpeechChoice, named: readonly string[] | undefined): readonly Voice[] {
  // OpenRouter's list and a server's own are read by the computer that uses them, so only it can say.
  if (!named && model.source === 'provider' && listsItsVoiceModels(model.providerId)) return []
  const known = voiceAbility({ ...model, label: '' } as DictationSelection).speak?.voices ?? []
  if (!named) return known
  return speaks(named).speak!.voices.map((voice) => known.find((entry) => entry.id === voice.id) ?? voice)
}

export interface ModelsThere {
  /** What the computer answered last; null until it does, or when it is not reachable. */
  offer: PhoneSpeechOptions | null
  /** The model this computer asks for there; undefined for that computer's own choice. */
  asked: RemoteSpeechModel | undefined
  setAsked(model: RemoteSpeechModel | null): void
  /** The asked model's voices and the one it reads with (read aloud only). */
  voices: readonly Voice[]
  voice: string | undefined
}

/** The models `node` has ready for `kind`, and the one this computer asks for there. */
export function useModelsThere(node: string | null, online: boolean, kind: PhoneSpeechKind): ModelsThere {
  const asked = useSpeechPreferences((state) => (node ? state.preferences.remoteModels[node]?.[kind] : undefined))
  const setRemoteModel = useSpeechPreferences((state) => state.setRemoteModel)
  const [answer, setAnswer] = useState<{ node: string; model: string; offer: PhoneSpeechOptions } | null>(null)
  const model = asked ? keyOf(asked.model) : ''
  useEffect(() => {
    if (!node || !online) return
    const controller = new AbortController()
    fetchRemoteSpeechOptions(node, kind, controller.signal, asked?.model).then(
      (offer) => { if (!controller.signal.aborted) setAnswer({ node, model, offer }) },
      () => undefined
    )
    return () => controller.abort()
    // `model` stands for `asked.model`, which a change of voice makes anew.
  }, [node, online, kind, model])

  const offer = node && online && answer?.node === node ? answer.offer : null
  const current = asked && offer?.takesModel && answer?.model === model ? offer : null
  const voices = asked && current && kind === 'readAloud' ? voicesThere(asked.model, current.modelVoices) : []
  return {
    offer,
    asked,
    setAsked: (next) => { if (node) setRemoteModel(node, kind, next) },
    voices,
    voice: voices.some((voice) => voice.id === asked?.voice) ? asked?.voice : current?.voice
  }
}

const OWN_CHOICE = 'own'

/** Which model this computer asks another one for. Nothing changes on that computer. */
export function RemoteModelSelect({ name, label, there, onChange }: { name: string; label: string; there: ModelsThere; onChange?: () => void }) {
  const { offer, asked } = there
  if (!offer?.takesModel) return null
  const models = new Map<string, { model: RemoteSpeechModel; group: string }>()
  for (const { providerId, providerLabel, modelId, label: title } of offer.providers) {
    const model = { source: 'provider' as const, providerId, modelId }
    models.set(keyOf(model), { model: { model, label: title }, group: providerLabel })
  }
  for (const { id, label: title, state } of offer.local) {
    const model = { source: 'local' as const, modelId: id }
    if (state.status === 'downloaded') models.set(keyOf(model), { model: { model, label: title }, group: `On ${name}` })
  }
  const value = asked ? keyOf(asked.model) : OWN_CHOICE
  const options: SelectOption[] = [
    { value: OWN_CHOICE, label: offer.selection ? `${name}'s choice (${offer.selection.label})` : `${name}'s choice` },
    // The model asked for stays visible when that computer no longer has it.
    ...(asked && !models.has(value) ? [{ value, label: `${asked.label} (not ready on ${name})` }] : []),
    ...[...models].map(([key, { model, group }]) => ({ value: key, label: model.label, group }))
  ]
  return (
    <Select
      ariaLabel={label}
      value={value}
      filterAfter={FILTER_AFTER}
      onChange={(key) => {
        there.setAsked(models.get(key)?.model ?? null)
        onChange?.()
      }}
      options={options}
    />
  )
}
