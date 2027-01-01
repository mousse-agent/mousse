import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import type { ReadAloudSelection } from '../../shared/readAloud'
import type { PhoneSpeechChoice, PhoneSpeechKind, PhoneSpeechOptions, PhoneSpeechSelection } from '../../shared/speechRelay'
import { SettingsGroup, SettingsRow } from '../components/settings/SettingsRow'
import { DelayedLoader } from '../components/ui/DelayedLoader'
import { Select } from '../components/ui/Select'
import { errorText } from '../lib/errorText'
import { Mic, VolumeHigh } from '../lib/icons'
import { FILTER_AFTER, ModelSelect } from '../speechModels/ModelSelect'
import { downloadModel, modelKey, placeKey, readComputerNow, theirsNow, useComputerModels, useModelStates, type ComputerAnswer } from '../speechModels/modelStates'
import type { LanguagePack } from '../speechModels/languagePacks'
import { ModelBrowser } from '../speechModels/ModelWindow'
import { buildTheirCatalogue, choiceOf, packReady, voicesThere, type Catalogue, type ModelRow, type SpeechComputer } from '../speechModels/speechCatalogue'
import type { SpeechSelection } from '../speechModels/speechKinds'
import { chooseRemoteSpeechModel, configureRemoteSpeech } from './remoteSpeechClient'
import { useSpeechConnections } from './speechConnections'
import { DEFAULT_SPEECH_PREFERENCES, readAloudVoiceKey, useSpeechPreferences } from './speechPreferences'
import { SpeechProviders } from './SpeechProviders'
import { LanguageRow, PackLanguageRow, reasonOf, speedOptions, usesText } from './speechRows'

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

/** Why the settings of a computer that is connected are not shown; undefined while it has yet to answer. */
function notReadText(name: string, answer: ComputerAnswer | undefined): string | undefined {
  if (answer?.failed === 'closed') return `Mousse is not open on ${name}. Open it there to see and change its speech settings.`
  if (answer?.failed) return `Could not read the speech settings of ${name}. Trying again.`
  return undefined
}

/** Makes `row` the model `computer` uses itself. */
function choose(kind: PhoneSpeechKind, computer: SpeechComputer, model: PhoneSpeechChoice): Promise<void> {
  // Its voices and its language belong to the model before; the read after the change brings the new ones.
  return change(kind, computer, async () => ({
    selection: await chooseRemoteSpeechModel(computer.node, kind, model),
    runsElsewhere: undefined, voice: undefined, modelVoices: undefined, modelVoiceLabels: undefined, language: undefined
  }))
}

/** What `node` uses itself now, asked there: something else may have been chosen on it meanwhile. Empty for nothing; undefined when it does not answer. */
async function chosenNow(kind: PhoneSpeechKind, node: string): Promise<string | undefined> {
  const offer = await readComputerNow(kind, node)
  if (!offer) return undefined
  if (offer.runsElsewhere) return 'elsewhere'
  return offer.selection ? modelKey(choiceOf(offer.selection as SpeechSelection)) : ''
}

/** Downloads a model onto `computer`; the first model it ever has is then used, as on this computer. */
async function download(kind: PhoneSpeechKind, computer: SpeechComputer, row: ModelRow): Promise<void> {
  if (!row.state || row.state.status === 'downloading' || row.state.status === 'downloaded') return
  const state = await downloadModel(kind, computer.node, row.model.modelId, row.bytes ?? 0)
  if (state.status === 'downloaded' && (await chosenNow(kind, computer.node)) === '') await choose(kind, computer, row.model)
}

/** Makes `computer` use another language of a model that comes per language, downloaded there first when it is not. */
async function switchTheirs(kind: PhoneSpeechKind, computer: SpeechComputer, row: ModelRow, pack: LanguagePack): Promise<void> {
  if (await packReady(kind, row, pack, () => chosenNow(kind, computer.node))) await choose(kind, computer, { source: 'local', modelId: pack.id })
}

/**
 * Settings, Speech for another computer: the models, the language, the voice and the speed it uses itself, and its
 * speech providers. All of it is read from and saved on that computer; what this computer uses, also when it runs there,
 * is under This device.
 */
export function TheirSpeechSettings({ computer }: { computer: SpeechComputer }) {
  const listening = useTheirs('dictation', computer)
  const speaking = useTheirs('readAloud', computer)
  const { name, online } = computer
  const problem = online ? (notReadText(name, listening.answer) ?? notReadText(name, speaking.answer)) : `${name} is offline. Its speech settings show here once it is connected.`
  if (problem) return <SettingsGroup><SettingsRow title={<span role="status">{problem}</span>} /></SettingsGroup>
  if (!listening.offer || !speaking.offer) return <DelayedLoader label={`Reading the speech settings of ${name}`} />
  return <TheirPage computer={computer} listening={{ ...listening, offer: listening.offer }} speaking={{ ...speaking, offer: speaking.offer }} />
}

type Theirs = ReturnType<typeof useTheirs> & { offer: PhoneSpeechOptions }

