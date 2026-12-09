import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import { COHERE_LANGUAGES, LOCAL_STT_MODELS, RECOMMENDED_STT_MODEL_ID, sttModelsFromProviders } from '../../shared/dictation'
import {
  LOCAL_TTS_MODELS,
  RECOMMENDED_TTS_MODEL_ID,
  findLocalTtsModel,
  providerTtsVoices,
  ttsModelsFromProviders,
  type ReadAloudSelection
} from '../../shared/readAloud'
import { Segmented, SettingsGroup, SettingsRow, Switch } from '../components/settings/SettingsRow'
import { Select } from '../components/ui/Select'
import {
  dictationLocalApi,
  localSelection as dictationLocalSelection,
  providerSelection as dictationProviderSelection
} from '../dictation/DictationModelPicker'
import { useDictationStore } from '../dictation/dictationStore'
import { useComputers } from '../lib/computers'
import { Loader2, Mic, Play, Server, Stop, VolumeHigh } from '../lib/icons'
import { isComputer, type Device } from '../lib/netDevices'
import {
  localSelection as readAloudLocalSelection,
  providerSelection as readAloudProviderSelection,
  readAloudLocalApi
} from '../readAloud/ReadAloudModelPicker'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { useProviderSpeechModels } from '../speechModels/SpeechModelPicker'
import { SpeechModelSetting } from '../speechModels/SpeechModelSetting'
import { dictationComparison, readAloudComparison } from '../speechModels/modelComparison'
import { useAppStore } from '../stores/appStore'
import { RemoteSpeechSettings, type SpeechComputer } from './RemoteSpeechSettings'
import { SPEECH_SPEEDS, supportsDictationLanguage, useSpeechPreferences, voiceFor } from './speechPreferences'
import { VocabularySetting, rescoresVocabulary, usesVocabulary } from './VocabularySetting'
import '../styles/speech.css'

const READ_ALOUD_COMPARISON = readAloudComparison(RECOMMENDED_TTS_MODEL_ID)
const DICTATION_COMPARISON = dictationComparison(RECOMMENDED_STT_MODEL_ID)

const PREVIEW_KEY = 'speech-settings-preview'
/** The service computer's sample: its own key, so it plays and stops apart from this computer's. */
const REMOTE_PREVIEW_KEY = 'speech-settings-preview-remote'
const PREVIEW_TEXT =
  'This is how messages sound when they are read aloud. You can change the voice and the speed at any time.'

interface VoiceOption {
  id: string
  label: string
}

function voiceOptions(selection: ReadAloudSelection): VoiceOption[] {
  if (selection.source === 'local') {
    // Kokoro labels read "Heart, American female".
    return (findLocalTtsModel(selection.modelId)?.voices ?? []).map((voice) => ({ id: voice.id, label: voice.label }))
  }
  return providerTtsVoices(selection.providerId, selection.modelId).map((voice) => {
    const name = voice.replace(/-PlayAI$/, '')
    return { id: voice, label: name.charAt(0).toUpperCase() + name.slice(1) }
  })
}

const SPEED_OPTIONS = SPEECH_SPEEDS.map((speed) => ({ value: speed, label: `${speed}×` }))

/**
 * Other computers of the user whose speech settings can be managed or used as a TTS/STT service:
 * non-revoked, unblocked computers (speech has its own access class independent of thread sharing).
 */
export function speechComputers(devices: readonly Device[]): SpeechComputer[] {
  return devices
    .filter((device) => !device.self && !device.revoked && isComputer(device) && !device.policy?.blocked)
    .map((device) => ({
      node: device.node,
      name: device.name,
      online: device.state === 'open',
      ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {})
    }))
}

function serviceSelectOptions(
  computers: readonly SpeechComputer[],
  savedNode: string | null
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [
    { value: '', label: 'This computer' },
    ...computers.map((computer) => ({
      value: computer.node,
      label: computer.online ? computer.name : `${computer.name} (offline)`
    }))
  ]
  if (savedNode && !computers.some((computer) => computer.node === savedNode)) {
    options.push({ value: savedNode, label: 'Unavailable computer (offline)' })
  }
  return options
}

/**
 * Settings, Speech: per-computer sub-tabs (when other computers are connected) to manage read
 * aloud, dictation, local model downloads and remote TTS/STT service routing across machines.
 */
