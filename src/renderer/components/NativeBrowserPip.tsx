import { useEffect, useState } from 'react'
import { nativeTabLabel, type NativeBrowserTab } from '../../shared/nativeBrowser'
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
import { NativeTabAskBar, NativeTabControlButton } from './NativeBrowserPanel'
import './nativeBrowserPanel.css'

/** The preview's width (`.native-browser-pip`), in the window's CSS pixels. */
const WIDTH = 320
/** From one picture to the next while the page changes. It doubles while the page stands still, up to the limits below. */
const GAP_MS = 300
const STILL_MS = 1000
/** With no agent at work in the tab. Main counts a tab as previewed for longer than this (`PREVIEWED_MS`). */
const IDLE_MS = 3000

/** Pictures of `tab` as it changes, one at a time, while the window is seen. Undefined until its first one. */
function usePictures(threadId: string | null, tab: NativeBrowserTab | null, worked: boolean): string | undefined {
  const [picture, setPicture] = useState<{ tabId: string; src: string }>()
  const tabId = tab?.id
  useEffect(() => {
    const browser = window.mousse?.nativeBrowser
    if (!browser || !threadId || !tabId) return
    let over = false
    let timer: ReturnType<typeof setTimeout>
    let gap = GAP_MS
    let last: string | undefined
    const next = async () => {
      if (document.visibilityState !== 'hidden') {
        const src = await browser.preview(threadId, tabId, Math.ceil(WIDTH * window.devicePixelRatio)).catch(() => null)
        if (over) return
        if (src && src === last) gap = Math.min(gap * 2, worked ? STILL_MS : IDLE_MS)
        else gap = GAP_MS
        if (src) {
          last = src
          setPicture((shown) => (shown?.tabId === tabId && shown.src === src ? shown : { tabId, src }))
        }
      }
      timer = setTimeout(() => void next(), gap)
    }
    void next()
    return () => {
      over = true
      clearTimeout(timer)
    }
    // Another page, or one that finished loading, is shown at once.
  }, [threadId, tabId, worked, tab?.url, tab?.title, tab?.loading])
  return picture?.tabId === tabId ? picture?.src : undefined
}

/**
 * Floating preview of the browser while the side panel is collapsed: the whole page, small. It only shows pictures, so the
 * page itself keeps its size and place, whoever works in it. Follows the active agent target when set, else the selected tab.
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
  const isAgentTarget = resolved?.isAgentTarget ?? false

  const eligible = Boolean(profileId && threadId && !panelOpen && !panelClosing && !blocked && !dismissed && tab)
  const control = tab ? state?.controls?.[tab.id] : undefined
  const picture = usePictures(eligible ? threadId : null, tab, control?.holder === 'agent')

  if (!eligible || !tab || !threadId || !profileId) return null

  const label = nativeTabLabel(tab)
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
      {/* The button above does the same, by name and from the keyboard. */}
      <button type="button" className="native-browser-pip-page" title="Open in panel" tabIndex={-1} aria-hidden="true" onClick={reopen}>
        {picture && <img src={picture} alt="" draggable={false} />}
      </button>
    </aside>
  )
}
