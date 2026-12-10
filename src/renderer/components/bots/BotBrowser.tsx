import { useState, type RefObject } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { BOT_BROWSER_PREVIEW_WATCH, type BotBrowserView } from '../../../shared/bots/personal/browser'
import { botBrowserKit, useBotBrowserStore, useBotBrowserStream, useBotBrowserWatch, type BotBrowserStream } from '../../stores/botBrowserStore'
import { BrowserPreview } from '../browser/BrowserPreview'
import { WatchedBrowserPane, sinceText, watchedBrowserStatus, type WatchedBrowserFullScreen, type WatchedBrowserStatus } from '../browser/WatchedBrowserPane'
import { botSetupBlock } from './botSetup'
import { useAppStore } from '../../stores/appStore'
import { botHasNativeBrowser, openBotBrowserPanel } from '../../lib/botNativeBrowser'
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

// Keep dismissal when the owner leaves the chat, until the browser closes.
const dismissedBrowsers = new Set<string>()
useBotBrowserStore.subscribe(({ views }) => {
  for (const botId of dismissedBrowsers) {
    if (!views[botId]?.open) dismissedBrowsers.delete(botId)
  }
})

const POSITION_KEY = 'mousse.botBrowserPreviewPosition'

/** A thumbnail above the composer. Expand opens the same browser in the side panel. */
export function BotBrowserPreview({ bot, anchor }: {
  bot: BotSummary; anchor: RefObject<HTMLDivElement | null>
}) {
  // The chat watches browser metadata. Only the preview re-renders for every frame and cursor move.
  const view = useBotBrowserStore((state) => state.views[bot.id])
  const page = pageAddress(view?.tab?.url)
  const watchedPaneOpen = useBotBrowserStore((state) => state.pane === bot.id)
  // A bot of this computer browses in in-app tabs: Expand shows them in the Browser panel (`openBotBrowserPanel`).
  const profileId = useAppStore((state) => state.profileId)
  const native = botHasNativeBrowser(bot, view, profileId)
  const nativeOpen = useAppStore((state) => state.botBrowserPanel?.botId === bot.id)
  const paneOpen = watchedPaneOpen || (native && nativeOpen)
  const [dismissed, setDismissed] = useState(() => dismissedBrowsers.has(bot.id))
  const eligible = page && view?.open && !view.windowed && !view.setup && !paneOpen
  // Watch the composer so pictures can recover without an empty preview on screen.
  useBotBrowserWatch(bot.id, anchor, eligible && !dismissed ? BOT_BROWSER_PREVIEW_WATCH : undefined)
  const stream = useBotBrowserStream(bot.id)
  const status = eligible && view.frame?.data && stream?.live ? browserStatus(view, stream, bot.name, Date.now()) : undefined
  // Kept mounted while ineligible, so a page change keeps its last shape. Another computer's bot browses there:
  // this computer never asks that page for its icon.
  return <BrowserPreview view={view} label={`${bot.name}'s browser`} title={view?.tab?.title || page?.hostname || ''}
    {...(page && !bot.lives ? { favicon: page.origin } : {})}
    status={status} dismissed={Boolean(eligible && dismissed)} positionKey={POSITION_KEY}
    onExpand={() => native ? openBotBrowserPanel(bot) : useBotBrowserStore.getState().openPane(bot.id)}
    onDismiss={() => {
      dismissedBrowsers.add(bot.id)
      setDismissed(true)
    }}
    onShow={() => {
      dismissedBrowsers.delete(bot.id)
      setDismissed(false)
    }} />
}

/**
 * The bot's browser in its side panel (the general `WatchedBrowserPane`), or full screen over the centre pane. The
 * owner watches; using the page takes it for this window (the bot's actions wait), and everything they do then reaches
 * the page in order, each input answered. It goes back when they message the bot, close the view, or press Give back.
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
