import { useState } from 'react'
import { SPEECH_PROVIDERS, speechUse, type SpeechProviderId } from '../../shared/speechProviders'
import { errorText } from '../lib/errorText'
import { Loader2, X } from '../lib/icons'
import { ProviderIcon } from '../lib/providerIcons'

interface Props {
  id: SpeechProviderId
  connected: boolean
  onCancel(): void
  onSaved(removed: boolean): void
}

export function SpeechKey({ id, connected, onCancel, onSaved }: Props) {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState('')
  const name = SPEECH_PROVIDERS[id]
  const save = async (value: string | null) => {
    setBusy(true)
    setError('')
    try {
      await window.mousse.providers.setSpeechKey(id, value, connected)
      onSaved(value === null)
    } catch (problem) {
      setError(errorText(problem))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="sp-key" onSubmit={(event) => {
      event.preventDefault()
      if (!busy && !removing && key.trim()) void save(key.trim())
    }}>
      <div className="sp-key-line">
        <ProviderIcon providerId={id} size={14} />
        <strong>{name}</strong>
        <button type="button" className="settings-icon-btn" aria-label="Cancel" title="Cancel" onClick={onCancel} disabled={busy}><X size={14} /></button>
      </div>
      {removing ? (
        <div className="sp-key-line">
          <span>Remove the saved speech key for {name}?</span>
          <button type="button" className="settings-btn danger" disabled={busy} onClick={() => void save(null)}>Remove key</button>
        </div>
      ) : (
        <>
          <div className="sp-key-line">
            <input className="settings-input" type="password" autoFocus autoComplete="new-password" spellCheck={false}
              aria-label={`${name} API key`} placeholder={connected ? 'New API key' : 'API key'}
              value={key} disabled={busy} onChange={(event) => setKey(event.target.value)} />
            <button type="submit" className="settings-btn" disabled={busy || !key.trim()}>{busy && <Loader2 size={13} className="icon-spin" />}{connected ? 'Replace key' : 'Connect'}</button>
          </div>
          <div className="sp-key-line">
            <span>{speechUse(id) === 'listen' ? 'Listening only' : speechUse(id) === 'speak' ? 'Speaking only' : 'For listening and speaking'}</span>
            {connected && <button type="button" className="settings-btn danger" disabled={busy} onClick={() => setRemoving(true)}>Disconnect</button>}
          </div>
        </>
      )}
      {error && <p className="sp-problem" role="alert">{error}</p>}
    </form>
  )
}
