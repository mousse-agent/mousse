import { useEffect, useState, type RefObject } from 'react'
import type { InAppBrowserThumbnail } from '../../../shared/browser/inApp'
import { botHasNativeBrowser, botPreviewTab, botTabHolderLabel } from '../../lib/botNativeBrowser'
import { useAppStore } from '../../stores/appStore'
import { previewKey, usePanelTargetStore } from '../../stores/panelTargetStore'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { BOT_BROWSER_PREVIEW_WATCH, type BotBrowserView } from '../../../shared/bots/personal/browser'
import { botBrowserKit, useBotBrowserStore, useBotBrowserStream, useBotBrowserWatch, type BotBrowserStream } from '../../stores/botBrowserStore'
import { BrowserPreview } from '../browser/BrowserPreview'
import { WatchedBrowserPane, sinceText, useWatchedTakeOver, watchedBrowserStatus, type WatchedBrowserFullScreen, type WatchedBrowserStatus } from '../browser/WatchedBrowserPane'
import { botSetupBlock } from './botSetup'
import './botBrowser.css'

export { filesAskText } from '../browser/WatchedBrowserPane'
export { sinceText }

/** What the view says of the bot's browser: "Live" only while pictures can arrive. */
export function browserStatus(view: BotBrowserView, stream: BotBrowserStream | undefined, botName: string, now: number): WatchedBrowserStatus {
  return watchedBrowserStatus(view, stream, botName, now)
}

function pageAddress(url: string | undefined): URL | undefined {
  if (!url) return undefined
  try {
    const page = new URL(url)
    if (page.protocol === 'https:' || page.protocol === 'http:') return page
  } catch {
    return undefined
  }
}

// A dismissal is the bot's (its panel target's) on this desktop, whichever page the preview showed: it holds when the
// owner leaves the chat or the browser closes and opens again, until the bot's side panel opens and closes
// (panelTargetStore), or the owner shows the preview again.

/** The bot's side panel is open (any of its tabs): the preview gives way to it, and takes no pictures meanwhile. */
// Both are this window's profile's: another profile's panel or dismissal of the same bot never counts here.
const usePanelOpen = (botId: string) => {
  const profileId = useAppStore((s) => s.profileId)
  return usePanelTargetStore((s) => s.bot?.botId === botId && s.bot.profileId === profileId && s.bot.open)
}
const usePreviewDismissed = (botId: string) => {
  const profileId = useAppStore((s) => s.profileId)
  return usePanelTargetStore((s) => Boolean(s.previewDismissed[previewKey(profileId, botId)]))
}
/** Dismisses or shows the preview for the profile on screen now. */
const setPreviewDismissed = (botId: string, dismissed: boolean) => {
  const profileId = useAppStore.getState().profileId
  const store = usePanelTargetStore.getState()
  if (dismissed) store.dismissPreview(profileId, botId)
  else store.showPreview(profileId, botId)
}

const POSITION_KEY = 'mousse.botBrowserPreviewPosition'

/**
 * A thumbnail above the composer. A bot of this computer's shows one of its in-app tabs (`BotTabPreview`); any other
 * bot's, the pictures of its browser. Expand opens the same browser in the side panel.
 */
export function BotBrowserPreview({ bot, anchor }: {
  bot: BotSummary; anchor: RefObject<HTMLDivElement | null>
}) {
  const view = useBotBrowserStore((state) => state.views[bot.id])
  const profileId = useAppStore((state) => state.profileId)
  if (bot.homeThreadId && botHasNativeBrowser(bot, view, profileId)) return <BotTabPreview bot={bot} homeThreadId={bot.homeThreadId} />
  return <WatchedBotPreview bot={bot} anchor={anchor} />
}

/** How often the preview of a bot's tab asks for a new picture while it shows. */
const TAB_PICTURE_MS = 1_500

/**
 * The preview of a bot of this computer: the same tab list as its side panel (`botPreviewTab`), the tab in front when it
 * has a page. Its picture is the tab's own, taken now and then while it shows; Expand opens that very tab in the side
 * panel.
 */