export function SpeechSettings() {
  const baseId = useId()
  const { devices } = useComputers()
  const computers = speechComputers(devices)
  const selfDevice = devices.find((device) => device.self)
  const [chosenNode, setChosenNode] = useState('')

  // Fall back to this computer if the selected computer leaves the device list.
  const activeComputer = chosenNode ? computers.find((entry) => entry.node === chosenNode) : undefined
  const activeTab = activeComputer?.node ?? ''

  if (computers.length === 0) {
    return <LocalSpeechSettings computers={computers} onOpenComputer={setChosenNode} />
  }

  const tabs: Array<{ id: string; label: string; online?: boolean; title?: string }> = [
    { id: '', label: 'This computer', title: selfDevice?.name || undefined },
    ...computers.map((computer) => ({
      id: computer.node,
      label: computer.name,
      online: computer.online,
      title: `${computer.name} (${computer.online ? 'online' : 'offline'})`
    }))
  ]

  const tabId = (id: string): string => `${baseId}-tab-${id || 'self'}`
  const panelId = `${baseId}-panel`

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const index = tabs.findIndex((tab) => tab.id === activeTab)
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    const nextTab = tabs[nextIndex]
    setChosenNode(nextTab.id)
    event.currentTarget.querySelector<HTMLElement>(`[id="${tabId(nextTab.id)}"]`)?.focus()
  }

  return (
    <>
      <div
        className="speech-computer-tabs"
        role="tablist"
        aria-label="Computers"
        onKeyDown={onTabKeyDown}
      >
        {tabs.map((tab) => {
          const selected = tab.id === activeTab
          return (
            <button
              key={tab.id || 'self'}
              id={tabId(tab.id)}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              title={tab.title}
              className={`speech-computer-tab${selected ? ' active' : ''}`}
              onClick={() => setChosenNode(tab.id)}
            >
              {tab.online !== undefined && (
                <span
                  className={`speech-computer-dot${tab.online ? ' online' : ' offline'}`}
                  aria-hidden="true"
                />
              )}
              <span className="speech-computer-tab-label">{tab.label}</span>
            </button>
          )
        })}
      </div>
      <div id={panelId} className="speech-computer-panel" role="tabpanel" aria-labelledby={tabId(activeTab)}>
        {activeComputer ? (
          <RemoteSpeechSettings key={activeComputer.node} computer={activeComputer} />
        ) : (
          <LocalSpeechSettings computers={computers} onOpenComputer={setChosenNode} />
        )}
      </div>
    </>
  )
}

function LocalSpeechSettings({
  computers,
  onOpenComputer
}: {
  computers: readonly SpeechComputer[]
  onOpenComputer: (node: string) => void
}) {
  const serveSwitchId = useId()
  const profileId = useAppStore((state) => state.profileId)
  const serveRemoteSpeech = useSpeechPreferences((state) => state.preferences.serveRemoteSpeech)
  const setServeRemoteSpeech = useSpeechPreferences((state) => state.setServeRemoteSpeech)
  const syncPreferences = useSpeechPreferences((state) => state.syncProfile)

  useEffect(() => {
    syncPreferences(profileId)
  }, [profileId, syncPreferences])

  return (
    <>
      <ReadAloudSpeechSettings computers={computers} onOpenComputer={onOpenComputer} />
      <DictationSpeechSettings computers={computers} onOpenComputer={onOpenComputer} />
      <SettingsGroup anchor="speech-service" title="Speech service" icon={Server}>
        <SettingsRow
          title="Serve speech to other devices"
          anchor="speech-serve-remote"
          description="Let your other computers and phones use this computer's read aloud and dictation models."
          htmlFor={serveSwitchId}
          control={<Switch id={serveSwitchId} checked={serveRemoteSpeech} onChange={setServeRemoteSpeech} />}
        />
      </SettingsGroup>
    </>
  )
}

