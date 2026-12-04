import { Globe } from '../../lib/icons'
import type { ThreadBrowserView as View } from '../../../shared/browser/threadView'
import { browserAddressUrl } from '../../../shared/browser/address'
import { threadBrowserKit, useThreadBrowser, useThreadBrowserStore } from '../../stores/threadBrowserStore'
import { WatchedBrowserPane, watchedBrowserStatus, type WatchedBrowserFullScreen, type WatchedBrowserHolding } from './WatchedBrowserPane'
import './threadBrowser.css'

/**
 * A thread agent's browser without a window, in that thread's Browser panel. While the agent has one
 * open, the panel shows one line for it (its state and View); View opens it over the panel's tabs, where
 * the person watches it and can use it, as in a bot's split view. Nothing streams until View.
 */

/** What the panel's line says of the browser, in a word or two. */
function rowStatus(view: View): string {
  if (view.asks !== undefined) return 'Asks for you'
  return watchedBrowserStatus(view, undefined, 'The agent', Date.now()).text
}

function hostOf(url: string | undefined): string {
  if (!url) return ''
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** The line in the panel while the thread's agent has a browser without a window open; nothing otherwise. */
export function ThreadBrowserRow({ threadId, active }: { threadId: string; active: boolean }) {
  const view = useThreadBrowser(threadId, !active)
  const paneOpen = useThreadBrowserStore((state) => state.pane === threadId)
  if (!view || paneOpen || !(view.open || view.stopped)) return null
  const status = view.open ? rowStatus(view) : 'Stopped'
  const site = view.tab?.title || hostOf(view.tab?.url)
  return <div className="thread-browser-row" role="region" aria-label="The agent's browser">
    <Globe size={13} aria-hidden />
    <span className="thread-browser-row-name" title={view.asks || site || undefined}>Agent's browser{status ? ` · ${status}` : ''}</span>
    <button type="button" title="Watch it here, and use it" onClick={() => useThreadBrowserStore.getState().openPane(threadId)}>View</button>
  </div>
}

/** The open view of the thread's browser, over the panel's tabs, until the person closes it. */
export function ThreadBrowserLayer({ threadId }: { threadId: string }) {
  const paneOpen = useThreadBrowserStore((state) => state.pane === threadId)
  const view = useThreadBrowserStore((state) => state.views[threadId])
  if (!paneOpen || !view) return null
  return <div className="thread-browser-layer">
    <ThreadBrowserPane threadId={threadId} view={view} label="The agent's browser" />
  </div>
}

/**
 * A thread agent's browser, watched and used as in its thread's panel: also a tab of a bot's Browser view, for a thread
 * the bot started (`BotSidePanel`). While the agent asks for the person (`asks`), the browser is theirs: the line says
 * what it asks, the page is theirs to use, and the agent has it again when they reply.
 */
export function ThreadBrowserPane({ threadId, view, label, fullScreen }: { threadId: string; view: View; label: string; fullScreen?: WatchedBrowserFullScreen }) {
  const asks = view.asks !== undefined
  const line = (holding: WatchedBrowserHolding): string | undefined => {
    if (holding === 'closed') return 'No browser is open for this thread.'
    if (holding === 'another-window' && asks) return view.asks ? `The agent asks for you: ${view.asks}` : 'The agent asks for you'
    return undefined
  }
  // One view per browser: switching to another thread's never carries this one's pending input, menu or zoom state over.
  return <WatchedBrowserPane key={threadId} kit={threadBrowserKit} browserKey={threadId} label={label} user="The agent" view={view}
    {...(fullScreen ? { fullScreen } : {})}
    closed={() => <p>No browser open</p>}
    addressUrl={browserAddressUrl}
    line={line}
    lineDetail={(holding) => holding === 'another-window' && asks ? `${view.asks ? `${view.asks.replace(/[.!?\s]+$/, '')}. ` : ''}Use the page; the agent has it again when you reply.` : undefined} />
}