function BotTabPreview({ bot, homeThreadId }: { bot: BotSummary; homeThreadId: string }) {
  const working = useBotBrowserStore((state) => Boolean(state.views[bot.id]?.open))
  const tab = useAppStore((state) => botPreviewTab(state.browserTabs, homeThreadId, state.browserActiveTabByThread[homeThreadId], working))
  const paneOpen = useBotBrowserStore((state) => state.pane === bot.id)
  const panelOpen = usePanelOpen(bot.id)
  const isDismissed = usePreviewDismissed(bot.id)
  const shown = Boolean(tab) && !paneOpen && !panelOpen
  // Pictures are taken only while the preview is on screen: not while the side panel covers it or it is dismissed.
  const picture = useTabPicture(tab && shown && !isDismissed ? tab.id : undefined)
  if (!tab) return null
  const page = pageAddress(tab.url)
  const pageKey = JSON.stringify([tab.id, tab.url])
  const view = {
    open: true,
    tabId: tab.id,
    tab: { url: tab.url, title: tab.title, pageKey },
    ...(picture ? { frame: { data: picture.data, mimeType: 'image/jpeg' as const, width: picture.width, height: picture.height, viewport: { width: picture.width, height: picture.height }, at: picture.at, pageKey: picture.pageKey === tab.url ? pageKey : picture.pageKey } } : {})
  }
  const owner = botTabHolderLabel(tab, bot.name)
  const status: WatchedBrowserStatus | undefined = shown ? { live: true, text: owner === 'You' ? 'You have this tab' : `${owner} has this tab` } : undefined
  return <BrowserPreview view={view} label={`${bot.name}'s browser`} title={tab.title && tab.title !== 'New tab' ? tab.title : page?.hostname || 'New tab'}
    {...(page ? { favicon: page.origin } : {})}
    status={status} dismissed={shown && isDismissed} positionKey={POSITION_KEY}
    onExpand={() => {
      // That very tab, in front of the side panel's browser.
      useAppStore.getState().setActiveBrowserTab(homeThreadId, tab.id)
      useBotBrowserStore.getState().openPane(bot.id)
    }}
    // Dismissing only hides the preview on this desktop: the page stays open, in the side panel's tab and for the bot.
    // Closing a page is the tab's Close alone.
    onDismiss={() => setPreviewDismissed(bot.id, true)}
    onShow={() => setPreviewDismissed(bot.id, false)} />
}

type TabPicture = InAppBrowserThumbnail & { at: number; pageKey: string; tabId: string }
/** The last picture of each bot tab, kept while the tab is out of sight (not drawn, so no new picture comes). */
const tabPictures = new Map<string, TabPicture>()

/**
 * A still picture of one of the window's bot tabs, taken again every `TAB_PICTURE_MS` while the window is on screen. A
 * tab out of sight gives none: the last one taken stays.
 */