function TheirPage({ computer, listening, speaking }: { computer: SpeechComputer; listening: Theirs; speaking: Theirs }) {
  const { node, name } = computer
  const read = useSpeechConnections(node)
  const [browsing, setBrowsing] = useState<PhoneSpeechKind | null>(null)
  const asked = useModelStates((state) => state.asked)
  const [dictation, readAloud] = useMemo(
    () => ([['dictation', listening.offer], ['readAloud', speaking.offer]] as const).map(([kind, offer]) => buildTheirCatalogue({ kind, computer: { node, name }, offer, asked, connections: read.connections, system: navigator.language })),
    [node, name, listening.offer, speaking.offer, asked, read.connections]
  ) as [Catalogue, Catalogue]
  const inUse = useInUse(computer, listening.offer, speaking.offer)
  const { selection } = speaking.offer
  const shares = speaking.offer.serveRemoteSpeech !== false
  return (
    <>
      <SettingsGroup description={shares ? undefined : `${name} does not share its models with your devices. Turn it on there in Settings, Speech.`}>
        <TheirModel kind="dictation" title="Listening" anchor="speech-dictation" icon={<Mic size={15} strokeWidth={1.8} />} computer={computer} theirs={listening} catalogue={dictation} onBrowse={() => setBrowsing('dictation')} />
        <PackLanguageRow current={dictation.current} anchor="speech-dictation-language" disabled={listening.saving} onSwitch={(row, pack) => void switchTheirs('dictation', computer, row, pack)} />
        {listening.offer.language !== undefined && dictation.current && (
          <LanguageRow language={listening.offer.language} disabled={listening.saving}
            onChange={(language) => void change('dictation', computer, async () => (await configureRemoteSpeech(node, { language }), { language }))} />
        )}
        <TheirModel kind="readAloud" title="Speaking" anchor="speech-read-aloud" icon={<VolumeHigh size={15} strokeWidth={1.8} />} computer={computer} theirs={speaking} catalogue={readAloud} onBrowse={() => setBrowsing('readAloud')} />
        <PackLanguageRow current={readAloud.current} anchor="speech-language" disabled={speaking.saving} onSwitch={(row, pack) => void switchTheirs('readAloud', computer, row, pack)} />
        {/* An answer about the model this computer asks for has that model's voices, not those of its own choice. */}
        {selection && <TheirVoice computer={computer} offer={speaking.offer} selection={selection} voicesRead={!speaking.answer?.model && !speaking.offer.runsElsewhere} saving={speaking.saving} />}
      </SettingsGroup>
      <SpeechProviders computer={computer} read={read} inUse={inUse} readUse={async () => (await Promise.all([readComputerNow('dictation', node), readComputerNow('readAloud', node)])).every(Boolean)} />
      {browsing && (
        <ModelBrowser
          key={browsing}
          kind={browsing}
          computer={computer}
          catalogue={browsing === 'dictation' ? dictation : readAloud}
          read={read}
          onPick={(row) => {
            if (!row.ready) return void download(browsing, computer, row)
            setBrowsing(null)
            if (row.key !== (browsing === 'dictation' ? dictation : readAloud).current?.key) void choose(browsing, computer, row.model)
          }}
          onClose={() => setBrowsing(null)}
        />
      )}
    </>
  )
}

/** What uses a provider of `computer` now: that computer itself, and this one when it runs speech there with it. */
function useInUse({ node }: SpeechComputer, listening: PhoneSpeechOptions, speaking: PhoneSpeechOptions): (id: string) => string | undefined {
  const { dictationNode, readAloudNode, remoteModels } = useSpeechPreferences((state) => state.preferences)
  return (id) => {
    const uses = ({ selection, runsElsewhere }: PhoneSpeechOptions): boolean => !runsElsewhere && selection?.providerId === id
    const asks = (kind: PhoneSpeechKind, offer: PhoneSpeechOptions): boolean => {
      if ((kind === 'dictation' ? dictationNode : readAloudNode) !== node) return false
      const model = remoteModels[node]?.[kind]?.model ?? offer.selection
      return model?.source === 'provider' && model.providerId === id
    }
    const theirs = usesText(uses(listening), uses(speaking))
    const here = asks('dictation', listening) || asks('readAloud', speaking)
    return here ? (theirs ? `${theirs}, and so does this device` : 'This device uses it now') : theirs
  }
}

function TheirModel({ kind, title, anchor, icon, computer, theirs: { offer, saving, error }, catalogue, onBrowse }: {
  kind: PhoneSpeechKind
  title: string
  anchor: string
  icon: ReactNode
  computer: SpeechComputer
  theirs: Theirs
  catalogue: Catalogue
  onBrowse(): void
}) {
  const id = useId()
  return (
    <SettingsRow
      title={title}
      anchor={anchor}
      leading={icon}
      htmlFor={id}
      description={error ? <span className="speech-settings-error" role="alert">{error}</span> : reasonOf(catalogue.current)}
      control={<ModelSelect id={id} catalogue={catalogue} disabled={saving} placeholder={offer.runsElsewhere ? 'Runs on another computer' : undefined} onPick={(row) => void choose(kind, computer, row.model)} onBrowse={onBrowse} />}
    />
  )
}

function TheirVoice({ computer, offer, selection, voicesRead, saving }: { computer: SpeechComputer; offer: PhoneSpeechOptions; selection: PhoneSpeechSelection; voicesRead: boolean; saving: boolean }) {
  const { node } = computer
  const choice = choiceOf(selection as SpeechSelection)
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
            <Select ariaLabel="Speed" className="sp-speed" align="end" disabled={saving} value={String(speed)} options={speedOptions}
              onChange={(next) => void change('readAloud', computer, async () => (await configureRemoteSpeech(node, { speed: Number(next) }), { speed: Number(next) }))} />
          </span>
        </>
      }
    />
  )
}