function ReadAloudSpeechSettings({
  computers,
  onOpenComputer
}: {
  computers: readonly SpeechComputer[]
  onOpenComputer: (node: string) => void
}) {
  const serviceSelectId = useId()
  const voiceSelectId = useId()
  const speedLabelId = useId()
  const profileId = useAppStore((state) => state.profileId)
  const selection = useReadAloudStore((state) => state.selection)
  const setSelection = useReadAloudStore((state) => state.setSelection)
  const syncReadAloud = useReadAloudStore((state) => state.syncProfile)
  const previewStatus = useReadAloudStore((state) => (state.activeKey === PREVIEW_KEY ? state.status : 'idle'))
  const previewing = previewStatus !== 'idle'
  // A voice can take a few seconds to load before the first sound, so show that it is working.
  const previewLoading = previewStatus === 'loading'
  const previewError = useReadAloudStore((state) => (state.error?.key === PREVIEW_KEY ? state.error.message : null))
  const remoteStatus = useReadAloudStore((state) => (state.activeKey === REMOTE_PREVIEW_KEY ? state.status : 'idle'))
  const remotePlaying = remoteStatus !== 'idle'
  const remoteLoading = remoteStatus === 'loading'
  const remoteError = useReadAloudStore((state) => (state.error?.key === REMOTE_PREVIEW_KEY ? state.error.message : null))
  const toggle = useReadAloudStore((state) => state.toggle)
  const stop = useReadAloudStore((state) => state.stop)
  const preferences = useSpeechPreferences((state) => state.preferences)
  const syncPreferences = useSpeechPreferences((state) => state.syncProfile)
  const setSpeed = useSpeechPreferences((state) => state.setSpeed)
  const setVoice = useSpeechPreferences((state) => state.setVoice)
  const setReadAloudNode = useSpeechPreferences((state) => state.setReadAloudNode)
  const providerModels = useProviderSpeechModels(ttsModelsFromProviders)

  useEffect(() => {
    syncReadAloud(profileId)
    syncPreferences(profileId)
  }, [profileId, syncReadAloud, syncPreferences])

  const remoteNode = preferences.readAloudNode
  const remoteComputer = remoteNode ? computers.find((entry) => entry.node === remoteNode) : undefined
  const showServiceSelector = computers.length > 0 || remoteNode !== null

  const voices = selection ? voiceOptions(selection) : []
  const voice = selection ? voiceFor(preferences, selection) : undefined
  const playRemoteSample = (): void => toggle(REMOTE_PREVIEW_KEY, PREVIEW_TEXT, { inThread: false, node: remoteNode ?? null })
  const playSample = (): void => toggle(PREVIEW_KEY, PREVIEW_TEXT, { inThread: false, node: null })

  const chooseVoice = (voiceId: string): void => {
    if (!selection) return
    setVoice(selection, voiceId)
    // A sample that is playing switches to the new voice.
    if (previewing) {
      stop()
      playSample()
    }
  }

  return (
    <SettingsGroup anchor="speech-read-aloud" title="Read aloud" icon={VolumeHigh}>
      {showServiceSelector && (
        <SettingsRow
          title="Run on"
          anchor="speech-read-aloud-service"
          description={
            remoteNode
              ? `Reads messages using ${remoteComputer?.name ?? 'another computer'}'s read aloud model.`
              : 'Choose which computer turns text into speech.'
          }
          htmlFor={serviceSelectId}
          control={
            <Select
              id={serviceSelectId}
              value={remoteNode ?? ''}
              onChange={(value) => {
                if (previewing || remotePlaying) stop()
                setReadAloudNode(value || null)
              }}
              options={serviceSelectOptions(computers, remoteNode)}
            />
          }
        />
      )}
      {remoteNode && (
        <SettingsRow
          title="Model and voice"
          description={
            remoteError ? (
              <span className="speech-settings-error" role="alert">
                {remoteError}
              </span>
            ) : remoteComputer && !remoteComputer.online ? (
              `${remoteComputer.name} is offline. Reconnect it or switch back to this computer.`
            ) : !remoteComputer ? (
              'This computer is no longer available. Switch back to this computer or pick another.'
            ) : (
              `Uses ${remoteComputer.name}'s read aloud model, voice and speed.`
            )
          }
          control={
            <>
              {remoteComputer && (
                <button
                  type="button"
                  className="settings-btn"
                  onClick={() => onOpenComputer(remoteComputer.node)}
                >
                  Configure
                </button>
              )}
              <button
                type="button"
                className="settings-icon-btn primary"
                disabled={(!remoteComputer || !remoteComputer.online) && !remotePlaying}
                title={remoteLoading ? 'Preparing audio, click to stop' : remotePlaying ? 'Stop sample' : 'Play sample'}
                aria-label={remotePlaying ? 'Stop sample' : 'Play sample'}
                aria-busy={remoteLoading || undefined}
                onClick={playRemoteSample}
              >
                {remoteLoading ? (
                  <Loader2 size={14} strokeWidth={2} className="icon-spin" aria-hidden="true" />
                ) : remotePlaying ? (
                  <Stop size={14} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <Play size={14} strokeWidth={2} aria-hidden="true" />
                )}
              </button>
            </>
          }
        />
      )}
        <SpeechModelSetting
          title={remoteNode ? 'Model on this computer' : 'Model'}
          description={
            remoteNode
              ? 'Used when your other computers read aloud with this computer. Phones follow Run on.'
              : 'Reads messages when you press read aloud under one.'
          }
          dialogTitle="Read aloud models"
          addLabel="Add a read aloud model"
          value={selection}
          onSelect={setSelection}
          providerModels={providerModels}
          providerSelection={readAloudProviderSelection}
          localModels={LOCAL_TTS_MODELS}
          localSelection={readAloudLocalSelection}
          localApi={readAloudLocalApi}
          comparison={READ_ALOUD_COMPARISON}
        />
        {/* Voice and sample wait for a model that offers voices; speed waits for any model. */}
        {voices.length > 0 && (
          <SettingsRow
            title="Voice"
            anchor="speech-voice"
            description={
              previewError ? (
                <span className="speech-settings-error" role="alert">
                  {previewError}
                </span>
              ) : (
                'Each model keeps its own voice.'
              )
            }
            htmlFor={voiceSelectId}
            control={
              <>
                <Select
                  id={voiceSelectId}
                  value={voice ?? ''}
                  onChange={chooseVoice}
                  options={voices.map((option) => ({ value: option.id, label: option.label }))}
                />
                <button
                  type="button"
                  className="settings-icon-btn primary"
                  title={previewLoading ? 'Preparing audio, click to stop' : previewing ? 'Stop sample' : 'Play sample'}
                  aria-label={previewing ? 'Stop sample' : 'Play sample'}
                  aria-busy={previewLoading || undefined}
                  onClick={playSample}
                >
                  {previewLoading ? (
                    <Loader2 size={14} strokeWidth={2} className="icon-spin" aria-hidden="true" />
                  ) : previewing ? (
                    <Stop size={14} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <Play size={14} strokeWidth={2} aria-hidden="true" />
                  )}
                </button>
              </>
            }
          />
        )}
        {selection && (
          <SettingsRow
            title="Speed"
            anchor="speech-speed"
            titleId={speedLabelId}
            description="A change applies from the next sentence."
            control={<Segmented value={preferences.speed} options={SPEED_OPTIONS} onChange={setSpeed} ariaLabelledBy={speedLabelId} />}
          />
        )}
    </SettingsGroup>
  )
}

