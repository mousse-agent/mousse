import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { usePeople } from '../../lib/people'
import { Modal } from '../ui/Modal'
import { AskBox, askTitle } from './page/Ask'
import { deviceAsks } from './page/asks'
import { useEngineStatus } from './useEngineStatus'
import '../../styles/settings.css'
import '../../styles/devices.css'
import './engine.css'

/** Settings, Devices is on screen: it asks there, so no window comes over it. */
const useAsksOnPage = create(() => ({ on: false }))
export const useAskOnPage = (): void =>
  useEffect(() => {
    useAsksOnPage.setState({ on: true })
    return () => useAsksOnPage.setState({ on: false })
  }, [])

/**
 * A phone on the owner's Mousse ID that waits for a yes, or somebody who asks for more here: the same question as in
 * Settings, Devices, wherever else this window is. Closed without an answer it is set aside in this window only.
 */
export function AskHost() {
  const { status, read } = useEngineStatus()
  const onPage = useAsksOnPage((state) => state.on)
  const [aside, setAside] = useState<readonly string[]>([])
  const opened = new Map((status?.approvals ?? []).map((item) => [item.request, 'opened' in item ? item.opened : undefined]))
  // Allow… in Devices opens a phone's again.
  const keyOf = (request: string) => `${request}@${opened.get(request) ?? 0}`
  const ask = deviceAsks(status).find((item) => (item.kind === 'access' || (item.kind === 'account' && opened.has(item.request))) && !aside.includes(keyOf(item.request)))
  const { people } = usePeople(undefined, !!ask && !onPage)
  if (!ask || onPage || !people) return null
  const close = () => setAside((list) => [...list, keyOf(ask.request)])
  return (
    <Modal open hideTitle className="access-ask-prompt" title={askTitle(ask, people)} onClose={close}>
      {/* Outside Settings: its spacing and controls, as in Devices. */}
      <div className="settings-scope">
        <AskBox key={ask.request} ask={ask} people={people} status={status} onDone={read} />
      </div>
    </Modal>
  )
}
