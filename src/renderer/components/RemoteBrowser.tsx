import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent, type WheelEvent } from 'react'
import {
  BROWSER_HOST_INPUT_KEYS, BROWSER_HOST_MAX_INPUT_TEXT_LENGTH, BROWSER_HOST_MAX_WHEEL_DELTA, type BrowserHostInputKey
} from '../../shared/browserHostTransport'
import type { BrowserTarget, BrowserViewState, RemoteBrowserAction, RemoteBrowserNews, RemoteBrowserPicture, ViewInput, ViewTab } from '../../shared/browserView'
import { RefreshCw, X } from '../lib/icons'
import { NUDGE_MS } from '../stores/nativeBrowserStore'
import './remoteBrowser.css'

/** Longest wait for an <img> to decode before asking for the next picture anyway. */
const SHOW_TIMEOUT_MS = 5000
const MAX_RETRY_MS = 15_000

const KEY_LABELS: Record<BrowserHostInputKey, string> = {
  Enter: 'Enter',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Escape: 'Esc',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Delete: 'Delete'
}

/** This computer's service on a browser of another one: news of it, and one thing done in it. */
export interface RemoteBrowserTransport {
  view(on: BrowserTarget, since: number): Promise<RemoteBrowserNews>
  control(on: BrowserTarget, action: RemoteBrowserAction): Promise<unknown>
}

const service: RemoteBrowserTransport = {
  view: (on, since) => window.mousse.platformRequest.request<RemoteBrowserNews>('browser.remote.view', { ...on, since }),
  control: (on, action) => window.mousse.platformRequest.request('browser.remote.control', { ...on, ...action })
}

interface Picture extends Omit<RemoteBrowserPicture, 'data'> {
  src: string
}

interface ViewState {
  status: 'loading' | 'live' | 'retrying' | 'unsupported' | 'denied' | 'gone'
  browser?: BrowserViewState
  chosen?: string
  picture?: Picture
  message?: string
}

const START: ViewState = { status: 'loading' }

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '')
const messageOf = (error: unknown, fallback: string): string => {
  const msg = (error as { message?: unknown } | null)?.message
  return typeof msg === 'string' && msg ? msg : fallback
}

/** What a refusal means for the panel; any other failure is tried again. */
const REFUSED: Record<string, ViewState['status']> = {
  computer_outdated: 'unsupported', computer_forbidden: 'denied', forbidden: 'denied', stream_unknown: 'gone'
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'))
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  return visible
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n))
const clampDelta = (n: number) => Math.max(-BROWSER_HOST_MAX_WHEEL_DELTA, Math.min(BROWSER_HOST_MAX_WHEEL_DELTA, Math.round(n))) || 0

export function normalizedPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number }
): { x: number; y: number } | undefined {
  if (rect.width <= 0 || rect.height <= 0) return undefined
  return {
    x: clamp01((clientX - rect.left) / rect.width),
    y: clamp01((clientY - rect.top) / rect.height)
  }
}

/** A tab as its chip names it. */
function tabLabel(tab: ViewTab): string {
  if (tab.title && tab.title !== tab.url) return tab.title
  try {
    return new URL(tab.url).hostname || 'New tab'
  } catch {
    return 'New tab'
  }
}

/**
 * Watches a browser of another computer while its panel shows, and does there what the person asks. Who has control is
 * what that computer says; an action goes once, and one that failed is never sent again by itself.
 */
