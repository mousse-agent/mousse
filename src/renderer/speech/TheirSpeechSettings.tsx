import { useEffect, useId, useMemo, type ReactNode } from 'react'
import { create } from 'zustand'
import type { ReadAloudSelection } from '../../shared/readAloud'
import type { PhoneSpeechChoice, PhoneSpeechKind, PhoneSpeechOptions, PhoneSpeechSelection } from '../../shared/speechRelay'
import { SettingsGroup, SettingsRow } from '../components/settings/SettingsRow'
import { DelayedLoader } from '../components/ui/DelayedLoader'
import { Select, type SelectOption } from '../components/ui/Select'
import { errorText } from '../lib/errorText'
import { Mic, VolumeHigh } from '../lib/icons'
import { modelKey, placeKey, theirsNow, useComputerModels, useModelStates, type ComputerAnswer } from '../speechModels/modelStates'
import { FILTER_AFTER } from '../speechModels/ModelSelect'
import { voicesThere, type SpeechComputer } from '../speechModels/speechCatalogue'
import { chooseRemoteSpeechModel, configureRemoteSpeech } from './remoteSpeechClient'
import { DEFAULT_SPEECH_PREFERENCES, readAloudVoiceKey, SPEECH_SPEEDS } from './speechPreferences'

/** A change on its way to another computer, or why the last one was not saved, by `placeKey`: it outlives the page. */
const useChanges = create<Record<string, { saving?: true; error?: string }>>(() => ({}))

/**
 * Saves one setting on `node`, one at a time per kind. The page shows it once that computer has saved it, and reads
 * that computer again afterwards, also when it failed: a lost answer does not say whether it was saved.
 */
async function change(kind: PhoneSpeechKind, { node, name }: SpeechComputer, send: () => Promise<Partial<PhoneSpeechOptions>>): Promise<void> {
  const key = placeKey(kind, node)
  if (useChanges.getState()[key]?.saving) return
  useChanges.setState({ [key]: { saving: true } })
  try {
    theirsNow(kind, node, await send())
    useChanges.setState({ [key]: {} })
  } catch (error) {
    // The shared words of a refusal are about using its speech, not about changing it.
    const refused = (error as { code?: unknown } | null)?.code === 'computer_forbidden'
    useChanges.setState({ [key]: { error: refused ? `${name} doesn't let this computer change its speech settings. Allow it there in Settings, Devices.` : errorText(error) } })
  }
}

/** The own settings of `node` for `kind`, read while shown, but not while a change is on its way: that answer could be from before it. */
function useTheirs(kind: PhoneSpeechKind, { node, online }: SpeechComputer) {
  const key = placeKey(kind, node)
  const { saving = false, error } = useChanges((state) => state[key]) ?? {}
  const answer = useModelStates((state) => state.computers[key])
  useComputerModels(kind, useMemo(() => (saving ? [] : [{ node, online }]), [saving, node, online]))
  useEffect(() => () => {
    if (useChanges.getState()[key]?.error) useChanges.setState({ [key]: {} })
  }, [key])
  return { answer, offer: answer?.offer, saving, error }
}

const choiceOf = (model: PhoneSpeechSelection): PhoneSpeechChoice =>
  model.source === 'provider' ? { source: 'provider', providerId: model.providerId ?? '', modelId: model.modelId } : { source: 'local', modelId: model.modelId }

/** The models `offer` has ready, by where they run. The one in use stays listed, also when it can't be used now. */
function modelOptions(name: string, offer: PhoneSpeechOptions): Array<SelectOption & { choice: PhoneSpeechChoice; ready: boolean }> {
  const there = `On ${name}`
  const options = [
    ...offer.local.filter(({ state }) => state.status === 'downloaded').map(({ id, label }) => ({ choice: { source: 'local' as const, modelId: id }, label, group: there })),
    ...[...offer.providers, ...(offer.onlyWhenPicked ?? [])].map(({ providerId, providerLabel, modelId, label }) => ({ choice: { source: 'provider' as const, providerId, modelId }, label, group: providerLabel }))
  ].map((option) => ({ ...option, value: modelKey(option.choice), ready: true }))
  const { selection } = offer
  if (!selection) return options
  const choice = choiceOf(selection)
  const value = modelKey(choice)
  return options.some((option) => option.value === value) ? options : [{ choice, value, label: selection.label, group: there, ready: false }, ...options]
}

/** Why the settings of a computer that is connected are not shown; undefined while it has yet to answer. */
function notReadText(name: string, answer: ComputerAnswer | undefined): string | undefined {
  if (answer?.failed === 'closed') return `Mousse is not open on ${name}. Open it there to see and change its speech settings.`
  if (answer?.failed) return `Could not read the speech settings of ${name}. Trying again.`
  return undefined
}

/**
 * Settings, Speech for another computer: the models, the voice and the speed it uses itself. All of it is read from and
 * saved on that computer; what this computer uses, also when it runs there, is under This device.
 */
