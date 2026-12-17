import { useState } from 'react'
import {
  mousseImportBrought,
  type MousseImportAnswer,
  type MousseImportAnswerResponse,
  type MousseImportStatus
} from '../../../shared/mousseImport'
import { Modal } from '../ui/Modal'
import { Spinner } from '../ui/Spinner'
import { showToast } from '../ui/Toast'
import './onboarding.css'

/**
 * Mousse localstaging's first-launch question (`mousseImport.*`): bring the owner's settings, providers and look from
 * the normal Mousse profile, or start empty. Asked once; the daemon records the answer. Closing it answers Start empty.
 */

/** Whether to ask: false for the normal app, an answered profile, a computer without Mousse, or a daemon that can't say. */
export async function shouldAskMousseImport(): Promise<boolean> {
  try {
    const status = await window.mousse.platformRequest.request<MousseImportStatus>('mousseImport.status')
    return status?.state === 'ask'
  } catch {
    return false
  }
}

export function MousseImportDialog({ onDone }: { onDone: (answer: MousseImportAnswer) => void }) {
  const [busy, setBusy] = useState<MousseImportAnswer | null>(null)
  const [error, setError] = useState('')
  const answer = async (choice: MousseImportAnswer): Promise<void> => {
    if (busy) return
    setBusy(choice)
    setError('')
    try {
      const answered = await window.mousse.platformRequest.request<MousseImportAnswerResponse>('mousseImport.answer', { answer: choice })
      const brought = answered?.result ? mousseImportBrought(answered.result) : ''
      // Providers that need a sign-in or a key say so on their own; the toast says what came.
      if (brought) showToast({ title: 'Brought from Mousse', message: `${brought[0].toUpperCase()}${brought.slice(1)}.`, tone: 'success', key: 'mousse-import' })
      onDone(answered?.status?.answer ?? choice)
    } catch (failure) {
      setBusy(null)
      setError(failure instanceof Error && failure.message ? failure.message : 'Mousse could not bring your settings.')
    }
  }
  return (
    <Modal
      open
      className="onb-import-overlay"
      title="Bring your settings from Mousse?"
      onClose={() => void answer('empty')}
      closeDisabled={busy !== null}
      keepOnBackdrop
      footer={
        <>
          <button type="button" className="settings-btn" disabled={busy !== null} onClick={() => void answer('empty')}>Start empty</button>
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy !== null} onClick={() => void answer('bring')}>
            {busy === 'bring' ? <Spinner size={14} /> : null}
            Bring them
          </button>
        </>
      }
    >
      <div className="onb-import" data-mousse-decision="">
        <p>Your look, model choices, providers and their API keys, projects, skills and extensions. Sign-ins, bots and threads stay in Mousse.</p>
        {error && <p role="alert" className="chat-error">{error}</p>}
      </div>
    </Modal>
  )
}
