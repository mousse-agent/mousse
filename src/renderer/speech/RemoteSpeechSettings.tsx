import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { LOCAL_STT_MODELS, RECOMMENDED_STT_MODEL_ID, type DictationSelection, type LocalSttModelId } from '../../shared/dictation'
import type { LocalModelStatus } from '../../shared/localModels'
import {
  LOCAL_TTS_MODELS,
  RECOMMENDED_TTS_MODEL_ID,
  findLocalTtsModel,
  providerTtsVoices,
  type LocalTtsModelId,
  type ReadAloudSelection
} from '../../shared/readAloud'
import type { PhoneSpeechChoice, PhoneSpeechKind, PhoneSpeechOptions, PhoneSpeechSelection } from '../../shared/speechRelay'
import { Segmented, SettingsGroup, SettingsRow, Switch } from '../components/settings/SettingsRow'
import { DelayedLoader } from '../components/ui/DelayedLoader'
import { Select } from '../components/ui/Select'
import {
  localSelection as dictationLocalSelection,
  providerSelection as dictationProviderSelection
} from '../dictation/DictationModelPicker'
import { offlineLabel, refreshComputers } from '../lib/computers'
import { Loader2, Mic, Play, RefreshCw, Server, Stop, VolumeHigh } from '../lib/icons'
import {
  localSelection as readAloudLocalSelection,
  providerSelection as readAloudProviderSelection
} from '../readAloud/ReadAloudModelPicker'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import type { LocalModelApi } from '../speechModels/SpeechModelPicker'
import { SpeechModelSetting } from '../speechModels/SpeechModelSetting'
import { dictationComparison, readAloudComparison } from '../speechModels/modelComparison'
import { ipcErrorMessage } from '../utils/voiceErrors'
import {
  RemoteSpeechError,
  cancelRemoteSpeechDownload,
  chooseRemoteSpeechModel,
  configureRemoteSpeech,
  deleteRemoteSpeechModel,
  downloadRemoteSpeechModel,
  fetchRemoteSpeechOptions
} from './remoteSpeechClient'
import {
  DEFAULT_SPEECH_PREFERENCES,
  SPEECH_SPEEDS,
  useSpeechPreferences,
  voiceFor,
  type SpeechPreferences
} from './speechPreferences'

const READ_ALOUD_COMPARISON = readAloudComparison(RECOMMENDED_TTS_MODEL_ID)
const DICTATION_COMPARISON = dictationComparison(RECOMMENDED_STT_MODEL_ID)

const PREVIEW_TEXT =
  'This is how messages sound when they are read aloud. You can change the voice and the speed at any time.'

const SPEED_OPTIONS = SPEECH_SPEEDS.map((speed) => ({ value: speed, label: `${speed}×` }))

export interface SpeechComputer {
  node: string
  name: string
  online: boolean
  lastSeenAt?: number
}

function toReadAloudSelection(selection: PhoneSpeechSelection | null): ReadAloudSelection | null {
  if (!selection) return null
  if (selection.source === 'local') {
    return { source: 'local', modelId: selection.modelId as LocalTtsModelId, label: selection.label }
  }
  if (!selection.providerId) return null
  return { source: 'provider', providerId: selection.providerId, modelId: selection.modelId, label: selection.label }
}

function toDictationSelection(selection: PhoneSpeechSelection | null): DictationSelection | null {
  if (!selection) return null
  if (selection.source === 'local') {
    return { source: 'local', modelId: selection.modelId as LocalSttModelId, label: selection.label }
  }
  if (!selection.providerId) return null
  return { source: 'provider', providerId: selection.providerId, modelId: selection.modelId, label: selection.label }
}

function toChoice(selection: ReadAloudSelection | DictationSelection): PhoneSpeechChoice {
  return selection.source === 'local'
    ? { source: 'local', modelId: selection.modelId }
    : { source: 'provider', providerId: selection.providerId, modelId: selection.modelId }
}

