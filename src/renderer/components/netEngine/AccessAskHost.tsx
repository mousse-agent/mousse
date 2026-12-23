import { useState } from 'react'
import { accessPreset, type AccessPresetFields } from '../../../shared/net/accessPresets'
import { errorText } from '../devices/useDaemonCall'
import { Modal } from '../ui/Modal'
import { AllowPrompt } from './AllowPrompt'
import { asksForWords } from './page/accessWords'
import { useEngineStatus } from './useEngineStatus'
import '../../styles/settings.css'
import '../../styles/devices.css'
import './engine.css'

/**
 * Another computer of this owner asks for a level here: the Allow prompt, with that level picked first,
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
  const close = () => {
    setError('')
    setSetAside((list) => [...list, ask.request])
  }
  const answer = async (yes: boolean, access?: AccessPresetFields) => {
    setBusy(true)
    setError('')
    try {
      await window.mousse.platformRequest.request('netEngine.access.answer', {
        node: device.node,
        request: ask.request,
        yes,
        ...(yes ? { access } : {})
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
    <Modal open hideTitle className="access-ask-prompt" title={asksForWords(ask.level, device.access.here.level).question(device.name)} onClose={close}>
      {/* Outside Settings: its spacing and controls, as in Devices. */}
      <div className="settings-scope">
        <AllowPrompt
          key={ask.request}
          approval={device}
          first={accessPreset(ask.level).fields}
          question={asksForWords(ask.level, device.access.here.level).question(device.name)}
          busy={busy}
          line={asksForWords(ask.level, device.access.here.level).line}
          onAnswer={(yes, access) => void answer(yes, access)}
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
