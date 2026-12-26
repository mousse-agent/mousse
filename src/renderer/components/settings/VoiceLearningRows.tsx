import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { LlmProviderOption } from '../../../shared/settings'
import type { VoiceLearningAnswer, VoiceLearningChange, VoiceLearningMethod, VoiceLearningState, VoiceLearningTerms } from '../../../shared/voiceLearning'
import { errorMessage } from '../../lib/errorText'
import { X } from '../../lib/icons'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'
import { SettingsModelPicker } from './SettingsModelPicker'
import { SettingsRow, Switch } from './SettingsRow'

/** Shown whether it is on or off, with the chosen model below it: turning it on again starts sending at once. The phone says the same. */
const WHAT_IS_SENT = 'Once a day, messages you said in voice chat are sent as text to the model you choose. They can include sensitive things you said, and may travel over the internet. Typed messages, replies, audio and private threads are never sent.'

const ask = <T,>(method: VoiceLearningMethod, params: object = {}): Promise<T> => window.mousse.platformRequest.request<T>(method, params)

/**
 * Settings, Labs: Voice Learning's switch, the model it asks, and the words it learned. The background service keeps
 * all of it, so a change made on a phone shows here at once, and one made from an older view is refused with what holds.
 */
export function VoiceLearningRows({ providers }: { providers: LlmProviderOption[] }) {
  const [state, setState] = useState<VoiceLearningState | null>(null)
  const [terms, setTerms] = useState<VoiceLearningTerms | null>(null)
  const [open, setOpen] = useState(false)
  const newest = useRef(-1)
  const take = useCallback((next: VoiceLearningState): void => {
    if (next.revision < newest.current) return
    newest.current = next.revision
    setState(next)
  }, [])

  useEffect(() => {
    let live = true
    const read = (): void => {
      void ask<VoiceLearningAnswer>('voiceLearning.get').then((answer) => { if (live && answer.ok) take(answer) }, () => undefined)
      void ask<VoiceLearningTerms>('voiceLearning.terms').then((next) => { if (live) setTerms(next) }, () => undefined)
    }
    read()
    const off = window.mousse.speech?.onLearningChanged?.(read)
    return () => {
      live = false
      off?.()
    }
  }, [take])

  const offered = useMemo(() => {
    const ids = new Set(state?.models.map((model) => `${model.providerId}\0${model.modelId}`))
    return providers
      .map((provider) => ({ ...provider, models: provider.models.filter((model) => ids.has(`${provider.instanceId}\0${model.id}`)) }))
      .filter((provider) => provider.models.length > 0)
  }, [providers, state?.models])

  if (!state) return null

  const change = async (next: Omit<VoiceLearningChange, 'revision'>): Promise<void> => {
    try {
      const answer = await ask<VoiceLearningAnswer>('voiceLearning.set', { ...next, revision: state.revision })
      if (answer.ok) return take(answer)
      if (answer.data) take(answer.data.state)
      showToast({ key: 'voice-learning', tone: 'error', message: answer.error })
    } catch (error) {
      showToast({ key: 'voice-learning', tone: 'error', message: "Couldn't change Voice Learning.", detail: errorMessage(error) })
    }
  }
  const edit = async (method: VoiceLearningMethod, params?: object): Promise<void> => {
    try {
      setTerms(await ask<VoiceLearningTerms>(method, params))
    } catch (error) {
      showToast({ key: 'voice-learning', tone: 'error', message: "Couldn't change the learned words.", detail: errorMessage(error) })
    }
  }
  const { model } = state
  const gone = model !== null && !state.models.some((each) => each.providerId === model.providerId && each.modelId === model.modelId)
  const learned = (terms?.learned ?? []).flatMap(({ term, soundsLike }) => soundsLike.map((heard) => ({ term, heard })))

  return (
    <>
      <SettingsRow
        title="Voice Learning"
        anchor="labs-voice-learning"
        htmlFor="labs-voice-learning"
        description={`Learns the words voice chat gets wrong. Dictation stays as it is. ${WHAT_IS_SENT}`}
        control={<Switch id="labs-voice-learning" label="Voice Learning" checked={state.enabled} onChange={(enabled) => void change({ enabled })} />}
      />
      <SettingsRow
        title="Voice Learning model"
        anchor="labs-voice-learning-model"
        description={gone && <span className="settings-status-warn">{`${model.label} is not available. Nothing is sent until it is back or you choose another.`}</span>}
        control={
          <SettingsModelPicker
            id="labs-voice-learning-model"
            ariaLabel="Voice Learning model"
            placeholder={gone ? model.label : 'Choose a model'}
            providers={offered}
            providerId={gone ? '' : providers.find((provider) => provider.instanceId === model?.providerId)?.id ?? ''}
            instanceId={gone ? undefined : model?.providerId}
            modelId={gone ? '' : model?.modelId ?? ''}
            selectEffort={false}
            onSelect={(_provider, pick, instanceId) => {
              if (instanceId) void change({ model: { providerId: instanceId, modelId: pick.model } })
            }}
          />
        }
      />
      {(state.enabled || learned.length > 0) && (
        <SettingsRow
          title="Learned words"
          anchor="labs-voice-learning-words"
          control={
            <button type="button" className="settings-btn" disabled={learned.length === 0} onClick={() => setOpen(true)}>
              {learned.length === 0 ? 'None yet' : learned.length === 1 ? '1 word' : `${learned.length} words`}
            </button>
          }
        />
      )}
      <Modal
        open={open}
        title="Learned words"
        onClose={() => setOpen(false)}
        className="speech-vocab-dialog"
        footer={
          <button type="button" className="btn" disabled={learned.length === 0} title="Forget every learned word. This cannot be undone." onClick={() => void edit('voiceLearning.reset')}>
            Forget all
          </button>
        }
      >
        <p className="speech-vocab-intro">Voice chat writes the right word in place of what it heard. A word you remove is not learned again.</p>
        <div className="speech-vocab-list" role="table" aria-label="Learned words">
          <div className="speech-vocab-head" role="row">
            <span role="columnheader">Writes</span>
            <span role="columnheader">When it hears</span>
            <span />
          </div>
          {learned.map(({ term, heard }) => (
            <div key={`${heard}\0${term}`} className="speech-vocab-row" role="row">
              <span role="cell">{term}</span>
              <span role="cell">{heard}</span>
              <button type="button" className="settings-icon-btn" title="Remove" aria-label={`Remove ${term} for ${heard}`} onClick={() => void edit('voiceLearning.remove', { term, heard })}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      </Modal>
    </>
  )
}