export function useRemoteBrowser(on: BrowserTarget, active: boolean, transport: RemoteBrowserTransport = service) {
  const [state, setState] = useState<ViewState>(START)
  /** The picture on screen, which an input at a point of it names. */
  const [shown, setShown] = useState<{ n: number; tabId: string } | undefined>(undefined)
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [asked, setAsked] = useState(0)

  const pageVisible = usePageVisible()
  const run = active && pageVisible
  const key = JSON.stringify(on)
  const latest = useRef({ on, transport })
  latest.current = { on, transport }
  const decoded = useRef<(() => void) | undefined>(undefined)
  /** The picture the <img> loaded last: the same one sent again loads nothing. */
  const loadedSrc = useRef<string | undefined>(undefined)
  const busy = useRef(false)

  // Another browser, or a panel out of sight: nothing of what it showed stays.
  useEffect(() => {
    setState(START)
    setShown(undefined)
    loadedSrc.current = undefined
    setNotice(undefined)
  }, [key, run])

  useEffect(() => {
    if (!run) return
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      let since = 0
      let failures = 0
      while (!signal.aborted) {
        try {
          const news = await latest.current.transport.view(latest.current.on, since)
          if (signal.aborted) return
          failures = 0
          since = news.at
          const { browser, chosen } = news
          if (!browser) continue
          let picture: Picture | undefined
          if (news.picture) {
            const { data, ...meta } = news.picture
            picture = { ...meta, src: `data:${meta.mimeType};base64,${data}` }
          }
          const same = picture !== undefined && picture.src === loadedSrc.current
          if (picture && same) setShown({ n: picture.n, tabId: picture.tabId })
          const drawn = picture && !same && new Promise<void>((resolve) => { decoded.current = resolve })
          setState((before) => ({ status: 'live', browser, ...(chosen ? { chosen } : {}), ...(picture ?? before.picture ? { picture: picture ?? before.picture } : {}) }))
          if (drawn) await Promise.race([drawn, wait(SHOW_TIMEOUT_MS, signal)])
        } catch (error) {
          if (signal.aborted) return
          const refused = REFUSED[codeOf(error)]
          if (refused) {
            setState({ status: refused, message: messageOf(error, 'This device may not view this browser.') })
            if (refused !== 'gone') return
          } else setState((before) => ({ ...before, status: 'retrying', message: messageOf(error, 'Connection lost. Reconnecting…') }))
          failures += 1
          await wait(Math.min(1000 * 2 ** (failures - 1), MAX_RETRY_MS), signal)
        }
      }
    })()
    return () => {
      controller.abort()
      decoded.current = undefined
    }
  }, [run, key, asked])

  const { browser } = state
  // A picture of another tab than the browser is on now says nothing of this one.
  const picture = state.picture?.tabId === browser?.tabId ? state.picture : undefined
  const inControl = browser?.holder === 'this-view'
  const ready = run && state.status === 'live' && inControl && !sending && !!picture && shown?.tabId === picture.tabId

  const pictureShown = useCallback((loaded: boolean) => {
    if (loaded && picture) setShown({ n: picture.n, tabId: picture.tabId })
    loadedSrc.current = loaded ? picture?.src : undefined
    decoded.current?.()
    decoded.current = undefined
  }, [picture])

  const refresh = useCallback(() => {
    setNotice(undefined)
    setState((before) => (before.browser ? before : START))
    setAsked((n) => n + 1)
  }, [])

  const control = useCallback(async (action: RemoteBrowserAction) => {
    if (busy.current) return
    busy.current = true
    setSending(true)
    setNotice(undefined)
    try {
      await latest.current.transport.control(JSON.parse(key) as BrowserTarget, action)
    } catch (error) {
      if (JSON.stringify(latest.current.on) === key) setNotice(messageOf(error, 'Refresh the browser view before trying again.'))
    } finally {
      busy.current = false
      setSending(false)
    }
  }, [key])

  const input = useCallback((value: ViewInput) => {
    if (ready && shown) void control({ op: 'input', picture: shown.n, input: value })
  }, [ready, shown, control])

  return { state, picture, refresh, pictureShown, inControl, ready, sending, notice, control, input }
}

/**
 * A browser of another computer, a bot's or a thread's, in its panel here: its pictures, its tabs, and Take control,
 * taps, scrolls, typing and keys.
 */
