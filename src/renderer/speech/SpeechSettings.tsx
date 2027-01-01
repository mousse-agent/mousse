import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { isElevenVoiceId, type VoiceModel } from '../../shared/voiceModels'
import { DEFAULT_PILL_SETTINGS, type PillSettings } from '../../shared/pill'
import type { PhoneSpeechKind } from '../../shared/speechRelay'
import type { MousseSettings, MousseSettingsUpdate } from '../../shared/settings'
import { ComputerPicker } from '../components/settings/ComputerPicker'
import { SettingsAdvanced, SettingsGroup, SettingsRow, Switch } from '../components/settings/SettingsRow'
import { Select, type SelectOption } from '../components/ui/Select'
import { useDictationStore } from '../dictation/dictationStore'
import { useComputers } from '../lib/computers'
import { Loader2, Mic, Play, Stop, VolumeHigh } from '../lib/icons'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { useOnlineVoiceModels } from '../speechModels/useOnlineVoiceModels'
import { FILTER_AFTER, ModelSelect } from '../speechModels/ModelSelect'
import { chooseModel, speechComputers, switchLanguage, useSpeechCatalogue, useVoiceChoice } from '../speechModels/speechCatalogue'
import { SPEECH_KINDS } from '../speechModels/speechKinds'
import { useAppStore } from '../stores/appStore'
import { LanguageRow, PackLanguageRow, reasonOf, speedOptions, usesText } from './speechRows'
import { useSpeechConnections } from './speechConnections'
import { supportsDictationLanguage, useSpeechPreferences } from './speechPreferences'
import { speechNode } from './speechRoute'
import { SpeechProviders } from './SpeechProviders'
import { TheirSpeechSettings } from './TheirSpeechSettings'
import { VocabularySetting } from './VocabularySetting'
import '../styles/speech.css'

const PREVIEW_KEY = 'speech-settings-preview'
const PREVIEW_TEXT = 'This is how messages sound when they are read aloud. You can change the voice and the speed at any time.'

/** The quiet that ends a spoken turn; a value saved elsewhere joins the list. */
const PAUSES_MS = [500, 800, 1000, 1200, 1500]
const pauseOptions = (current: number): SelectOption[] => [...new Set([...PAUSES_MS, current])].sort((a, b) => a - b).map((ms) => ({ value: String(ms), label: `${ms / 1000} s` }))

interface SpeechSettingsProps {
  settings: MousseSettings
  onUpdate: (patch: MousseSettingsUpdate) => Promise<unknown>
}

/** Settings, Speech: of this computer, or of another one of the person's, picked at the top. */
export function SpeechSettings({ settings, onUpdate }: SpeechSettingsProps) {
  const profileId = useAppStore((state) => state.profileId)
  useEffect(() => {
    useDictationStore.getState().syncProfile(profileId)
    useReadAloudStore.getState().syncProfile(profileId)
    useSpeechPreferences.getState().syncProfile(profileId)
  }, [profileId])
  return <Computers key={profileId}><OwnSpeechSettings settings={settings} onUpdate={onUpdate} /></Computers>
}

/** The computer picker, over `children` for this one. A computer that is no longer listed stays picked: its page never turns into this computer's by itself. */
function Computers({ children }: { children: ReactNode }) {
  const { devices } = useComputers()
  const listed = useMemo(() => speechComputers(devices), [devices])
  const [picked, setPicked] = useState<{ node: string; name: string } | null>(null)
  const computer = picked && listed.find(({ node }) => node === picked.node)
  const gone = picked && !computer ? picked : null
  const computers = [...listed.map(({ node, name, online }) => ({ node, name, ...(online ? {} : { note: 'offline' }) })), ...(gone ? [{ ...gone, note: 'not connected' }] : [])]
  return (
    <>
      <ComputerPicker value={picked?.node ?? ''} computers={computers} onChange={(node) => setPicked(listed.find((entry) => entry.node === node) ?? null)} />
      {gone ? (
        <SettingsGroup><SettingsRow title={<span role="status">{`${gone.name} is no longer connected. Choose another computer.`}</span>} /></SettingsGroup>
      ) : (
        <div key={computer?.node ?? ''} className="sp-page">{computer ? <TheirSpeechSettings computer={computer} /> : children}</div>
      )}
    </>
  )
}

/** One line per setting. Which model listens and which speaks, the providers of both, then how talking works. */
function OwnSpeechSettings({ settings, onUpdate }: SpeechSettingsProps) {
  const models = useOnlineVoiceModels()
  return (
    <>
      <SettingsGroup>
        <Listening models={models} />
        <Speaking models={models} />
      </SettingsGroup>
      <OwnProviders />
      <Talking settings={settings} onUpdate={onUpdate} />
    </>
  )
}

