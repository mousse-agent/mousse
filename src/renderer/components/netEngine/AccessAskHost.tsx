import { useState } from 'react'
import { errorText } from '../devices/useDaemonCall'
import { Modal } from '../ui/Modal'
import { AllowPrompt } from './AllowPrompt'
import { asksForWords, asSomebody } from './page/accessWords'
import { useEngineStatus } from './useEngineStatus'
import '../../styles/settings.css'
import '../../styles/devices.css'
import './engine.css'

/**
 * Another computer of this owner asks for a level here: the Allow prompt, which gives that level,
 * wherever this window is. Closed without an answer, it is set aside here and the request ends there on its own.
 */
export function AccessAskHost() {
  const { status, read } = useEngineStatus()
  const [setAside, setSetAside] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const ask = status?.on ? status.accessAsks?.find((item) => !setAside.includes(item.request)) : undefined
  const device = ask && status?.devices.find((item) => item.node === ask.node)
  if (!ask || !device) return null
  const words = asksForWords(ask.level, device.access.here.level)
  const close = () => {
    setError('')
    setSetAside((list) => [...list, ask.request])
  }
  const answer = async (yes: boolean) => {
    setBusy(true)
    setError('')
    try {
      await window.mousse.platformRequest.request('netEngine.access.answer', {
        node: device.node,
        request: ask.request,
        yes,
        // Somebody's device stays theirs, and they are raised.
        ...(yes && !device.access.here.person ? { whose: asSomebody(device.name, ask.level) } : {})
      })
      close()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
      read()
    }
  }
  return (
    <Modal open hideTitle className="access-ask-prompt" title={words.question(device.name)} onClose={close}>
      {/* Outside Settings: its spacing and controls, as in Devices. */}
      <div className="settings-scope">
        <AllowPrompt
          key={ask.request}
          approval={device}
          asked
          question={words.question(device.name)}
          busy={busy}
          line={words.line}
          onAnswer={(yes) => void answer(yes)}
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
