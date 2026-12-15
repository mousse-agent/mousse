import { useEffect, useState } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import type { NetEngineAccountApproval } from '../../../shared/netEngine/local'
import { errorText } from '../devices/useDaemonCall'
import { showToast } from '../ui/Toast'
import { Modal } from '../ui/Modal'
import { addAccountAnswerNotice } from './accountAnswerNotices'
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
 * again), Block refuses it here. Closed without an answer, it is set aside in this window only, until Allow… opens it
 * again. An answer's error shows on that phone's card only; one whose card is gone (the request ended, or the answer
 * was done but not saved) stays as a notice until closed.
 */

/** A card's key for setting it aside: Allow… (`opened`) shows it again, an ordinary refresh does not. */
const asideKey = (card: NetEngineAccountApproval): string => `${card.request}@${card.opened ?? 0}`
export function AccountAllowHost() {
  const { status, read } = useEngineStatus()
  const [setAside, setSetAside] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  /** The last answer's error, with the request it was for. */
  const [error, setError] = useState<{ request: string; text: string; name: string }>()
  const cards = status?.on
    ? status.approvals.filter((item): item is NetEngineAccountApproval => item.kind === 'account')
    : []
  const card = cards.find((item) => !setAside.includes(asideKey(item)))
  const gone = !!error && !!status && !cards.some((item) => item.request === error.request)
  // An error whose card is gone stays as a notice: never an actionable card for an ended request.
  useEffect(() => {
    if (!gone || !error) return
    // Kept in Phones on your account until dismissed (a toast alone can be pushed out by newer ones).
    addAccountAnswerNotice(error)
    showToast({ key: `account-answer-${error.request}`, tone: 'error', title: error.name, message: error.text, durationMs: Infinity })
    setError(undefined)
  }, [gone, error])
  if (!card) return null
  const close = () => setSetAside((list) => [...list, asideKey(card)])
  const answer = async (choice: 'allow' | 'not_now' | 'block', access?: AccessPresetFields) => {
    setBusy(true)
    setError(undefined)
    try {
      await window.mousse.platformRequest.request('netEngine.account.answer', {
        request: card.request,
        choice,
        ...(choice === 'allow' ? { access } : {})
      })
    } catch (cause) {
      setError({ request: card.request, text: errorText(cause), name: card.name || 'A phone' })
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
        {error?.request === card.request && (
          <p role="alert" className="chat-error">
            {error.text}
          </p>
        )}
      </div>
    </Modal>
  )
}
