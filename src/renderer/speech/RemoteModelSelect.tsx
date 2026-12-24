import { useEffect, useState } from 'react'
import type { PhoneSpeechChoice, PhoneSpeechKind, PhoneSpeechOptions } from '../../shared/speechRelay'
import type { DictationSelection } from '../../shared/dictation'
import { listsItsVoiceModels, speaks, type Voice } from '../../shared/voiceModels'
import { Select, type SelectOption } from '../components/ui/Select'
import { FILTER_AFTER } from '../speechModels/SpeechModelSetting'
import { voiceAbility } from '../speechModels/voiceAbility'
import { fetchRemoteSpeechOptions, RemoteSpeechError } from './remoteSpeechClient'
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

/** Why the computer's models are not listed. */
type NotListed = 'offline' | 'loading' | 'closed' | 'failed'

/** Waits before each new try to list the models of a computer that is online but did not. */
const RETRY_DELAYS_MS = [3_000, 6_000, 12_000, 30_000]

export interface ModelsThere {
  /** What the computer answered last; null until it does, or when it is not reachable. */
  offer: PhoneSpeechOptions | null
  /** Set while there is no `offer`. */
  notListed?: NotListed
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
  const [failure, setFailure] = useState<{ node: string; reason: 'closed' | 'failed' } | null>(null)
  const model = asked ? keyOf(asked.model) : ''
  useEffect(() => {
    if (!node || !online) return
    const controller = new AbortController()
    let retry: number | undefined
    const load = (attempt: number): void => {
      fetchRemoteSpeechOptions(node, kind, controller.signal, asked?.model).then(
        (offer) => {
          if (controller.signal.aborted) return
          setAnswer({ node, model, offer })
          setFailure(null)
        },
        (error: unknown) => {
          if (controller.signal.aborted) return
          setAnswer(null)
          setFailure({ node, reason: error instanceof RemoteSpeechError && error.code === 'no_host' ? 'closed' : 'failed' })
          retry = window.setTimeout(() => load(attempt + 1), RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)])
        }
      )
    }
    load(0)
    return () => {
      controller.abort()
      window.clearTimeout(retry)
    }
    // `model` stands for `asked.model`, which a change of voice makes anew.
  }, [node, online, kind, model])

  const offer = node && online && answer?.node === node ? answer.offer : null
  const current = asked && offer?.takesModel && answer?.model === model ? offer : null
  // Until the list is there, the voice picked before is the only one to name.
  const saved = !offer && asked?.voice ? [{ id: asked.voice, label: asked.voice }] : []
  const voices = asked && kind === 'readAloud' ? (current ? voicesThere(asked.model, current.modelVoices) : saved) : []
  const failed = failure?.node === node ? failure?.reason : undefined
  return {
    offer,
    ...(offer ? {} : { notListed: online ? (failed ?? 'loading') : 'offline' }),
    asked,
    setAsked: (next) => { if (node) setRemoteModel(node, kind, next) },
    voices,
    voice: voices.some((voice) => voice.id === asked?.voice) ? asked?.voice : current?.voice
  }
}

const OWN_CHOICE = 'own'

/** What a speech row says about the model `name` runs for this computer; `own` when it is that computer's own choice. */
export function modelThereText(name: string, { offer, notListed, asked }: ModelsThere, own: string): string {
  if (notListed === 'closed') return `Mousse is not open on ${name}, so its models can't be used. Open it there.`
  if (notListed === 'failed') return `Could not read the models on ${name}. Trying again.`
  if (notListed === 'loading' && asked) return `Checking the models on ${name}.`
  if (offer && !offer.takesModel) return `${own} To ${asked ? `use ${asked.label}` : 'pick a model here'}, update Mousse on ${name}.`
  return asked ? `Runs on ${name}. Its own choice stays as it is.` : own
}

/**
 * Which model this computer asks another one for. Nothing changes on that computer. A model picked before stays in
 * sight by name, and can be taken back, also while that computer does not list its models.
 */
export function RemoteModelSelect({ name, label, there, onChange }: { name: string; label: string; there: ModelsThere; onChange?: () => void }) {
  const { offer, asked } = there
  if (!offer?.takesModel && !asked) return null
  const models = new Map<string, { model: RemoteSpeechModel; group: string }>()
  const listed = offer?.takesModel ? offer : { providers: [], onlyWhenPicked: [], local: [] }
  for (const { providerId, providerLabel, modelId, label: title } of [...listed.providers, ...(listed.onlyWhenPicked ?? [])]) {
    const model = { source: 'provider' as const, providerId, modelId }
    models.set(keyOf(model), { model: { model, label: title }, group: providerLabel })
  }
  for (const { id, label: title, state } of listed.local) {
    const model = { source: 'local' as const, modelId: id }
    if (state.status === 'downloaded') models.set(keyOf(model), { model: { model, label: title }, group: `On ${name}` })
  }
  const value = asked ? keyOf(asked.model) : OWN_CHOICE
  const options: SelectOption[] = [
    { value: OWN_CHOICE, label: offer?.selection ? `${name}'s choice (${offer.selection.label})` : `${name}'s choice` },
    ...(asked && !models.has(value) ? [{ value, label: offer?.takesModel ? `${asked.label} (not ready on ${name})` : asked.label }] : []),
    ...[...models].map(([key, { model, group }]) => ({ value: key, label: model.label, group }))
  ]
  return (
    <Select
      ariaLabel={label}
      value={value}
      filterAfter={FILTER_AFTER}
      onChange={(key) => {
        if (key === value) return
        there.setAsked(models.get(key)?.model ?? null)
        onChange?.()
      }}
      options={options}
    />
  )
}