function useTabPicture(tabId: string | undefined): (InAppBrowserThumbnail & { at: number; pageKey: string }) | undefined {
  const [picture, setPicture] = useState<TabPicture | undefined>(() => (tabId ? tabPictures.get(tabId) : undefined))
  useEffect(() => {
    const capture = window.mousse?.inAppBrowser?.captureTab
    if (!tabId || !capture) return
    let disposed = false
    // One capture at a time: the window showing again while one is under way waits for it.
    let busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const kept = tabPictures.get(tabId)
    if (kept) setPicture(kept)
    const take = async () => {
      if (busy || disposed) return
      busy = true
      try { await takeOnce() } finally { busy = false }
      // A window out of sight asks for none until it shows again.
      if (!disposed && document.visibilityState === 'visible') timer = setTimeout(() => void take(), TAB_PICTURE_MS)
    }
    const takeOnce = async () => {
      // A tab out of sight is not drawn: no picture is asked of it (the last one stays).
      const webview = document.querySelector(`webview[data-browser-tab-id="${CSS.escape(tabId)}"]`)
      const hidden = webview instanceof HTMLElement && webview.checkVisibility?.({ visibilityProperty: true }) === false
      if (document.visibilityState === 'visible' && !hidden) {
        const url = useAppStore.getState().browserTabs.find((tab) => tab.id === tabId)?.url ?? ''
        const taken = await capture(tabId).catch(() => null)
        if (!disposed && taken) {
          const next = { ...taken, at: Date.now(), pageKey: url, tabId }
          tabPictures.set(tabId, next)
          // Pictures of closed tabs go with them.
          const open = new Set(useAppStore.getState().browserTabs.map((tab) => tab.id))
          for (const id of tabPictures.keys()) if (!open.has(id)) tabPictures.delete(id)
          setPicture(next)
        }
      }
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || disposed) return
      if (timer) clearTimeout(timer)
      timer = undefined
      void take()
    }
    document.addEventListener('visibilitychange', onVisible)
    void take()
    return () => { disposed = true; if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [tabId])
  return picture && picture.tabId === tabId ? picture : undefined
}

/** The preview of a bot whose browser is watched as pictures: another computer's, or one working without a window. */
function WatchedBotPreview({ bot, anchor }: {
  bot: BotSummary; anchor: RefObject<HTMLDivElement | null>
}) {
  // The chat watches browser metadata. Only the preview re-renders for every frame and cursor move.
  const view = useBotBrowserStore((state) => state.views[bot.id])
  const page = pageAddress(view?.tab?.url)
  // The side panel's Browser view is open (a bot of this computer shows its in-app tabs there, any other its pictures).
  const browserPaneOpen = useBotBrowserStore((state) => state.pane === bot.id)
  const panelOpen = usePanelOpen(bot.id)
  const paneOpen = browserPaneOpen || panelOpen
  const dismissed = usePreviewDismissed(bot.id)
  // A tab not known yet still shows: a bot's in-app tab is known by its pictures, which come only once it is watched.
  // A known tab that shows no web page (a blank one) does not.
  const eligible = view?.open && !view.setup && !paneOpen && (view.tab === undefined || page !== undefined)
  // Watch the composer so pictures can recover without an empty preview on screen.
  useBotBrowserWatch(bot.id, anchor, eligible && !dismissed ? BOT_BROWSER_PREVIEW_WATCH : undefined)
  const stream = useBotBrowserStream(bot.id)
  const status = eligible && view.frame?.data && stream?.live ? browserStatus(view, stream, bot.name, Date.now()) : undefined
  // The take-over toggle, as in the side panel: none where this computer can only watch the bot's browser. On screen
  // with it, the preview is a view of the browser: a hold taken here goes back when it leaves.
  const blocked = botSetupBlock(bot)
  const { toggle } = useWatchedTakeOver(botBrowserKit, bot.id, view, blocked)
  const toggleShown = Boolean(status?.live) && !dismissed && toggle !== undefined
  useEffect(() => toggleShown ? useBotBrowserStore.getState().viewShown(bot.id) : undefined, [toggleShown, bot.id])
  // Kept mounted while ineligible, so a page change keeps its last shape. Another computer's bot browses there:
  // this computer never asks that page for its icon.
  return <BrowserPreview view={view} label={`${bot.name}'s browser`} title={view?.tab?.title || page?.hostname || ''}
    {...(page && !bot.lives ? { favicon: page.origin } : {})}
    status={status} dismissed={Boolean(eligible && dismissed)} positionKey={POSITION_KEY}
    {...(toggle ? { takeOver: { ...toggle, user: bot.name } } : {})}
    onExpand={() => useBotBrowserStore.getState().openPane(bot.id)}
    // Dismissing only hides the preview on this desktop: the page stays open, in the side panel's tab and for the bot.
    // Closing a page is the tab's Close alone.
    onDismiss={() => setPreviewDismissed(bot.id, true)}
    onShow={() => setPreviewDismissed(bot.id, false)} />
}

/**
 * The bot's browser in its side panel (the general `WatchedBrowserPane`), or full screen over the centre pane. The
 * owner watches; using the page takes it for this window (the bot's actions wait), and everything they do then reaches
 * the page in order, each input answered. It goes back when they message the bot, close the view, or hand it back with
 * the take-over toggle in its bar.
 * A closed browser can be opened again here, under the owner's control.
 */
export function BotBrowserPane({ bot, view, fullScreen }: { bot: BotSummary; view: BotBrowserView; fullScreen?: WatchedBrowserFullScreen }) {
  const busy = useBotBrowserStore((state) => state.busy)
  const open = (url: string | undefined) => void useBotBrowserStore.getState().open(bot.id, url)
  // A bot of another computer is watched at Use; taking it over and opening it need Full there, while it is reached.
  const blocked = botSetupBlock(bot)
  // One view per browser: another bot's never inherits this one's pending input or menu.
  return <WatchedBrowserPane key={bot.id} kit={botBrowserKit} browserKey={bot.id} label={`${bot.name}'s browser`} user={bot.name} view={view} open={open}
    {...(fullScreen ? { fullScreen } : {})}
    {...(blocked ? { blocked } : {})}
    {...(bot.lives ? { remote: true } : {})}
    closed={(typed) => <>
      <p>{view.stopped ? 'The browser stopped.' : `${bot.name}'s browser is closed.`}</p>
      <button type="button" disabled={busy || Boolean(blocked)} title={blocked} onClick={() => open(/^https?:\/\//i.test(typed) ? typed : undefined)}>Open it</button>
    </>}
    line={(holding) => view.background ?? (holding === 'closed' ? `Only ${bot.name} uses this browser. Open it to sign in to a site for it.` : undefined)} />
}
