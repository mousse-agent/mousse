import type { CdpEventListener, CdpTransport } from '../cdp/transport'

/** What the agent is told when its step opened the page's file chooser, which was closed without a file. */
export const FILE_CHOOSER_GUIDANCE =
  'The page opened a file chooser, which was closed with no file chosen. To attach a file, act with type upload on the file input, or on the button that opens the chooser, and name the file.'

/** How long an upload on a button waits for the page to open its file chooser after the click. */
export const CHOOSER_WAIT_MS = 3_000

/** A file chooser the page opened (`Page.fileChooserOpened`) during an agent's step, and the session it came from. */
export interface OpenedChooser {
  backendNodeId: number
  mode: 'selectSingle' | 'selectMultiple'
  sessionId: string
}

/**
 * The page's file choosers during one agent step (`watchAgentChoosers`). Only an upload's own chooser (`take`) is
 * filled; any other closes at once in Chromium, the page hearing `cancel`, and is counted (`opened`).
 */
export interface AgentChooserWatch {
  /** Choosers the page opened during the step. */
  readonly opened: number
  /** The next chooser the page opens, waited for up to `timeoutMs`; undefined when none opens. */
  take(timeoutMs: number, signal?: AbortSignal): Promise<OpenedChooser | undefined>
  /** Ends the watch: the browser's own file chooser comes back unless a person holds the tab's (`keep`). Never throws. */
  stop(): Promise<void>
}

export interface AgentChooserOptions {
  /** The sessions the step's page and frames speak on; a chooser from any other session is not this step's. */
  sessionIds: readonly string[]
  /**
   * The step is an upload that may click to open a chooser: the element it targets, by its session and frame. Only a
   * chooser from that frame stays open for `take` to fill; any other closes as on a click (a page around a frame
   * whose button the step clicks may open its own, and must not get the file). Without it Chromium closes every
   * chooser at once (`cancel`), so nothing waits on an answer that never comes.
   */
  upload?: { sessionId: string; frameId?: string }
  /** A person holds the tab's file chooser (their view answers it): the watch ends without turning it off. */
  keep?: () => boolean
  timeoutMs?: number
}

/**
 * Turns on file-chooser interception (`Page.setInterceptFileChooserDialog`) for one agent step, so a chooser its click
 * opens never shows the system's dialog, and listens for it. `stop` must run in a `finally`: until it does, a person's
 * own click on the page would not open the dialog either.
 */
export async function watchAgentChoosers(cdp: CdpTransport, options: AgentChooserOptions): Promise<AgentChooserWatch> {
  const upload = options.upload
  const sessions = new Set([...options.sessionIds, ...(upload ? [upload.sessionId] : [])].map((id) => id ?? ''))
  /** A chooser of the upload's own frame: its session, and its frame when both are known. */
  const uploads = (sessionId: string, frameId: unknown) =>
    !!upload && sessionId === upload.sessionId && (!upload.frameId || typeof frameId !== 'string' || frameId === upload.frameId)
  const waiting: OpenedChooser[] = []
  const takers = new Set<(chooser: OpenedChooser | undefined) => void>()
  let opened = 0
  let stopped = false
  const listener: CdpEventListener = (params, sessionId) => {
    if (stopped || !sessions.has(sessionId ?? '')) return
    const event = params as { backendNodeId?: unknown; mode?: unknown; frameId?: unknown } | undefined
    opened += 1
    if (!upload || typeof event?.backendNodeId !== 'number') return
    const session = sessionId ?? ''
    if (!uploads(session, event.frameId)) {
      // Another frame's chooser in the upload's own session (other sessions close theirs at once): it closes too.
      if (session === upload.sessionId) cancelChooser(cdp, session, event.backendNodeId, timeoutMs)
      return
    }
    const chooser: OpenedChooser = { backendNodeId: event.backendNodeId, mode: event.mode === 'selectMultiple' ? 'selectMultiple' : 'selectSingle', sessionId: session }
    const taker = takers.values().next().value
    if (taker) taker(chooser)
    else waiting.push(chooser)
  }
  const timeoutMs = options.timeoutMs ?? 2_000
  cdp.on('Page.fileChooserOpened', listener)
  const turnedOn: string[] = []
  const stop = async () => {
    if (stopped) return
    stopped = true
    cdp.off('Page.fileChooserOpened', listener)
    waiting.length = 0
    for (const wake of [...takers]) wake(undefined)
    takers.clear()
    if (options.keep?.() || !cdp.connected) return
    // A tab that closed or detached meanwhile took its interception with it.
    for (const sessionId of turnedOn) await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, { sessionId, timeoutMs }).catch(() => undefined)
  }
  try {
    for (const sessionId of sessions) {
      turnedOn.push(sessionId)
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true, ...(upload?.sessionId === sessionId ? {} : { cancel: true }) }, { sessionId, timeoutMs })
    }
  } catch (error) {
    await stop()
    throw error
  }
  return {
    get opened() { return opened },
    take(wait, signal) {
      const ready = waiting.shift()
      if (ready || stopped) return Promise.resolve(ready)
      return new Promise<OpenedChooser | undefined>((resolve) => {
        const done = (chooser: OpenedChooser | undefined) => {
          takers.delete(done)
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(chooser)
        }
        const onAbort = () => done(undefined)
        const timer = setTimeout(() => done(undefined), wait)
        signal?.addEventListener('abort', onAbort, { once: true })
        takers.add(done)
      })
    },
    stop
  }
}

/**
 * Closes a chooser left open for an upload that is not the upload's: its input hears `cancel`, as on a chooser
 * Chromium closes, and keeps the files it had. Best effort: a page that moved on has nothing to close.
 */
function cancelChooser(cdp: CdpTransport, sessionId: string, backendNodeId: number, timeoutMs: number): void {
  void (async () => {
    const node = await cdp.send<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId }, { sessionId, timeoutMs })
    if (!node.object?.objectId) return
    await cdp.send('Runtime.callFunctionOn', {
      objectId: node.object.objectId,
      functionDeclaration: 'function() { this.dispatchEvent(new Event(\'cancel\', { bubbles: true })) }'
    }, { sessionId, timeoutMs })
  })().catch(() => undefined)
}

/** A step's message, with the guidance added when the step opened a file chooser it could not answer (any but an upload). */
export function withChooserGuidance(message: string | undefined, action: { type: string }, watch: AgentChooserWatch | undefined): string | undefined {
  if (!watch?.opened || action.type === 'upload') return message
  return message ? `${message}. ${FILE_CHOOSER_GUIDANCE}` : FILE_CHOOSER_GUIDANCE
}