function voiceOptions(selection: ReadAloudSelection): Array<{ id: string; label: string }> {
  if (selection.source === 'local') {
    return (findLocalTtsModel(selection.modelId)?.voices ?? []).map((voice) => ({ id: voice.id, label: voice.label }))
  }
  return providerTtsVoices(selection.providerId, selection.modelId).map((voice) => {
    const name = voice.replace(/-PlayAI$/, '')
    return { id: voice, label: name.charAt(0).toUpperCase() + name.slice(1) }
  })
}

function remoteLoadErrorText(error: unknown, computerName: string): string {
  if (error instanceof RemoteSpeechError && error.code === 'no_host') {
    return `Mousse is not open on ${computerName}. Open the app there to manage its speech models and settings.`
  }
  return ipcErrorMessage(error) || `Could not reach ${computerName}.`
}

interface RemoteSpeechSnapshot {
  readAloud: PhoneSpeechOptions
  dictation: PhoneSpeechOptions
}

/**
 * Settings → Speech sub-tab for another connected computer: manages that computer's read aloud
 * models, voice, speed, dictation models, vocabulary, noise reduction, and remote speech service.
 */
export function RemoteSpeechSettings({ computer }: { computer: SpeechComputer }) {
  const voiceSelectId = useId()
  const speedLabelId = useId()
  const noiseSwitchId = useId()

  const previewKey = `speech-settings-preview:${computer.node}`
  const previewStatus = useReadAloudStore((state) => (state.activeKey === previewKey ? state.status : 'idle'))
  const previewing = previewStatus !== 'idle'
  const previewLoading = previewStatus === 'loading'
  const previewError = useReadAloudStore((state) => (state.error?.key === previewKey ? state.error.message : null))
  const togglePreview = useReadAloudStore((state) => state.toggle)
  const stopPreview = useReadAloudStore((state) => state.stop)

  const localReadAloudNode = useSpeechPreferences((state) => state.preferences.readAloudNode)
  const localDictationNode = useSpeechPreferences((state) => state.preferences.dictationNode)

  const [snapshot, setSnapshot] = useState<RemoteSpeechSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const snapshotRef = useRef<RemoteSpeechSnapshot | null>(null)
  snapshotRef.current = snapshot
  const statusListenersRef = useRef<{
    readAloud: Set<(status: LocalModelStatus) => void>
    dictation: Set<(status: LocalModelStatus) => void>
  }>({ readAloud: new Set(), dictation: new Set() })
  const downloadsRef = useRef<Map<string, AbortController>>(new Map())

  // Cancel any download controllers left hanging if this sub-tab unmounts.
  useEffect(() => {
    const active = downloadsRef.current
    return () => {
      for (const controller of active.values()) controller.abort()
      active.clear()
    }
  }, [])

  const emitLocalStatus = useCallback((kind: PhoneSpeechKind, status: LocalModelStatus) => {
    setSnapshot((current) => {
      if (!current) return current
      const section = current[kind]
      return {
        ...current,
        [kind]: {
          ...section,
          local: section.local.map((model) =>
            model.id === status.modelId ? { ...model, state: status.state } : model
          )
        }
      }
    })
    for (const listener of statusListenersRef.current[kind]) listener(status)
  }, [])

  const load = useCallback(async () => {
    if (!computer.online) {
      setSnapshot(null)
      setLoadError(null)
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setLoadError(null)
    setActionError(null)
    try {
      const [readAloud, dictation] = await Promise.all([
        fetchRemoteSpeechOptions(computer.node, 'readAloud', controller.signal),
        fetchRemoteSpeechOptions(computer.node, 'dictation', controller.signal)
      ])
      setSnapshot({ readAloud, dictation })
      for (const model of readAloud.local) {
        const status: LocalModelStatus = { modelId: model.id, state: model.state }
        for (const listener of statusListenersRef.current.readAloud) listener(status)
      }
      for (const model of dictation.local) {
        const status: LocalModelStatus = { modelId: model.id, state: model.state }
        for (const listener of statusListenersRef.current.dictation) listener(status)
      }
    } catch (error) {
      setLoadError(remoteLoadErrorText(error, computer.name))
    } finally {
      setLoading(false)
    }
  }, [computer.node, computer.name, computer.online])

  useEffect(() => {
    void load()
  }, [load])

  const makeRemoteLocalApi = useCallback(
    (kind: PhoneSpeechKind): LocalModelApi => ({
      list: async () => {
        const current = snapshotRef.current?.[kind]
        if (current) return current.local.map((model) => ({ modelId: model.id, state: model.state }))
        const fetched = await fetchRemoteSpeechOptions(computer.node, kind)
        return fetched.local.map((model) => ({ modelId: model.id, state: model.state }))
      },
      download: async (modelId) => {
        setActionError(null)
        const key = `${kind}:${modelId}`
        downloadsRef.current.get(key)?.abort()
        const controller = new AbortController()
        downloadsRef.current.set(key, controller)
        try {
          const state = await downloadRemoteSpeechModel(computer.node, kind, modelId, {
            signal: controller.signal,
            onStatus: (next) => emitLocalStatus(kind, { modelId, state: next })
          })
          const status: LocalModelStatus = { modelId, state }
          emitLocalStatus(kind, status)
          return status
        } finally {
          if (downloadsRef.current.get(key) === controller) downloadsRef.current.delete(key)
        }
      },
      cancelDownload: async (modelId) => {
        const key = `${kind}:${modelId}`
        downloadsRef.current.get(key)?.abort()
        downloadsRef.current.delete(key)
        try {
          const state = await cancelRemoteSpeechDownload(computer.node, kind, modelId)
          emitLocalStatus(kind, { modelId, state })
        } catch (error) {
          setActionError(ipcErrorMessage(error) || `Could not cancel download on ${computer.name}.`)
        }
      },
      remove: async (modelId) => {
        setActionError(null)
        const result = await deleteRemoteSpeechModel(computer.node, kind, modelId)
        const status: LocalModelStatus = { modelId, state: result.state }
        emitLocalStatus(kind, status)
        setSnapshot((current) =>
          current
            ? { ...current, [kind]: { ...current[kind], selection: result.selection } }
            : current
        )
        return status
      },
      onStatus: (listener) => {
        statusListenersRef.current[kind].add(listener)
        return () => statusListenersRef.current[kind].delete(listener)
      }
    }),
    [computer.node, computer.name, emitLocalStatus]
  )

  const readAloudLocalApi = useMemo(() => makeRemoteLocalApi('readAloud'), [makeRemoteLocalApi])
  const dictationLocalApi = useMemo(() => makeRemoteLocalApi('dictation'), [makeRemoteLocalApi])

  if (!computer.online) {
    const statusLine = offlineLabel(computer, Date.now())
    return (
      <SettingsGroup title={computer.name} icon={Server}>
        <SettingsRow
          title={`${computer.name} is offline`}
          description={`${statusLine}. Reconnect ${computer.name} to view or manage its speech models and settings.`}
          control={
            <button type="button" className="settings-btn" onClick={() => void refreshComputers()}>
              <RefreshCw size={14} aria-hidden="true" />
              Refresh
            </button>
          }
        />
      </SettingsGroup>
    )
  }

  if (!snapshot) {
    if (loadError) {
      return (
        <SettingsGroup title={computer.name} icon={Server}>
          <SettingsRow
            title={`Can't reach speech settings on ${computer.name}`}
            description={
              <span className="speech-settings-error" role="alert">
                {loadError}
              </span>
            }
            control={
              <button type="button" className="settings-btn" onClick={() => void load()}>
                Retry
              </button>
            }
          />
        </SettingsGroup>
      )
    }
    return (
      <div className="speech-remote-loading">
        <DelayedLoader label={`Loading speech settings for ${computer.name}`} />
      </div>
    )
  }

  const readAloudSelection = toReadAloudSelection(snapshot.readAloud.selection)
  const dictationSelection = toDictationSelection(snapshot.dictation.selection)
  const remoteSpeed = snapshot.readAloud.speed ?? DEFAULT_SPEECH_PREFERENCES.speed
  const remoteVoices = snapshot.readAloud.voices ?? {}
  const remoteReduceNoise = snapshot.dictation.reduceNoise ?? DEFAULT_SPEECH_PREFERENCES.reduceNoise
  const remoteServe = snapshot.readAloud.serveRemoteSpeech ?? snapshot.dictation.serveRemoteSpeech ?? true

  const remotePreferences: SpeechPreferences = {
    ...DEFAULT_SPEECH_PREFERENCES,
    speed: remoteSpeed,
    voices: remoteVoices,
    reduceNoise: remoteReduceNoise,
    serveRemoteSpeech: remoteServe
  }

  const voices = readAloudSelection ? voiceOptions(readAloudSelection) : []
  const voice = readAloudSelection ? (voiceFor(remotePreferences, readAloudSelection) ?? snapshot.readAloud.voice) : undefined
  const dictationModelDescription = `Turns speech into text using ${computer.name}.`

  const playSample = (): void => togglePreview(previewKey, PREVIEW_TEXT, { inThread: false, node: computer.node })

  const selectReadAloud = (next: ReadAloudSelection): void => {
    setActionError(null)
    const previous = snapshot.readAloud.selection
    setSnapshot((current) =>
      current ? { ...current, readAloud: { ...current.readAloud, selection: next } } : current
    )
    void chooseRemoteSpeechModel(computer.node, 'readAloud', toChoice(next))
      .then((saved) => {
        setSnapshot((current) =>
          current ? { ...current, readAloud: { ...current.readAloud, selection: saved } } : current
        )
      })
      .catch((error) => {
        setActionError(ipcErrorMessage(error) || `Could not change read aloud model on ${computer.name}.`)
        setSnapshot((current) =>
          current ? { ...current, readAloud: { ...current.readAloud, selection: previous } } : current
        )
      })
  }

  const chooseVoice = (voiceId: string): void => {
    if (!readAloudSelection) return
    setActionError(null)
    const key =
      readAloudSelection.source === 'local'
        ? `local:${readAloudSelection.modelId}`
        : `provider:${readAloudSelection.providerId}:${readAloudSelection.modelId}`
    const previousVoices = remoteVoices
    setSnapshot((current) =>
      current
        ? {
            ...current,
            readAloud: {
              ...current.readAloud,
              voice: voiceId,
              voices: { ...previousVoices, [key]: voiceId }
            }
          }
        : current
    )
    void configureRemoteSpeech(computer.node, {
      voice: { selection: toChoice(readAloudSelection), voice: voiceId }
    })
      .then(() => {
        if (previewing) {
          stopPreview()
          playSample()
        }
      })
      .catch((error) => {
        setActionError(ipcErrorMessage(error) || `Could not change voice on ${computer.name}.`)
        setSnapshot((current) =>
          current ? { ...current, readAloud: { ...current.readAloud, voices: previousVoices } } : current
        )
      })
  }

  const chooseSpeed = (speed: number): void => {
    setActionError(null)
    const previous = remoteSpeed
    setSnapshot((current) => (current ? { ...current, readAloud: { ...current.readAloud, speed } } : current))
    void configureRemoteSpeech(computer.node, { speed }).catch((error) => {
      setActionError(ipcErrorMessage(error) || `Could not change speed on ${computer.name}.`)
      setSnapshot((current) =>
        current ? { ...current, readAloud: { ...current.readAloud, speed: previous } } : current
      )
    })
  }

  const selectDictation = (next: DictationSelection): void => {
    setActionError(null)
    const previous = snapshot.dictation.selection
    setSnapshot((current) =>
      current ? { ...current, dictation: { ...current.dictation, selection: next } } : current
    )
    void chooseRemoteSpeechModel(computer.node, 'dictation', toChoice(next))
      .then((saved) => {
        setSnapshot((current) =>
          current ? { ...current, dictation: { ...current.dictation, selection: saved } } : current
        )
      })
      .catch((error) => {
        setActionError(ipcErrorMessage(error) || `Could not change dictation model on ${computer.name}.`)
        setSnapshot((current) =>
          current ? { ...current, dictation: { ...current.dictation, selection: previous } } : current
        )
      })
  }

  const updateReduceNoise = (reduceNoise: boolean): void => {
    setActionError(null)
    const previous = remoteReduceNoise
    setSnapshot((current) =>
      current ? { ...current, dictation: { ...current.dictation, reduceNoise } } : current
    )
    void configureRemoteSpeech(computer.node, { reduceNoise }).catch((error) => {
      setActionError(ipcErrorMessage(error) || `Could not update noise reduction on ${computer.name}.`)
      setSnapshot((current) =>
        current ? { ...current, dictation: { ...current.dictation, reduceNoise: previous } } : current
      )
    })
  }

  const usedByThisComputer = localReadAloudNode === computer.node || localDictationNode === computer.node

  return (
    <>
      {actionError && (
        <p className="speech-settings-error speech-remote-banner" role="alert">
          {actionError}
        </p>
      )}
      <SettingsGroup
        title="Read aloud"
        icon={VolumeHigh}
        action={
          <button
            type="button"
            className="settings-icon-btn"
            title={`Refresh ${computer.name}`}
            aria-label={`Refresh ${computer.name}`}
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={14} className={loading ? 'icon-spin' : undefined} aria-hidden="true" />
          </button>
        }
      >
        <SpeechModelSetting
          title="Model"
          description={`Reads messages using ${computer.name}.`}
          dialogTitle={`Read aloud models on ${computer.name}`}
          addLabel={`Add a read aloud model on ${computer.name}`}
          value={readAloudSelection}
          onSelect={selectReadAloud}
          providerModels={snapshot.readAloud.providers}
          providerSelection={readAloudProviderSelection}
          localModels={LOCAL_TTS_MODELS}
          localSelection={readAloudLocalSelection}
          localApi={readAloudLocalApi}
          comparison={READ_ALOUD_COMPARISON}
          localGroupLabel={`On ${computer.name}`}
          targetLabel={computer.name}
        />
        {voices.length > 0 && (
          <SettingsRow
            title="Voice"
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
                  disabled={!remoteServe && !previewing}
                  title={
                    !remoteServe && !previewing
                      ? `Turn on speech service on ${computer.name} to play a sample`
                      : previewLoading
                        ? 'Preparing audio, click to stop'
                        : previewing
                          ? 'Stop sample'
                          : 'Play sample'
                  }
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
        {readAloudSelection && (
          <SettingsRow
            title="Speed"
            titleId={speedLabelId}
            description="A change applies from the next sentence."
            control={
              <Segmented
                value={remoteSpeed}
                options={SPEED_OPTIONS}
                onChange={chooseSpeed}
                ariaLabelledBy={speedLabelId}
              />
            }
          />
        )}
      </SettingsGroup>

      <SettingsGroup title="Dictation" icon={Mic}>
        <SpeechModelSetting
          title="Model"
          description={dictationModelDescription}
          dialogTitle={`Dictation models on ${computer.name}`}
          addLabel={`Add a dictation model on ${computer.name}`}
          value={dictationSelection}
          onSelect={selectDictation}
          providerModels={snapshot.dictation.providers}
          providerSelection={dictationProviderSelection}
          localModels={LOCAL_STT_MODELS}
          localSelection={dictationLocalSelection}
          localApi={dictationLocalApi}
          comparison={DICTATION_COMPARISON}
          localGroupLabel={`On ${computer.name}`}
          targetLabel={computer.name}
        />
        {dictationSelection && (
          <SettingsRow
            title="Reduce background noise"
            description="Removes fans, typing and street noise before speech is turned into text."
            htmlFor={noiseSwitchId}
            control={<Switch id={noiseSwitchId} checked={remoteReduceNoise} onChange={updateReduceNoise} />}
          />
        )}
      </SettingsGroup>

      <SettingsGroup title="Speech service" icon={Server}>
        <SettingsRow
          title="Serve speech to other devices"
          description={
            !remoteServe && usedByThisComputer ? (
              <span className="speech-settings-warn">
                Speech service is off, but this computer is currently set to use {computer.name} for speech.
                Turn it on in Settings, Speech on {computer.name}.
              </span>
            ) : (
              `Whether your other computers and phones can use ${computer.name}'s read aloud and dictation models. Change it on ${computer.name}.`
            )
          }
          control={<span className="settings-muted">{remoteServe ? 'On' : 'Off'}</span>}
        />
      </SettingsGroup>
    </>
  )
}
