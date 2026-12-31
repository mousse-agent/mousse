import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { isElevenVoiceId, type VoiceModel } from '../../shared/voiceModels'
import { COHERE_LANGUAGES } from '../../shared/dictation'
import { DEFAULT_PILL_SETTINGS, type PillSettings } from '../../shared/pill'
import type { MousseSettings, MousseSettingsUpdate } from '../../shared/settings'
import { ComputerPicker } from '../components/settings/ComputerPicker'
import { SettingsAdvanced, SettingsGroup, SettingsRow, Switch } from '../components/settings/SettingsRow'
import { Select, type SelectOption } from '../components/ui/Select'
import { useDictationStore } from '../dictation/dictationStore'
import { useComputers } from '../lib/computers'
import { Loader2, Mic, Play, Stop, VolumeHigh } from '../lib/icons'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { useOnlineVoiceModels } from '../speechModels/useOnlineVoiceModels'
import { sizeText } from '../speechModels/modelColumns'
import { FILTER_AFTER, ModelSelect } from '../speechModels/ModelSelect'
import { speechComputers, switchLanguage, useSpeechCatalogue, useVoiceChoice, type CurrentModel } from '../speechModels/speechCatalogue'
import { useAppStore } from '../stores/appStore'
import { dictationLanguageChoice, SPEECH_SPEEDS, supportsDictationLanguage, useSpeechPreferences } from './speechPreferences'
import { TheirSpeechSettings } from './TheirSpeechSettings'
import { VocabularySetting } from './VocabularySetting'
import '../styles/speech.css'

const PREVIEW_KEY = 'speech-settings-preview'
const PREVIEW_TEXT = 'This is how messages sound when they are read aloud. You can change the voice and the speed at any time.'

const SPEED_OPTIONS = SPEECH_SPEEDS.map((speed) => ({ value: String(speed), label: `${speed}×` }))

/** Detection first, then each language by name. */
const DICTATION_LANGUAGE_OPTIONS = [
  { value: 'auto', label: 'Auto-detect' },
  ...[...COHERE_LANGUAGES].sort((a, b) => a.label.localeCompare(b.label)).map((entry) => ({ value: entry.code, label: entry.label }))
]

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
      ) : computer ? <TheirSpeechSettings key={computer.node} computer={computer} /> : children}
    </>
  )
}

/** One line per setting. Which model listens and which speaks, then how talking works. */
function OwnSpeechSettings({ settings, onUpdate }: SpeechSettingsProps) {
  const models = useOnlineVoiceModels()
  return (
    <>
      <SettingsGroup>
        <Listening models={models} />
        <Speaking models={models} />
      </SettingsGroup>
      <Talking settings={settings} onUpdate={onUpdate} />
    </>
  )
}

/** Why the chosen model cannot be used now: the only text a row here has. */
const reasonOf = (current: CurrentModel | null) => (current?.reason ? <span className="speech-settings-warn">{current.reason}</span> : undefined)

function Listening({ models }: { models: VoiceModel[] | null }) {
  const [open, setOpen] = useState(false)
  const modelId = useId()
  const languageId = useId()
  const catalogue = useSpeechCatalogue('dictation', models, open)
  const selection = useDictationStore((state) => state.selection)
  const { dictationNode, dictationLanguage } = useSpeechPreferences((state) => state.preferences)
  const setLanguage = useSpeechPreferences((state) => state.setDictationLanguage)
  const languages = dictationLanguageChoice(selection, dictationLanguage)
  const languageOptions = languages.codes
    ? DICTATION_LANGUAGE_OPTIONS.filter((option) => languages.codes!.includes(option.value))
    : DICTATION_LANGUAGE_OPTIONS
  return (
    <>
      <SettingsRow title="Listening" anchor="speech-dictation" leading={<Mic size={15} strokeWidth={1.8} />} htmlFor={modelId} description={reasonOf(catalogue.current)} control={<ModelSelect onOpenChange={setOpen} kind="dictation" id={modelId} catalogue={catalogue} />} />
      {!dictationNode && supportsDictationLanguage(selection) && (
        <SettingsRow title="Language" anchor="speech-dictation-language" leading={<span />} htmlFor={languageId} control={<Select id={languageId} className="sp-voice" align="end" filterAfter={FILTER_AFTER} value={languages.value} onChange={setLanguage} options={languageOptions} />} />
      )}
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
      <SettingsRow title="Speaking" anchor="speech-read-aloud" leading={<VolumeHigh size={15} strokeWidth={1.8} />} htmlFor={modelId} description={reasonOf(current)} control={<ModelSelect onOpenChange={setOpen} kind="readAloud" id={modelId} catalogue={catalogue} onPicked={replay} />} />
      <PackLanguage current={current} />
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
                <Select ariaLabel="Speed" className="sp-speed" align="end" value={String(speed)} options={SPEED_OPTIONS} onChange={(next) => setSpeed(Number(next))} />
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

/** The language of a speaking model that comes as one download per language; one that is not there yet is downloaded first. */
function PackLanguage({ current }: { current: CurrentModel | null }) {
  const id = useId()
  const [wanted, setWanted] = useState<string | null>(null)
  const row = current?.row
  const packs = row?.packs
  if (!row || !packs || row.model.source !== 'local') return null
  const { modelId } = row.model
  const next = packs.find((pack) => pack.id === wanted)
  const { state } = next ?? {}
  const text =
    state?.status === 'downloading'
      ? `Downloading ${next!.language}, ${Math.floor((state.receivedBytes / Math.max(1, state.totalBytes)) * 100)}%`
      : state?.status === 'error'
        ? <span className="speech-settings-error" role="alert">{`${next!.language}: ${state.message}`}</span>
        : undefined
  return (
    <SettingsRow
      title="Language"
      anchor="speech-language"
      leading={<span />}
      htmlFor={id}
      description={text}
      control={
        <Select
          id={id}
          className="sp-voice"
          align="end"
          value={modelId}
          options={packs.map((pack) => ({ value: pack.id, label: pack.language, ...(pack.state.status === 'downloaded' ? {} : { description: `Downloads ${sizeText(row.bytes ?? 0)}` }) }))}
          onChange={(packId) => {
            const pack = packs.find((entry) => entry.id === packId)
            if (!pack) return
            setWanted(packId)
            void switchLanguage('readAloud', row, pack)
          }}
        />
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
