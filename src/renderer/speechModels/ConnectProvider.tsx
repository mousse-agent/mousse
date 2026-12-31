import { useEffect, useId, useRef, useState } from 'react'
import { isSpeechProvider, SPEECH_PROVIDERS, speechUse, type SpeechConnection, type SpeechProviderId, type SpeechUse } from '../../shared/speechProviders'
import { Collapse } from '../components/ui/Collapse'
import { Modal } from '../components/ui/Modal'
import { Check, Loader2 } from '../lib/icons'
import { ProviderIcon } from '../lib/providerIcons'
import { saveSpeechKey, speechKeyProblem } from '../speech/speechConnections'
import '../styles/providers.css'
import '../styles/speech.css'

/** The providers that can still be connected, with `only` those that listen or speak. */
export function connectable(connections: readonly SpeechConnection[] | undefined, only?: Exclude<SpeechUse, 'both'>): SpeechProviderId[] {
  return Object.keys(SPEECH_PROVIDERS)
    .filter(isSpeechProvider)
    .filter((id) => !connections?.some((entry) => entry.own && entry.id === id) && (!only || speechUse(id) === 'both' || speechUse(id) === only))
}

/** Connects a speech provider to this computer, or to `computer`: pick one, paste its key. */
export function ConnectProvider({ computer, connections, only, leaving, onClose, onConnected }: {
  computer?: { node: string; name: string }
  connections: readonly SpeechConnection[] | undefined
  only?: Exclude<SpeechUse, 'both'>
  leaving: boolean
  onClose(): void
  onConnected(id: SpeechProviderId): void
}) {
  // The list stays as it was when the dialog opened: the one just connected does not leave it while the dialog closes.
  const [choices] = useState(() => connectable(connections, only))
  const [chosen, setChosen] = useState<SpeechProviderId | null>(null)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const field = useRef<HTMLInputElement>(null)
  const inputId = useId()
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => { open.current = false }
  }, [])
  // The field is there one commit after the choice.
  useEffect(() => { if (chosen) field.current?.focus({ preventScroll: true }) }, [chosen])

  const choose = (id: SpeechProviderId): void => {
    if (id !== chosen) {
      setKey('')
      setProblem(null)
    }
    setChosen(id)
    field.current?.focus({ preventScroll: true })
  }
  const save = async (): Promise<void> => {
    if (!chosen || !key.trim() || busy || leaving) return
    setBusy(true)
    setProblem(null)
    try {
      await saveSpeechKey(computer?.node, chosen, key.trim(), false)
      if (open.current) onConnected(chosen)
    } catch (error) {
      if (open.current) setProblem(speechKeyProblem(error, computer?.name))
    } finally {
      if (open.current) setBusy(false)
    }
  }
  return (
    <Modal
      open
      title="Connect provider"
      className={`settings-scope sp-connect${leaving ? ' is-closing' : ''}`}
      onClose={() => { if (!busy) onClose() }}
      closeDisabled={busy}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" disabled={!chosen || !key.trim() || busy} onClick={() => void save()}>
            {busy && <Loader2 size={13} className="icon-spin" aria-hidden="true" />}
            {busy ? 'Connecting' : 'Connect'}
          </button>
        </>
      }
    >
      <p className="prov-wizard-desc">The key is saved on {computer?.name ?? 'this device'} and used only for speech.</p>
      <div className="prov-choice-grid" role="radiogroup" aria-label="Provider">
        {choices.map((id) => {
          const checked = id === chosen
          const use = speechUse(id)
          return (
            <button key={id} type="button" role="radio" aria-checked={checked} disabled={busy} className={`prov-choice${checked ? ' is-checked' : ''}`} onClick={() => choose(id)}>
              <ProviderIcon providerId={id} size={16} />
              <span className="prov-choice-label">{SPEECH_PROVIDERS[id]}</span>
              {checked ? (
                <span className="prov-choice-check" aria-hidden="true"><Check size={12} /></span>
              ) : (
                use !== 'both' && !only && <span className="sp-connect-use">{use === 'listen' ? 'Listening' : 'Speaking'}</span>
              )}
            </button>
          )
        })}
      </div>
      <Collapse open={chosen !== null}>
        <div className="sp-connect-key">
          <label htmlFor={inputId}>{chosen ? `${SPEECH_PROVIDERS[chosen]} API key` : ''}</label>
          <input
            ref={field}
            id={inputId}
            className="settings-input"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={key}
            disabled={busy}
            aria-invalid={problem ? true : undefined}
            onChange={(event) => setKey(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              void save()
            }}
          />
          {problem && <p className="sp-problem" role="alert">{problem}</p>}
        </div>
      </Collapse>
    </Modal>
  )
}
