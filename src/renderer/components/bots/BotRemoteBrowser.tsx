import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent, type MutableRefObject, type WheelEvent } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import {
  isValidRemoteBrowserImageData,
  MAX_REMOTE_BROWSER_DELTA,
  MAX_REMOTE_BROWSER_TEXT,
  REMOTE_BOT_BROWSER_KEYS,
  type RemoteBotBrowserControl,
  type RemoteBotBrowserControlAction,
  type RemoteBotBrowserFrame,
  type RemoteBotBrowserInput,
  type RemoteBotBrowserKey,
  type RemoteBotBrowserTab,
  type RemoteBotBrowserViewResult
} from '../../../shared/bots/personal/remoteBrowser'
import { RefreshCw, X } from '../../lib/icons'
import { botsClient } from '../../stores/botsStore'
import { NUDGE_MS } from '../../stores/nativeBrowserStore'
import './botRemoteBrowser.css'

/**
 * Pause after a displayed frame before requesting the next: at most 10 pictures a second, as a released phone is sent.
 * One request at a time, and only after the last picture showed, so requests never pile up behind a slow link.
 */
export const REMOTE_BROWSER_FRAME_GAP_MS = 100
/** Pause before asking again when the remote bot has no open tabs. */
export const REMOTE_BROWSER_IDLE_GAP_MS = 2000
/** Pause before asking again when the remote computer was busy. */
const BUSY_GAP_MS = 300
/** Longest wait for an <img> to decode before asking for the next frame anyway. */
const SHOW_TIMEOUT_MS = 5000
const MAX_RETRY_MS = 15_000

const KEY_LABELS: Record<RemoteBotBrowserKey, string> = {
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

export interface RemoteBrowserTransport {
  view(botId: string, tabId?: string): Promise<RemoteBotBrowserViewResult>
  control(params: { botId: string; tabId: string; epoch: number; documentVersion: number } & RemoteBotBrowserControlAction): Promise<RemoteBotBrowserControl>
}

const defaultTransport = (): RemoteBrowserTransport => {
  const client = botsClient()
  return {
    view: (botId, tabId) => client.remoteBrowserView(botId, tabId),
    control: (params) => client.remoteBrowserControl(params)
  }
}

type Status = 'loading' | 'live' | 'empty' | 'retrying' | 'unsupported' | 'denied'

interface DisplayFrame extends Omit<RemoteBotBrowserFrame, 'data'> {
  src: string
}

interface ViewState {
  status: Status
  tabs: RemoteBotBrowserTab[]
  frame?: DisplayFrame
  message?: string
  /** Control generation observed when this frame was requested. */
  seen: number
}

type Taken = { tabId: string; epoch: number }

const START: ViewState = { status: 'loading', tabs: [], seen: 0 }

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? '')
const messageOf = (error: unknown, fallback: string): string => {
  const msg = (error as { message?: unknown } | null)?.message
  return typeof msg === 'string' && msg ? msg : fallback
}

function isDeniedCode(code: string): boolean {
  return code === 'computer_forbidden' || code === 'forbidden'
}