function OwnProviders() {
  const read = useSpeechConnections()
  const dictation = useDictationStore((state) => state.selection)
  const readAloud = useReadAloudStore((state) => state.selection)
  const preferences = useSpeechPreferences((state) => state.preferences)
  const uses = (kind: PhoneSpeechKind, id: string): boolean => {
    const selection = kind === 'dictation' ? dictation : readAloud
    return selection?.source === 'provider' && selection.providerId === id && !speechNode(kind, preferences, selection)
  }
  return <SpeechProviders read={read} inUse={(id) => usesText(uses('dictation', id), uses('readAloud', id))} />
}

function Listening({ models }: { models: VoiceModel[] | null }) {
  const [open, setOpen] = useState(false)
  const modelId = useId()
  const catalogue = useSpeechCatalogue('dictation', models, open)
  const selection = useDictationStore((state) => state.selection)
  const { dictationNode, dictationLanguage } = useSpeechPreferences((state) => state.preferences)
  const setLanguage = useSpeechPreferences((state) => state.setDictationLanguage)
  return (
    <>
      <SettingsRow title="Listening" anchor="speech-dictation" leading={<Mic size={15} strokeWidth={1.8} />} htmlFor={modelId} description={reasonOf(catalogue.current)} control={<ModelSelect onOpenChange={setOpen} id={modelId} catalogue={catalogue} onPick={(row) => chooseModel('dictation', row)} onBrowse={SPEECH_KINDS.dictation.openWindow} />} />
      <PackLanguageRow current={catalogue.current} anchor="speech-dictation-language" onSwitch={(row, pack) => void switchLanguage('dictation', row, pack)} />
      {!dictationNode && supportsDictationLanguage(selection) && <LanguageRow language={dictationLanguage} onChange={setLanguage} />}
    </>
  )
}

function Speaking({ models }: { models: VoiceModel[] | null }) {
  const [open, setOpen] = useState(false)
  const modelId = useId()
  const catalogue = useSpeechCatalogue('readAloud', models, open)
  const { current } = catalogue
  const { voices, voice, setVoice } = useVoiceChoice()
  const speed = useSpeechPreferences((state) => state.preferences.speed)
  const setSpeed = useSpeechPreferences((state) => state.setSpeed)
  const status = useReadAloudStore((state) => (state.activeKey === PREVIEW_KEY ? state.status : 'idle'))
  const error = useReadAloudStore((state) => (state.error?.key === PREVIEW_KEY ? state.error.message : null))
  const play = (): void => useReadAloudStore.getState().toggle(PREVIEW_KEY, PREVIEW_TEXT, { inThread: false })
  // A sample that plays starts again with what was just chosen.
  const replay = (): void => {
    if (status === 'idle') return
    useReadAloudStore.getState().stop()
    play()
  }
  // A voice can take a few seconds to load before the first sound, so the button shows that it works.
  const loading = status === 'loading'
  const label = status === 'idle' ? 'Play sample' : 'Stop sample'
  return (
    <>
      <SettingsRow title="Speaking" anchor="speech-read-aloud" leading={<VolumeHigh size={15} strokeWidth={1.8} />} htmlFor={modelId} description={reasonOf(current)} control={<ModelSelect onOpenChange={setOpen} id={modelId} catalogue={catalogue} onPick={(row) => { chooseModel('readAloud', row); replay() }} onBrowse={SPEECH_KINDS.readAloud.openWindow} />} />
      <PackLanguageRow current={current} anchor="speech-language" onSwitch={(row, pack) => void switchLanguage('readAloud', row, pack)} />
      {current && (
        <SettingsRow
          title={voices.length > 0 ? 'Voice' : 'Speed'}
          anchor="speech-voice"
          leading={<span />}
          description={error ? <span className="speech-settings-error" role="alert">{error}</span> : undefined}
          control={
            <>
              <button type="button" className="settings-icon-btn primary" title={loading ? 'Preparing audio, click to stop' : label} aria-label={label} aria-busy={loading || undefined} onClick={play}>
                {loading ? <Loader2 size={14} strokeWidth={2} className="icon-spin" aria-hidden="true" /> : status === 'idle' ? <Play size={14} strokeWidth={2} aria-hidden="true" /> : <Stop size={14} strokeWidth={2} aria-hidden="true" />}
              </button>
              {voices.length > 0 && (
                <Select ariaLabel="Voice" className="sp-voice" align="end" filterAfter={FILTER_AFTER} value={voice ?? ''} onChange={(next) => { setVoice(next); replay() }} options={voices.map((option) => ({ value: option.id, label: option.label }))} />
              )}
              <span data-settings-anchor="speech-speed">
                <Select ariaLabel="Speed" className="sp-speed" align="end" value={String(speed)} options={speedOptions} onChange={(next) => setSpeed(Number(next))} />
              </span>
            </>
          }
        />
      )}
      {current?.row?.model.source === 'provider' && current.row.model.providerId === 'speech-elevenlabs' && (
        <ElevenVoiceId key={current.key} choose={(id) => { setVoice(id); replay() }} />
      )}
    </>
  )
}

