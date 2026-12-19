import { useEffect, useRef, useState } from 'react'
import { nativeTabLabel } from '../../shared/nativeBrowser'
import { Globe, PanelRightOpen, X } from '../lib/icons'
import { useAppStore } from '../stores/appStore'
import {
  dismissThreadPip,
  nativeBrowserTargetKey,
  noteThreadPanelState,
  resolveNativePipTab,
  selectNativeTab,
  useBrowserThread,
  useNativeBrowserStore,
  useNativeBrowserTabs
} from '../stores/nativeBrowserStore'
import { previewKey, usePanelTargetStore, type BotPanelBinding } from '../stores/panelTargetStore'
import { NativeTabAskBar, NativeTabControlButton, useCovered } from './NativeBrowserPanel'
import './nativeBrowserPanel.css'

/**
 * Floating native browser preview when the right panel is collapsed.
 * Reuses the same `WebContentsView` via mount `'pip'` — zero capture or streaming.
 * Follows the active agent target when set, else the selected tab.
 */
export function NativeBrowserPip({
  panelOpen,
  panelClosing,
  blocked,
  threadAvailable,
  botTarget
}: {
  panelOpen: boolean
  panelClosing: boolean
  blocked: boolean
  threadAvailable: boolean
  botTarget: BotPanelBinding | null
}) {
  const appProfileId = useAppStore((s) => s.profileId)
  const browserThread = useBrowserThread()
  const profileId = botTarget ? botTarget.profileId : appProfileId
  const baseThread = botTarget
    ? (!botTarget.remote && botTarget.homeThreadId ? botTarget.homeThreadId : null)
    : (threadAvailable ? browserThread : null)

  const base = useNativeBrowserTabs(baseThread)
  const target = base?.profileId === profileId ? base?.agentTarget : undefined
  const threadId = target?.threadId ?? baseThread
  const other = useNativeBrowserTabs(threadId !== baseThread ? threadId : null)
  const state = threadId === baseThread ? base : other

  // Track thread panel open -> closed cycles to clear thread PiP dismissal (bots do this in panelTargetStore.bind).
  useEffect(() => {
    if (!botTarget && profileId && threadId) noteThreadPanelState(profileId, threadId, panelOpen)
  }, [botTarget, profileId, threadId, panelOpen])

  const pipDismissed = useNativeBrowserStore((s) => s.pipDismissed)
  const previewDismissed = usePanelTargetStore((s) => s.previewDismissed)
  const botBrowserOpener = useNativeBrowserStore((s) => s.botBrowserOpener)

  const dismissed = botTarget
    ? Boolean(previewDismissed[previewKey(botTarget.profileId, botTarget.botId)])
    : Boolean(profileId && threadId && pipDismissed[nativeBrowserTargetKey(profileId, threadId)])

  const resolved = threadId ? resolveNativePipTab(state, target?.tabId) : null
  const tab = resolved?.tab ?? null
  const tabId = tab?.id
  const isAgentTarget = resolved?.isAgentTarget ?? false

  const eligible = Boolean(profileId && threadId && !panelOpen && !panelClosing && !blocked && !dismissed && tab)
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null)
  const covered = useCovered(viewport, eligible)
  const placed = eligible && !covered && Boolean(tabId)

  const didPlace = useRef(false)
  useEffect(() => {
    const browser = window.mousse?.nativeBrowser
    if (!browser) return
    if (!placed || !viewport || !threadId) {
      if (didPlace.current) {
        didPlace.current = false
        void browser.place({ clear: 'pip' }).catch(() => {})
      }
      return
    }
    const send = () => {
      const { x, y, width, height } = viewport.getBoundingClientRect()
      if (width < 1 || height < 1) {
        if (didPlace.current) {
          didPlace.current = false
          void browser.place({ clear: 'pip' }).catch(() => {})
        }
        return
      }
      didPlace.current = true
      void browser.place({
        threadId,
        kind: 'pip',
        ...(isAgentTarget && tabId ? { tabId } : {}),
        bounds: { x: Math.max(0, x), y: Math.max(0, y), width, height }
      }).catch(() => {})
    }
    send()
    const observer = new ResizeObserver(send)
    observer.observe(viewport)
    observer.observe(document.documentElement)
    window.addEventListener('resize', send)
    document.addEventListener('transitionend', send, true)
    document.addEventListener('animationend', send, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', send)
      document.removeEventListener('transitionend', send, true)
      document.removeEventListener('animationend', send, true)
    }
  }, [placed, viewport, threadId, tabId, isAgentTarget])

  useEffect(() => () => {
    if (!didPlace.current) return
    didPlace.current = false
    void window.mousse?.nativeBrowser?.place({ clear: 'pip' }).catch(() => {})
  }, [])

  if (!eligible || !tab || !threadId || !profileId) return null

  const label = nativeTabLabel(tab)
  const control = state?.controls?.[tab.id]
  const reopen = () => {
    if (isAgentTarget) void selectNativeTab(threadId, tab.id).catch(() => {})
    if (botTarget) {
      if (botBrowserOpener?.profileId === botTarget.profileId && botBrowserOpener.botId === botTarget.botId) {
        botBrowserOpener.open(threadId)
      }
      return
    }
    const store = useAppStore.getState()
    store.setMainView('browser')
    store.setMainAreaOpen(true)
  }
  const dismiss = () => {
    if (botTarget) usePanelTargetStore.getState().dismissPreview(botTarget.profileId, botTarget.botId)
    else dismissThreadPip(profileId, threadId)
  }

  return (
    <aside className="native-browser-pip" aria-label={`Browser preview: ${label}`}>
      <div className="native-browser-pip-header">
        <Globe size={13} aria-hidden="true" className="native-browser-pip-icon" />
        <span className="native-browser-pip-title" title={tab.url || label}>{label}</span>
        <div className="native-browser-pip-actions">
          {control && <NativeTabControlButton threadId={threadId} tabId={tab.id} control={control} className="native-browser-pip-control" />}
          <button
            type="button"
            className="native-browser-pip-btn"
            title="Open in panel"
            aria-label="Open in panel"
            onClick={reopen}
          >
            <PanelRightOpen size={14} />
          </button>
          <button
            type="button"
            className="native-browser-pip-btn"
            title="Dismiss preview"
            aria-label="Dismiss preview"
            onClick={dismiss}
          >
            <X size={14} />
          </button>
        </div>
      </div>
      {control && <NativeTabAskBar threadId={threadId} tabId={tab.id} control={control} compact />}
      <div ref={setViewport} className="native-browser-pip-viewport" />
    </aside>
  )
}