function isGoneCode(code: string): boolean {
  return code === 'stream_unknown' || code === 'bot_not_found'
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

/** Runs `task` strictly after every earlier queued task has settled (single in-flight per viewer). */
function exclusive<T>(lane: MutableRefObject<Promise<unknown>>, task: () => Promise<T>): Promise<T> {
  const next = lane.current.then(task, task)
  lane.current = next.catch(() => undefined)
  return next
}

/** Settles with `promise`, or rejects once `signal` aborts so a cancelled call never holds the lane. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

const holds = (frame: DisplayFrame | undefined, taken: Taken | undefined): boolean =>
  Boolean(frame && taken && frame.tabId === taken.tabId && frame.control?.held === true && frame.control.epoch === taken.epoch)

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
const clampDelta = (n: number) => Math.max(-MAX_REMOTE_BROWSER_DELTA, Math.min(MAX_REMOTE_BROWSER_DELTA, Math.round(n))) || 0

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

/**
 * Watches a remote bot's browser through `bots.remote.browserView` and sends explicit control/input through
 * `bots.remote.browserControl`. Never uses native tabs or local capture. Never stores frames or typed text.
 * Never retries a control call after failure or connection loss.
 */
export function useBotRemoteBrowser(
  botId: string,
  active: boolean,
  transport: RemoteBrowserTransport = defaultTransport()
) {
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [state, setState] = useState<ViewState>(START)
  const [taken, setTaken] = useState<Taken | undefined>(undefined)
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [generation, setGeneration] = useState(0)
  const [retryTick, setRetryTick] = useState(0)

  const pageVisible = usePageVisible()
  const run = active && pageVisible

  const transportRef = useRef(transport)
  transportRef.current = transport
  const shown = useRef<(() => void) | undefined>(undefined)
  const [decoded, setDecoded] = useState(false)
  const lastSrc = useRef<string | undefined>(undefined)
  const lane = useRef<Promise<unknown>>(Promise.resolve())
  const generationRef = useRef(0)
  const sendingRef = useRef(false)
  const kick = useRef<{ dirty: boolean; wake?: () => void }>({ dirty: false })
  const scope = useRef(0)
  const controlCall = useRef<AbortController | undefined>(undefined)
  const loop = useRef<AbortController | undefined>(undefined)

  const dropControl = useCallback(() => {
    scope.current += 1
    controlCall.current?.abort()
    setTaken(undefined)
  }, [])

  // Reset all in-memory state when switching bots.
  useEffect(() => {
    lastSrc.current = undefined
    setState(START)
    setSelected(undefined)
    setNotice(undefined)
  }, [botId])

  // Stop holding local control state when hidden, closed, or switching bots.
  // Never hands back automatically: only an explicit Hand back releases the host tab.
  useEffect(() => {
    dropControl()
    setNotice(undefined)
    return () => {
      scope.current += 1
      controlCall.current?.abort()
    }
  }, [run, botId, dropControl])

  // Clear displayed frame immediately when hidden or inactive.
  useEffect(() => {
    if (run) return
    lastSrc.current = undefined
    setState(START)
  }, [run])

  useEffect(() => {
    if (!run) return
    const controller = new AbortController()
    loop.current = controller
    const { signal } = controller

    void (async () => {
      let failures = 0
      while (!signal.aborted) {
        const woke = new Promise<void>((resolve) => { kick.current.wake = resolve })
        try {
          let seen = 0
          const view = await exclusive(lane, () => {
            signal.throwIfAborted()
            seen = generationRef.current
            kick.current.dirty = false
            return untilAborted(transportRef.current.view(botId, selected), signal)
          })
          if (signal.aborted) return
          failures = 0
          if (selected !== undefined && !view.tabs.some((tab) => tab.id === selected)) {
            dropControl()
            lastSrc.current = undefined
            setSelected(undefined)
            return
          }
          let frame: DisplayFrame | undefined
          if (view.frame) {
            if (!isValidRemoteBrowserImageData(view.frame.mimeType, view.frame.data)) {
              throw Object.assign(new Error('Received an invalid browser frame.'), { code: 'bad_reply' })
            }
            const { data, ...meta } = view.frame
            frame = { ...meta, src: `data:${meta.mimeType};base64,${data}` }
          }
          const displayed = frame && frame.src !== lastSrc.current
            ? new Promise<void>((resolve) => { shown.current = resolve })
            : undefined
          if (frame?.src !== lastSrc.current) setDecoded(false)
          lastSrc.current = frame?.src
          setState({ status: frame ? 'live' : 'empty', tabs: view.tabs, ...(frame ? { frame } : {}), seen })
          if (kick.current.dirty) continue
          if (displayed) await Promise.race([displayed, wait(SHOW_TIMEOUT_MS, signal), woke])
          if (kick.current.dirty) continue
          await Promise.race([wait(frame ? REMOTE_BROWSER_FRAME_GAP_MS : REMOTE_BROWSER_IDLE_GAP_MS, signal), woke])
        } catch (error) {
          if (signal.aborted) return
          const code = codeOf(error)
          if (code === 'computer_outdated') {
            dropControl()
            lastSrc.current = undefined
            setState({ status: 'unsupported', tabs: [], message: messageOf(error, 'Update that computer to view its browser.'), seen: 0 })
            return
          }
          if (isDeniedCode(code)) {
            dropControl()
            lastSrc.current = undefined
            setState({ status: 'denied', tabs: [], message: messageOf(error, 'This device may not view this browser.'), seen: 0 })
            return
          }
          if (code === 'rate_limited') {
            await Promise.race([wait(BUSY_GAP_MS, signal), woke])
            continue
          }
          const gone = isGoneCode(code)
          if (gone) {
            dropControl()
            lastSrc.current = undefined
            setState({ status: 'empty', tabs: [], message: messageOf(error, 'That tab is no longer open.'), seen: 0 })
          } else {
            setState((previous) => ({
              ...previous,
              status: 'retrying',
              message: messageOf(error, 'Connection lost. Reconnecting…')
            }))
          }
          failures += 1
          await Promise.race([wait(Math.min(1000 * 2 ** (failures - 1), MAX_RETRY_MS), signal), woke])
        }
      }
    })()

    return () => {
      controller.abort()
      shown.current = undefined
    }
  }, [run, botId, selected, retryTick, dropControl])

  // A fresh frame that no longer reports this viewer holding the tab ends control here.
  const fresh = state.seen === generation
  useEffect(() => {
    if (taken && state.frame && fresh && !holds(state.frame, taken)) dropControl()
  }, [taken, state.frame, fresh, dropControl])

  const frameShown = useCallback((loaded: boolean) => {
    setDecoded(loaded)
    const resolve = shown.current
    shown.current = undefined
    resolve?.()
  }, [])

  const choose = useCallback((tabId: string | undefined) => {
    if (tabId === selected) return
    dropControl()
    lastSrc.current = undefined
    setNotice(undefined)
    setSelected(tabId)
    setState((previous) => ({ ...previous, status: 'loading', frame: undefined }))
  }, [selected, dropControl])

  const refresh = useCallback(() => {
    setNotice(undefined)
    if (state.status === 'denied' || state.status === 'unsupported') {
      setState(START)
      setRetryTick((n) => n + 1)
      return
    }
    kick.current.dirty = true
    kick.current.wake?.()
  }, [state.status])

  const frame = state.frame
  const inControl = holds(frame, taken)
  const ready = run && decoded && inControl && fresh && !sending && state.status === 'live'

  const control = useCallback(async (op: 'take' | 'release' | 'input' | 'close' | 'resume', input?: RemoteBotBrowserInput, requestId?: string) => {
    const epoch = op === 'input' ? taken?.epoch : frame?.control?.epoch
    if (!frame || epoch === undefined || sendingRef.current || state.status !== 'live' || !fresh) return
    if (op === 'input' && (!ready || !input)) return
    if (op === 'resume' && !requestId) return
    const mine = scope.current
    let pinned = false
    sendingRef.current = true
    setSending(true)
    setNotice(undefined)
    try {
      const action: RemoteBotBrowserControlAction =
        op === 'input' && input
          ? { op: 'input', input }
          : op === 'resume' && requestId
            ? { op: 'resume', requestId }
            : { op: op === 'release' ? 'release' : op === 'close' ? 'close' : 'take' }
      const result = await exclusive(lane, async () => {
        if (scope.current !== mine) return undefined
        try {
          const controller = new AbortController()
          controlCall.current = controller
          const value = await untilAborted(
            transportRef.current.control({
              botId,
              tabId: frame.tabId,
              epoch,
              documentVersion: frame.documentVersion,
              ...action
            }),
            controller.signal
          )
          pinned = op === 'take' && value.held && selected !== frame.tabId && scope.current === mine
          if (pinned) loop.current?.abort()
          return value
        } finally {
          controlCall.current = undefined
          generationRef.current += 1
        }
      })
      if (!result || scope.current !== mine) return
      // The tab it showed closed: the view follows the browser again, and control of that tab went with it.
      if (op === 'close') {
        if (taken?.tabId === frame.tabId) dropControl()
        setSelected(undefined)
      } else if (op === 'resume') {
        if (result.held) setTaken({ tabId: frame.tabId, epoch: result.epoch })
        else dropControl()
      } else if (op === 'take' && result.held) {
        setSelected(frame.tabId)
        setTaken({ tabId: frame.tabId, epoch: result.epoch })
      } else if (op === 'release' || !result.held || result.epoch !== epoch) {
        dropControl()
        if (op === 'take') setNotice('Couldn’t take control. Refresh and try again.')
        else if (op === 'input') setNotice('This device no longer controls the tab.')
      }
    } catch (error) {
      if (scope.current !== mine) return
      const code = codeOf(error)
      // Never auto-retry control on any failure, including connection loss.
      dropControl()
      if (isDeniedCode(code)) {
        lastSrc.current = undefined
        setState({ status: 'denied', tabs: [], message: messageOf(error, 'This device may not control this browser.'), seen: 0 })
        return
      }
      if (code === 'computer_outdated') {
        lastSrc.current = undefined
        setState({ status: 'unsupported', tabs: [], message: messageOf(error, 'Update that computer to control its browser.'), seen: 0 })
        return
      }
      setNotice(messageOf(error, 'Refresh the browser view before trying again.'))
    } finally {
      sendingRef.current = false
      setSending(false)
      setGeneration(generationRef.current)
      if (!pinned) {
        kick.current.dirty = true
        kick.current.wake?.()
      }
    }
  }, [botId, frame, taken, fresh, ready, selected, state.status, dropControl])

  return { state, selected, choose, refresh, frameShown, inControl, ready, sending, notice, control }
}

/**
 * Remote bot browser view inside the side panel. Displays bounded JPEG/PNG frames streamed on demand
 * from the bot's computer via `bots.remote.browserView` and sends explicit actions via
 * `bots.remote.browserControl`. Never uses local native views, capture, or PiP.
 */
export function BotRemoteBrowser({
  bot,
  visible,
  transport
}: {
  bot: BotSummary
  visible: boolean
  transport?: RemoteBrowserTransport
}) {
  return <RemoteBrowser id={bot.id} name={bot.name} computer={bot.lives?.name ?? 'the other computer'} follow="Follow bot" visible={visible} {...(transport ? { transport } : {})} />
}

/** The browser of a thread of another computer (`threads.remote.browserView`, `threadsRemoteBrowser`). */
const threadTransport = (): RemoteBrowserTransport => ({
  view: (threadId, tabId) => window.mousse.platformRequest.request<RemoteBotBrowserViewResult>('threads.remote.browserView', { threadId, ...(tabId !== undefined ? { tabId } : {}) }),
  control: ({ botId: threadId, ...rest }) => window.mousse.platformRequest.request<RemoteBotBrowserControl>('threads.remote.browserControl', { threadId, ...rest })
})

/**
 * The browser of a thread of another computer in that thread's Browser panel, as a bot's remote browser shows: its
 * pictures, its tabs, and Take control, taps, scrolls, typing and keys under the same rules.
 */
export function RemoteThreadBrowser({ threadId, name, computer, visible, transport }: {
  threadId: string
  name: string
  computer: string
  visible: boolean
  transport?: RemoteBrowserTransport
}) {
  const fallback = useRef<RemoteBrowserTransport | undefined>(undefined)
  fallback.current ??= threadTransport()
  return <RemoteBrowser id={threadId} name={name} computer={computer} follow="Follow agent" visible={visible} transport={transport ?? fallback.current} />
}

function RemoteBrowser({
  id,
  name,
  computer,
  follow,
  visible,
  transport
}: {
  id: string
  name: string
  computer: string
  follow: string
  visible: boolean
  transport?: RemoteBrowserTransport
}) {
  const { state, selected, choose, refresh, frameShown, inControl, ready, sending, notice, control } = useBotRemoteBrowser(id, visible, transport)
  const { status, tabs, frame } = state
  const showing = frame && tabs.find((tab) => tab.id === frame.tabId)
  const [text, setText] = useState('')

  // Never retain unsent text across bot changes, visibility changes, or losing control.
  useEffect(() => {
    if (!visible || !inControl) setText('')
  }, [id, visible, inControl])

  // A press on the picture without control lights up Take control for a moment.
  const [calling, setCalling] = useState(0)
  useEffect(() => {
    if (!calling) return
    const timer = setTimeout(() => setCalling(0), NUDGE_MS)
    return () => clearTimeout(timer)
  }, [calling])

  const onClick = (event: MouseEvent<HTMLImageElement>) => {
    if (frame?.control && !inControl) setCalling((count) => count + 1)
    if (!ready || !frame) return
    const point = normalizedPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
    if (point) void control('input', { kind: 'click', ...point })
  }

  const onWheel = (event: WheelEvent<HTMLImageElement>) => {
    if (!ready || !frame) return
    const point = normalizedPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
    const deltaX = clampDelta(event.deltaX)
    const deltaY = clampDelta(event.deltaY)
    if (point && (deltaX || deltaY)) {
      event.preventDefault()
      void control('input', { kind: 'wheel', ...point, deltaX, deltaY })
    }
  }

  const sendText = (event: FormEvent) => {
    event.preventDefault()
    if (!ready) return
    const typed = text
    setText('')
    if (ready && typed && typed.length <= MAX_REMOTE_BROWSER_TEXT) {
      void control('input', { kind: 'text', text: typed })
    }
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

  if (status === 'empty' && tabs.length === 0) {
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
            onClick={() => choose(undefined)}
          >
            {follow}
          </button>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`remote-browser-chip${selected === tab.id ? ' is-selected' : ''}`}
              aria-pressed={selected === tab.id}
              title={tab.title}
              onClick={() => choose(tab.id)}
            >
              {tab.title}
            </button>
          ))}
        </div>
        {frame?.control && status === 'live' && (
          <button
            type="button"
            className="remote-browser-icon-btn"
            title="Close tab"
            aria-label={`Close ${showing?.title || 'this tab'}`}
            disabled={sending}
            onClick={() => void control('close')}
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
        {frame ? (
          <img
            src={frame.src}
            width={frame.width}
            height={frame.height}
            draggable={false}
            alt={`${name}’s browser${showing ? `: ${showing.title}` : ''}`}
            onLoad={() => frameShown(true)}
            onError={() => frameShown(false)}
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
        {status !== 'retrying' && frame && !frame.control && (
          <p className="remote-browser-status" role="status">View only</p>
        )}
        {status !== 'retrying' && frame?.control && (
          <>
            {frame.ask && (
              <div className="remote-browser-control-row" role="status">
                <p className="remote-browser-status">{frame.ask.reason}</p>
                <div className="remote-browser-control-actions">
                  <button type="button" className="remote-browser-btn is-primary" disabled={sending || status !== 'live'} onClick={() => void control('resume', undefined, frame.ask!.requestId)}>
                    Resume
                  </button>
                </div>
              </div>
            )}
            <div className="remote-browser-control-row">
              <p className="remote-browser-status" role="status">
                {inControl
                  ? 'You have control. Click to act, scroll to pan.'
                  : frame.control.held
                    ? 'Held by this device. Take control or hand back.'
                    : 'View only until you take control.'}
              </p>
              <div className="remote-browser-control-actions">
                {!inControl && (
                  <button key={calling} type="button" className={`remote-browser-btn is-primary${calling ? ' is-calling' : ''}`} disabled={sending || status !== 'live'} onClick={() => void control('take')}>
                    Take control
                  </button>
                )}
                {frame.control.held && (
                  <button type="button" className="remote-browser-btn" disabled={sending || status !== 'live'} onClick={() => void control('release')}>
                    Hand back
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
                    maxLength={MAX_REMOTE_BROWSER_TEXT}
                    onChange={(event) => setText(event.target.value)}
                  />
                  <button type="submit" className="remote-browser-btn" disabled={!ready || !text}>Type</button>
                </form>
                <div className="remote-browser-keys" role="group" aria-label="Keys">
                  {REMOTE_BOT_BROWSER_KEYS.map((key) => (
                    <button
                      key={key}
                      type="button"
                      className="remote-browser-chip"
                      aria-label={key}
                      disabled={!ready}
                      onClick={() => void control('input', { kind: 'key', key })}
                    >
                      {KEY_LABELS[key]}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
        {status !== 'retrying' && !frame?.control && notice && (
          <p className="remote-browser-status is-error" role="alert">{notice}</p>
        )}
      </div>
    </div>
  )
}