function ElevenVoiceId({ choose }: { choose(id: string): void }) {
  const [draft, setDraft] = useState('')
  const id = useId()
  return (
    <SettingsRow
      title="Voice ID"
      htmlFor={id}
      leading={<span />}
      description="If your voice is missing, allow Voices Read on your ElevenLabs key or enter the voice ID here."
      control={
        <form className="sp-voice-id" onSubmit={(event) => {
          event.preventDefault()
          if (!isElevenVoiceId(draft.trim())) return
          choose(draft.trim())
          setDraft('')
        }}>
          <input id={id} className="settings-input" autoComplete="off" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <button className="settings-btn" type="submit" disabled={!isElevenVoiceId(draft.trim())}>Use voice</button>
        </form>
      }
    />
  )
}

function Talking({ settings, onUpdate }: SpeechSettingsProps) {
  const slowId = useId()
  const cleanUpId = useId()
  const isolateId = useId()
  const shareId = useId()
  const preferences = useSpeechPreferences((state) => state.preferences)
  const { setDictationCleanUp, setDictationIsolateVoice, setServeRemoteSpeech, setVocabulary } = useSpeechPreferences.getState()
  const voice = { ...DEFAULT_PILL_SETTINGS.voice, ...settings.pill?.voice }
  const [saveError, setSaveError] = useState(false)
  const save = (patch: NonNullable<PillSettings['voice']>): void => {
    setSaveError(false)
    onUpdate({ pill: { voice: patch } }).catch(() => setSaveError(true))
  }
  return (
    <>
      <SettingsGroup title="When you talk" description={saveError ? <span className="speech-settings-error" role="alert">Could not save the setting. Try again.</span> : undefined}>
        <SettingsRow
          title={<span title="In voice chat: how long you stay quiet before what you said is sent">Pause before sending</span>}
          anchor="speech-pause"
          control={<Select ariaLabel="Pause before sending" className="sp-pause" align="end" value={String(voice.endOfTurnMs)} options={pauseOptions(voice.endOfTurnMs)} onChange={(value) => save({ endOfTurnMs: Number(value) })} />}
        />
        <SettingsRow
          title={<span title="When you type with your voice in English: with an English-only model, or with English chosen as the language">Leave out “um” and “uh”</span>}
          anchor="speech-dictation-clean-up"
          htmlFor={cleanUpId}
          control={<Switch id={cleanUpId} checked={preferences.dictationCleanUp} onChange={setDictationCleanUp} />}
        />
        <SettingsRow
          title={<span title="When you type with your voice: listens to whoever starts speaking and turns other voices down. Voice chat always does this">Ignore other voices</span>}
          anchor="speech-isolate-voice"
          htmlFor={isolateId}
          control={<Switch id={isolateId} checked={preferences.dictationIsolateVoice} onChange={setDictationIsolateVoice} />}
        />
        <VocabularySetting vocabulary={preferences.vocabulary} onChange={setVocabulary} />
      </SettingsGroup>
      <SettingsAdvanced>
        <SettingsGroup>
          <SettingsRow
            title={<span title="In voice chat: a quiet sound from when you stop talking until the reply starts">Play a sound while you wait</span>}
            anchor="speech-slow-reply"
            htmlFor={slowId}
            control={<Switch id={slowId} checked={voice.processingCues} onChange={(processingCues) => save({ processingCues })} />}
          />
          <SettingsRow
            title={<span title="Your other computers and your phone can listen and speak with the models of this computer">Share this computer’s models with your devices</span>}
            anchor="speech-serve-remote"
            htmlFor={shareId}
            control={<Switch id={shareId} checked={preferences.serveRemoteSpeech} onChange={setServeRemoteSpeech} />}
          />
        </SettingsGroup>
      </SettingsAdvanced>
    </>
  )
}