export function TheirSpeechSettings({ computer }: { computer: SpeechComputer }) {
  const listening = useTheirs('dictation', computer)
  const speaking = useTheirs('readAloud', computer)
  const { name, online } = computer
  const problem = online ? (notReadText(name, listening.answer) ?? notReadText(name, speaking.answer)) : `${name} is offline. Its speech settings show here once it is connected.`
  if (problem) return <SettingsGroup><SettingsRow title={<span role="status">{problem}</span>} /></SettingsGroup>
  if (!listening.offer || !speaking.offer) return <DelayedLoader label={`Reading the speech settings of ${name}`} />
  const shares = speaking.offer.serveRemoteSpeech !== false
  return (
    <SettingsGroup description={shares ? undefined : `${name} does not share its models with your devices. Turn it on there in Settings, Speech.`}>
      <TheirModel kind="dictation" title="Listening" anchor="speech-dictation" icon={<Mic size={15} strokeWidth={1.8} />} computer={computer} offer={listening.offer} saving={listening.saving} error={listening.error} />
      <TheirModel kind="readAloud" title="Speaking" anchor="speech-read-aloud" icon={<VolumeHigh size={15} strokeWidth={1.8} />} computer={computer} offer={speaking.offer} saving={speaking.saving} error={speaking.error} />
      {/* An answer about the model this computer asks for has that model's voices, not those of its own choice. */}
      {speaking.offer.selection && <TheirVoice computer={computer} offer={speaking.offer} selection={speaking.offer.selection} voicesRead={!speaking.answer?.model && !speaking.offer.runsElsewhere} saving={speaking.saving} />}
    </SettingsGroup>
  )
}

function TheirModel({ kind, title, anchor, icon, computer, offer, saving, error }: {
  kind: PhoneSpeechKind
  title: string
  anchor: string
  icon: ReactNode
  computer: SpeechComputer
  offer: PhoneSpeechOptions
  saving: boolean
  error: string | undefined
}) {
  const id = useId()
  const { node, name } = computer
  const options = modelOptions(name, offer)
  // Its own model is idle while another computer runs speech for it; choosing one here makes it run its own again.
  const value = offer.selection && !offer.runsElsewhere ? modelKey(choiceOf(offer.selection)) : undefined
  const warning = !options.length
    ? `No model is ready on ${name}. Download one onto it from Browse all models, under This device.`
    : options.some((option) => option.value === value && !option.ready)
      ? `This model is not ready on ${name}. Choose another one.`
      : undefined
  const description = error ? <span className="speech-settings-error" role="alert">{error}</span> : warning ? <span className="speech-settings-warn">{warning}</span> : undefined
  return (
    <SettingsRow
      title={title}
      anchor={anchor}
      leading={icon}
      htmlFor={id}
      description={description}
      control={
        <Select
          id={id}
          className="sp-select"
          align="end"
          placeholder={offer.runsElsewhere ? 'Runs on another computer' : 'Choose a model'}
          filterAfter={FILTER_AFTER}
          disabled={saving || !options.length}
          value={value}
          options={options}
          onChange={(next) => {
            const picked = options.find((option) => option.value === next)
            if (!picked || next === value) return
            // Its voices belong to the model before; the read after the change brings the new ones.
            void change(kind, computer, async () => ({ selection: await chooseRemoteSpeechModel(node, kind, picked.choice), runsElsewhere: undefined, voice: undefined, modelVoices: undefined, modelVoiceLabels: undefined }))
          }}
        />
      }
    />
  )
}

function TheirVoice({ computer, offer, selection, voicesRead, saving }: { computer: SpeechComputer; offer: PhoneSpeechOptions; selection: PhoneSpeechSelection; voicesRead: boolean; saving: boolean }) {
  const { node } = computer
  const choice = choiceOf(selection)
  const voices = voicesRead ? voicesThere(choice, offer.modelVoices, offer.modelVoiceLabels, offer.voice) : []
  const saved = offer.voice ?? offer.voices?.[readAloudVoiceKey({ ...choice, label: selection.label } as ReadAloudSelection)]
  const speed = offer.speed ?? DEFAULT_SPEECH_PREFERENCES.speed
  return (
    <SettingsRow
      title={voices.length > 0 ? 'Voice' : 'Speed'}
      anchor="speech-voice"
      leading={<span />}
      control={
        <>
          {voices.length > 0 && (
            <Select ariaLabel="Voice" className="sp-voice" align="end" filterAfter={FILTER_AFTER} disabled={saving} value={saved ?? ''} options={voices.map((voice) => ({ value: voice.id, label: voice.label }))}
              onChange={(voice) => void change('readAloud', computer, async () => (await configureRemoteSpeech(node, { voice: { selection: choice, voice } }), { voice }))} />
          )}
          <span data-settings-anchor="speech-speed">
            <Select ariaLabel="Speed" className="sp-speed" align="end" disabled={saving} value={String(speed)} options={SPEECH_SPEEDS.map((entry) => ({ value: String(entry), label: `${entry}×` }))}
              onChange={(next) => void change('readAloud', computer, async () => (await configureRemoteSpeech(node, { speed: Number(next) }), { speed: Number(next) }))} />
          </span>
        </>
      }
    />
  )
}