/** Dictation's language choices: detection first, then each language by name. */
const DICTATION_LANGUAGE_OPTIONS = [
  { value: 'auto', label: 'Auto-detect' },
  ...[...COHERE_LANGUAGES].sort((a, b) => a.label.localeCompare(b.label)).map((entry) => ({ value: entry.code, label: entry.label }))
]

function DictationSpeechSettings({
  computers,
  onOpenComputer
}: {
  computers: readonly SpeechComputer[]
  onOpenComputer: (node: string) => void
}) {
  const serviceSelectId = useId()
  const noiseSwitchId = useId()
  const voiceSwitchId = useId()
  const languageSelectId = useId()
  const cleanUpSwitchId = useId()
  const profileId = useAppStore((state) => state.profileId)
  const selection = useDictationStore((state) => state.selection)
  const setSelection = useDictationStore((state) => state.setSelection)
  const syncDictation = useDictationStore((state) => state.syncProfile)
  // Dictation's own filters: voice chat keeps `reduceNoise` and `isolateVoice` on.
  const reduceNoise = useSpeechPreferences((state) => state.preferences.dictationReduceNoise)
  const syncPreferences = useSpeechPreferences((state) => state.syncProfile)
  const setReduceNoise = useSpeechPreferences((state) => state.setDictationReduceNoise)
  const isolateVoice = useSpeechPreferences((state) => state.preferences.dictationIsolateVoice)
  const setIsolateVoice = useSpeechPreferences((state) => state.setDictationIsolateVoice)
  const vocabulary = useSpeechPreferences((state) => state.preferences.vocabulary)
  const setVocabulary = useSpeechPreferences((state) => state.setVocabulary)
  const language = useSpeechPreferences((state) => state.preferences.dictationLanguage)
  const setLanguage = useSpeechPreferences((state) => state.setDictationLanguage)
  const cleanUp = useSpeechPreferences((state) => state.preferences.dictationCleanUp)
  const setCleanUp = useSpeechPreferences((state) => state.setDictationCleanUp)
  const remoteNode = useSpeechPreferences((state) => state.preferences.dictationNode)
  const setDictationNode = useSpeechPreferences((state) => state.setDictationNode)
  const providerModels = useProviderSpeechModels(sttModelsFromProviders)

  useEffect(() => {
    syncDictation(profileId)
    syncPreferences(profileId)
  }, [profileId, syncDictation, syncPreferences])

  const remoteComputer = remoteNode ? computers.find((entry) => entry.node === remoteNode) : undefined
  const showServiceSelector = computers.length > 0 || remoteNode !== null

  // Every model writes vocabulary terms once one is picked; Parakeet also weighs them while decoding.
  const vocabularyApplies = usesVocabulary(selection)
  const modelDescription = remoteNode
    ? 'Used when your other computers dictate with this computer. Phones follow Run on.'
    : 'Turns speech into text when you press the microphone in the message box.'

  return (
    <SettingsGroup anchor="speech-dictation" title="Dictation" icon={Mic}>
      {showServiceSelector && (
        <SettingsRow
          title="Run on"
          anchor="speech-dictation-service"
          description={
            remoteNode
              ? `Turns your microphone audio into text on ${remoteComputer?.name ?? 'another computer'}.`
              : 'Choose which computer turns speech into text.'
          }
          htmlFor={serviceSelectId}
          control={
            <Select
              id={serviceSelectId}
              value={remoteNode ?? ''}
              onChange={(value) => setDictationNode(value || null)}
              options={serviceSelectOptions(computers, remoteNode)}
            />
          }
        />
      )}
      {remoteNode && (
        <SettingsRow
          title="Model"
          description={
            remoteComputer && !remoteComputer.online
              ? `${remoteComputer.name} is offline. Reconnect it or switch back to this computer.`
              : !remoteComputer
                ? 'This computer is no longer available. Switch back to this computer or pick another.'
                : `Uses ${remoteComputer.name}'s dictation model and vocabulary.`
          }
          control={
            remoteComputer ? (
              <button
                type="button"
                className="settings-btn"
                onClick={() => onOpenComputer(remoteComputer.node)}
              >
                Configure
              </button>
            ) : undefined
          }
        />
      )}
        <SpeechModelSetting
          title={remoteNode ? 'Model on this computer' : 'Model'}
          description={modelDescription}
          dialogTitle="Dictation models"
          addLabel="Add a dictation model"
          value={selection}
          onSelect={setSelection}
          providerModels={providerModels}
          providerSelection={dictationProviderSelection}
          localModels={LOCAL_STT_MODELS}
          localSelection={dictationLocalSelection}
          localApi={dictationLocalApi}
          comparison={DICTATION_COMPARISON}
        />
        {vocabularyApplies && (
          <VocabularySetting vocabulary={vocabulary} onChange={setVocabulary} rescores={rescoresVocabulary(selection)} />
        )}
        {supportsDictationLanguage(selection) && (
          <SettingsRow
            title="Language"
            anchor="speech-dictation-language"
            description="The language you speak. Auto-detect lets the model work it out."
            htmlFor={languageSelectId}
            control={<Select id={languageSelectId} value={language} onChange={setLanguage} options={DICTATION_LANGUAGE_OPTIONS} />}
          />
        )}
        {selection && (
          <SettingsRow
            title="Remove filler words"
            anchor="speech-dictation-clean-up"
            description='Removes hesitations like "um" and "uh" when dictating in English: with an English-only model, or English chosen as the language.'
            htmlFor={cleanUpSwitchId}
            control={<Switch id={cleanUpSwitchId} checked={cleanUp} onChange={setCleanUp} />}
          />
        )}
      {(selection || remoteNode) && (
        <SettingsRow
          title="Reduce background noise"
          anchor="speech-noise"
          description="For noisy rooms: removes fans, typing and street noise before your speech is turned into text. Off by default, since a quiet room is transcribed best as it is."
          htmlFor={noiseSwitchId}
          control={<Switch id={noiseSwitchId} checked={reduceNoise} onChange={setReduceNoise} />}
        />
      )}
      {(selection || remoteNode) && (
        <SettingsRow
          title="Ignore other voices"
          anchor="speech-isolate-voice"
          description="For when others talk nearby: listens to whoever starts speaking and turns other voices down. Off by default."
          htmlFor={voiceSwitchId}
          control={<Switch id={voiceSwitchId} checked={isolateVoice} onChange={setIsolateVoice} />}
        />
      )}
    </SettingsGroup>
  )
}
