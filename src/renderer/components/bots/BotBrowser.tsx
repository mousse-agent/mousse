import { useState, type RefObject } from 'react'
import { Globe, Maximize, X } from '../../lib/icons'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { BOT_BROWSER_PREVIEW_WATCH, type BotBrowserView } from '../../../shared/bots/personal/browser'
import { botBrowserKit, useBotBrowserStore, useBotBrowserStream, useBotBrowserWatch, type BotBrowserStream } from '../../stores/botBrowserStore'
import { WatchedBrowserFrame } from '../browser/WatchedBrowserFrame'
import { WatchedBrowserPane, sinceText, watchedBrowserStatus, type WatchedBrowserFullScreen, type WatchedBrowserStatus } from '../browser/WatchedBrowserPane'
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

// Keep dismissal when the owner leaves the chat, until the browser closes.
const dismissedBrowsers = new Set<string>()
useBotBrowserStore.subscribe(({ views }) => {
  for (const botId of dismissedBrowsers) {
    if (!views[botId]?.open) dismissedBrowsers.delete(botId)
  }
})

function PageIcon({ origin }: { origin: string }) {
  const [failed, setFailed] = useState(false)
  return failed ? <Globe size={12} aria-hidden /> : <img className="bot-browser-favicon" alt=""
    src={`${origin}/favicon.ico`} crossOrigin="anonymous" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
}

/** A thumbnail above the composer. Expand opens the same browser in the side panel. */
export function BotBrowserPreview({ bot, anchor }: {
  bot: BotSummary; anchor: RefObject<HTMLDivElement | null>
}) {
  // The chat watches browser metadata. Only the preview re-renders for every frame and cursor move.
  const view = useBotBrowserStore((state) => state.views[bot.id])
  const page = pageAddress(view?.tab?.url)
  const paneOpen = useBotBrowserStore((state) => state.pane === bot.id)
  const [dismissed, setDismissed] = useState(() => dismissedBrowsers.has(bot.id))
  const eligible = page && view?.open && !view.windowed && !view.setup && !paneOpen
  // Watch the composer so pictures can recover without an empty preview on screen.
  useBotBrowserWatch(bot.id, anchor, eligible && !dismissed ? BOT_BROWSER_PREVIEW_WATCH : undefined)
  const stream = useBotBrowserStream(bot.id)
  if (!eligible) return null
  if (dismissed) return <button type="button" className="bot-browser-chip" aria-label="Show browser preview" onClick={() => {
    dismissedBrowsers.delete(bot.id)
    setDismissed(false)
  }}><Globe size={12} aria-hidden />Browser</button>
  if (!view.frame?.data || !stream?.live) return null

  const label = `${bot.name}'s browser`
  const title = view.tab?.title || page.hostname
  const status = browserStatus(view, stream, bot.name, Date.now())
  if (!status.live) return null
  return <figure className="bot-browser-preview" aria-label={label}>
    <figcaption>
      {bot.lives ? <Globe size={12} aria-hidden /> : <PageIcon key={page.origin} origin={page.origin} />}
      <span className="bot-browser-title" title={title}>{title}</span>
      <span className={`bot-browser-dot${status.attention ? '' : ' is-live'}`} role="img"
        aria-label={status.text} title={status.detail ?? status.text} />
      <button type="button" className="browser-toolbar-btn" aria-label={`Expand ${label}`} title="Expand"
        onClick={() => useBotBrowserStore.getState().openPane(bot.id)}><Maximize size={13} /></button>
      <button type="button" className="browser-toolbar-btn" aria-label="Dismiss browser preview" title="Dismiss" onClick={() => {
        dismissedBrowsers.add(bot.id)
        setDismissed(true)
      }}><X size={14} /></button>
    </figcaption>
    <WatchedBrowserFrame label={label} view={view} />
  </figure>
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
    line={(holding) => holding === 'closed' ? `Only ${bot.name} uses this browser. Open it to sign in to a site for it.` : undefined} />
}
