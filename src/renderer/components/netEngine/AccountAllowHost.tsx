import { useState } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import type { NetEngineAccountApproval } from '../../../shared/netEngine/local'
import { errorText } from '../devices/useDaemonCall'
import { Modal } from '../ui/Modal'
import { accountQuestion } from './accountPhones'
import { AllowPrompt } from './AllowPrompt'
import { useEngineStatus } from './useEngineStatus'
import '../../styles/settings.css'
import '../../styles/devices.css'
import './engine.css'

/**
 * A phone on this computer's Mousse ID account asks to use it (account trust §15): the Allow card, wherever this
 * window is, with the phone's short device id (the phone shows the same one) and the level picker, Work on threads
 * first. Allow lets it in at the level picked, Not now leaves it waiting (Allow… on its row in Devices opens this
 * again), Block refuses it here. Closed without an answer, it is set aside in this window only.
 */
export function AccountAllowHost() {
  const { status, read } = useEngineStatus()
  const [setAside, setSetAside] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const card = status?.on
    ? status.approvals.find(
        (item): item is NetEngineAccountApproval => item.kind === 'account' && !setAside.includes(item.request)
      )
    : undefined
  if (!card) return null
  const close = () => {
    setError('')
    setSetAside((list) => [...list, card.request])
  }
  const answer = async (choice: 'allow' | 'not_now' | 'block', access?: AccessPresetFields) => {
    setBusy(true)
    setError('')
    try {
      await window.mousse.platformRequest.request('netEngine.account.answer', {
        request: card.request,
        choice,
        ...(choice === 'allow' ? { access } : {})
      })
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
      read()
    }
  }
  const question = accountQuestion(card)
  return (
    <Modal open hideTitle className="access-ask-prompt" title={question} onClose={close}>
      <div className="settings-scope">
        <AllowPrompt
          key={card.request}
          approval={card}
          question={question}
          showDevice
          busy={busy}
          line="On your Mousse ID account."
          onAnswer={(yes, access) => void answer(yes ? 'allow' : 'not_now', access)}
          onBlock={() => void answer('block')}
        />
        {error && (
          <p role="alert" className="chat-error">
            {error}
          </p>
        )}
      </div>
    </Modal>
  )
}