export function RemoteBrowser({
  on,
  name,
  computer,
  follow,
  visible,
  transport
}: {
  /** Whose browser, by its qualified id. */
  on: BrowserTarget
  name: string
  computer: string
  follow: string
  visible: boolean
  transport?: RemoteBrowserTransport
}) {
  const { state, picture, refresh, pictureShown, inControl, ready, sending, notice, control, input } = useRemoteBrowser(on, visible, transport)
  const { status, browser } = state
  const tabs = browser?.tabs ?? []
  const showing = tabs.find((tab) => tab.id === browser?.tabId)
  // Control stays on its tab, whichever the view follows without it.
  const selected = inControl ? browser?.tabId : state.chosen
  const choose = (tabId?: string) => {
    if (tabId !== selected) void control({ op: 'show', ...(tabId ? { tabId } : {}) })
  }
  const ask = browser?.hostAsks?.find((entry) => entry.requestId === browser.ask?.requestId)
  const [text, setText] = useState('')

  // Never retain unsent text across browsers, visibility changes, or losing control.
  useEffect(() => {
    if (!visible || !inControl) setText('')
  }, [on.botId, on.threadId, visible, inControl])

  // A press on the picture without control lights up Take control for a moment.
  const [calling, setCalling] = useState(0)
  useEffect(() => {
    if (!calling) return
    const timer = setTimeout(() => setCalling(0), NUDGE_MS)
    return () => clearTimeout(timer)
  }, [calling])

  /** Where on the page, in its own pixels, a point of the picture is. */
  const at = (event: MouseEvent<HTMLImageElement>): { x: number; y: number } | undefined => {
    const point = normalizedPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
    const page = browser?.viewport ?? picture
    return point && page && { x: Math.round(point.x * page.width), y: Math.round(point.y * page.height) }
  }

  const onClick = (event: MouseEvent<HTMLImageElement>) => {
    if (browser?.canUse && !inControl) setCalling((count) => count + 1)
    const point = at(event)
    if (point) input({ kind: 'click', ...point })
  }

  const onWheel = (event: WheelEvent<HTMLImageElement>) => {
    const point = at(event)
    const deltaX = clampDelta(event.deltaX)
    const deltaY = clampDelta(event.deltaY)
    if (ready && point && (deltaX || deltaY)) {
      event.preventDefault()
      input({ kind: 'scroll', ...point, deltaX, deltaY })
    }
  }

  const sendText = (event: FormEvent) => {
    event.preventDefault()
    if (!ready || !text) return
    setText('')
    input({ kind: 'type', text })
  }

  if (status === 'unsupported') {
    return (
      <div className="remote-browser remote-browser-empty">
        <p>{state.message ?? `Update Mousse on ${computer} to view ${name}’s browser here.`}</p>
      </div>
    )
  }

  if (status === 'denied') {
    return (
      <div className="remote-browser remote-browser-empty">
        <p>{state.message ?? `This device doesn’t have permission to view ${name}’s browser.`}</p>
        <button type="button" className="remote-browser-btn" onClick={refresh}>Try again</button>
      </div>
    )
  }

  if (status === 'gone' || (browser && !tabs.length)) {
    return (
      <div className="remote-browser remote-browser-empty">
        <p>{state.message ?? `${name} has no browser tabs open on ${computer}.`}</p>
        <button type="button" className="remote-browser-btn" onClick={refresh}>Refresh</button>
      </div>
    )
  }

  return (
    <div className="remote-browser" data-status={status}>
      <div className="remote-browser-bar">
        <div className="remote-browser-tabs" role="group" aria-label="Remote browser tabs">
          <button
            type="button"
            className={`remote-browser-chip${selected === undefined ? ' is-selected' : ''}`}
            aria-pressed={selected === undefined}
            onClick={() => choose()}
          >
            {follow}
          </button>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`remote-browser-chip${selected === tab.id ? ' is-selected' : ''}`}
              aria-pressed={selected === tab.id}
              title={tabLabel(tab)}
              onClick={() => choose(tab.id)}
            >
              {tabLabel(tab)}
            </button>
          ))}
        </div>
        {browser?.canUse && picture && status === 'live' && (
          <button
            type="button"
            className="remote-browser-icon-btn"
            title="Close tab"
            aria-label={`Close ${showing ? tabLabel(showing) : 'this tab'}`}
            disabled={sending}
            onClick={() => void control({ op: 'close', tabId: picture.tabId })}
          >
            <X size={14} />
          </button>
        )}
        <button
          type="button"
          className="remote-browser-icon-btn"
          title="Refresh"
          aria-label="Refresh browser view"
          onClick={refresh}
        >
          <RefreshCw size={14} />
        </button>
      </div>

      <div className={`remote-browser-stage${status === 'retrying' ? ' is-stale' : ''}${inControl ? ' is-held' : ''}`}>
        {picture ? (
          <img
            src={picture.src}
            width={picture.width}
            height={picture.height}
            draggable={false}
            alt={`${name}’s browser${showing ? `: ${tabLabel(showing)}` : ''}`}
            onLoad={() => pictureShown(true)}
            onError={() => pictureShown(false)}
            onClick={onClick}
            onWheel={onWheel}
          />
        ) : (
          <span className="remote-browser-wait">
            {status === 'loading' || status === 'retrying' ? 'Loading…' : 'No picture yet.'}
          </span>
        )}
      </div>

      <div className="remote-browser-footer">
        {status === 'retrying' && (
          <p className="remote-browser-status" role="status">{state.message ?? 'Reconnecting…'}</p>
        )}
        {status !== 'retrying' && picture && !browser?.canUse && (
          <p className="remote-browser-status" role="status">View only</p>
        )}
        {status !== 'retrying' && picture && browser?.canUse && (
          <>
            {ask && (
              <div className="remote-browser-control-row" role="status">
                <p className="remote-browser-status">{ask.reason}</p>
                <div className="remote-browser-control-actions">
                  <button type="button" className="remote-browser-btn is-primary" disabled={sending || status !== 'live'} onClick={() => void control({ op: 'resume', requestId: ask.requestId })}>
                    Resume
                  </button>
                </div>
              </div>
            )}
            <div className="remote-browser-control-row">
              <p className="remote-browser-status" role="status">
                {inControl ? 'You have control. Click to act, scroll to pan.' : 'View only until you take control.'}
              </p>
              <div className="remote-browser-control-actions">
                {inControl ? (
                  <button type="button" className="remote-browser-btn" disabled={sending || status !== 'live'} onClick={() => void control({ op: 'release' })}>
                    Hand back
                  </button>
                ) : (
                  <button type="button" className={`remote-browser-btn is-primary${calling ? ' is-calling' : ''}`} disabled={sending || status !== 'live'} onClick={() => void control({ op: 'take' })}>
                    Take control
                  </button>
                )}
              </div>
            </div>
            {notice && <p className="remote-browser-status is-error" role="alert">{notice}</p>}
            {inControl && (
              <div className="remote-browser-input">
                <form className="remote-browser-type" onSubmit={sendText}>
                  <input
                    value={text}
                    placeholder="Type into the page"
                    aria-label="Text to type"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={BROWSER_HOST_MAX_INPUT_TEXT_LENGTH}
                    onChange={(event) => setText(event.target.value)}
                  />
                  <button type="submit" className="remote-browser-btn" disabled={!ready || !text}>Type</button>
                </form>
                <div className="remote-browser-keys" role="group" aria-label="Keys">
                  {BROWSER_HOST_INPUT_KEYS.map((key) => (
                    <button
                      key={key}
                      type="button"
                      className="remote-browser-chip"
                      aria-label={key}
                      disabled={!ready}
                      onClick={() => input({ kind: 'key', key })}
                    >
                      {KEY_LABELS[key]}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
        {status !== 'retrying' && !(picture && browser?.canUse) && notice && (
          <p className="remote-browser-status is-error" role="alert">{notice}</p>
        )}
      </div>
    </div>
  )
}
