import { useEffect, useRef, useState } from 'react'
import type { ExtensionPanelOwnerKind } from '../../../shared/extensions/types'
import { readAppletAppearance, subscribeAppletAppearance } from '../applets/appearance'
import { AppletConversationInput } from '../applets/AppletCard'
import { errorMessage } from '../../lib/errorText'
import { useExtensionsStore } from '../../stores/extensionsStore'
import './extensionPanels.css'

export interface ExtensionPanelViewProps {
  sessionKey: string
  extensionId: string
  panelId: string
  ownerKind: ExtensionPanelOwnerKind
  ownerId: string
  /** False while another tab is in front: main may then let the guest sleep, or give its slot to another panel. */
  visible: boolean
  /** A thread of another computer: its panels run there, not in this window. */
  isRemote?: boolean
  /** Text the panel offered and the person chose to add to the conversation's draft. */
  onConversationInput?: (text: string) => void
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'ready'; mountId: string; src: string }
  | { kind: 'stopped'; message: string }

/** A conversation-input offer is cut to this, as an applet's is. */
const INPUT_MAX = 8000

/**
 * One extension panel in a side panel (a thread's or a bot's). Main leases a guest for this owner and returns the one
 * address its `<webview>` may load, once; main gives the guest its own sandboxed partition and preload, so the page
 * sets neither. The guest follows the window's visibility and theme, and is let go when this unmounts. A guest that
 * failed, was turned off or gave its slot to another shows one line and Reload panel.
 */
export function ExtensionPanelView({ sessionKey, extensionId, panelId, ownerKind, ownerId, visible, isRemote = false, onConversationInput }: ExtensionPanelViewProps) {
  const [state, setState] = useState<PanelState>({ kind: 'loading' })
  const [restart, setRestart] = useState(0)
  const [offer, setOffer] = useState<string | null>(null)
  /** A new daemon connection: the old guest's lease ended with the old one, so this attaches again. */
  const connectionEpoch = useExtensionsStore((s) => s.connectionEpoch)
  const mountRef = useRef<string | null>(null)
  /** What main last heard about this guest's visibility. */
  const shown = useRef<boolean | null>(null)
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const inputRef = useRef(onConversationInput)
  inputRef.current = onConversationInput

  useEffect(() => {
    if (isRemote) return
    const api = window.mousse.extensions
    let disposed = false
    setState({ kind: 'loading' })
    setOffer(null)
    const stop = (message: string) => {
      mountRef.current = null
      if (!disposed) setState({ kind: 'stopped', message })
    }
    const offRuntime = api.onPanelRuntime((event) => {
      if (event.mountId !== mountRef.current) return
      if (event.type === 'conversation-input') {
        if (typeof event.text === 'string' && event.text) setOffer(event.text.slice(0, INPUT_MAX))
        return
      }
      if (event.type === 'error') return stop(event.message || 'The panel stopped.')
      // The daemon connection that leased the guest ended: wait for it, then attach again (`connectionEpoch`).
      if (event.reason === 'reconnected') {
        mountRef.current = null
        if (!disposed) setState({ kind: 'loading' })
        return
      }
      // Released: its slot went to a panel on screen, or the extension was turned off or updated.
      if (event.reason === 'evicted') return stop('This panel was closed to make room for another.')
      if (event.reason === 'crashed') return stop('The panel stopped.')
      stop('This panel is closed.')
    })
    const offAppearance = subscribeAppletAppearance((appearance) => {
      const mountId = mountRef.current
      if (mountId) void api.panel.appearance({ mountId, appearance }).catch(() => {})
    })
    void (async () => {
      try {
        const startVisible = visibleRef.current
        const result = await api.panel.attach({ extensionId, panelId, ownerKind, ownerId, visible: startVisible, appearance: readAppletAppearance() })
        if ('busy' in result && result.busy) {
          if (!disposed) setState({ kind: 'stopped', message: 'Too many panels are open. Close one, then reload this one.' })
          return
        }
        if (!('mountId' in result)) return
        if (disposed) {
          void api.panel.detach({ mountId: result.mountId }).catch(() => {})
          return
        }
        mountRef.current = result.mountId
        shown.current = startVisible
        setState({ kind: 'ready', mountId: result.mountId, src: result.src })
      } catch (cause) {
        if (!disposed) setState({ kind: 'stopped', message: errorMessage(cause) ?? 'The panel could not open.' })
      }
    })()
    return () => {
      disposed = true
      offRuntime()
      offAppearance()
      const mountId = mountRef.current
      mountRef.current = null
      if (mountId) void api.panel.detach({ mountId }).catch(() => {})
    }
  }, [sessionKey, extensionId, panelId, ownerKind, ownerId, isRemote, restart, connectionEpoch])

  const mountId = state.kind === 'ready' ? state.mountId : null
  useEffect(() => {
    // The attach already said how it starts; only a change is news.
    if (!mountId || shown.current === visible) return
    shown.current = visible
    void window.mousse.extensions.panel.visible({ mountId, visible }).catch(() => {})
  }, [mountId, visible])

  if (isRemote) return <div className="extension-panel"><p className="extension-panel-note">Extension panels run on the thread's computer.</p></div>

  return (
    <div className="extension-panel" data-session={sessionKey}>
      {state.kind === 'stopped' ? (
        <div className="extension-panel-stopped" role="status">
          <p className="extension-panel-note">{state.message}</p>
          <button type="button" className="settings-btn" onClick={() => setRestart((value) => value + 1)}>Reload panel</button>
        </div>
      ) : (
        <div className="extension-panel-stage">
          {/* A new address is a new guest: keyed, never a navigation of the old one. */}
          {state.kind === 'ready' && <webview key={state.src} src={state.src} className="extension-panel-webview" />}
        </div>
      )}
      {offer && (
        <AppletConversationInput
          text={offer}
          onAdd={() => { inputRef.current?.(offer); setOffer(null) }}
          onDismiss={() => setOffer(null)}
        />
      )}
    </div>
  )
}
