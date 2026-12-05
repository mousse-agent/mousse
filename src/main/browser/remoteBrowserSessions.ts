import type { Session, WebContents } from 'electron'
import { REMOTE_PROXY_BYPASS_RULES } from '../../shared/browser/remoteTabs'

/**
 * The browser sessions of tabs that show a thread of another computer (`remoteBrowserPartition`). Each such session
 * sends its loopback addresses, and only those, to the daemon's proxy for that computer (`netEngine.browserProxy`),
 * which carries every connection to that computer's own loopback. Everything else loads directly from here.
 *
 * **Never this computer's loopback.** A session's proxy is set asynchronously, so until it is, a guard cancels every
 * request to a loopback address in that session; the pages it held load again once the proxy is set. After that,
 * Chromium's fixed proxy rules never fall back to a direct connection: a proxy that is gone (the daemon restarted)
 * fails the request, and the session asks for the proxy again.
 *
 * **Only this app uses the proxy.** It asks for Basic credentials made per listener; Chromium asks the app
 * (`app.on('login')` with `authInfo.isProxy`), and the app answers only for the proxies it was given.
 */

export interface BrowserProxyAccess {
  port: number
  username: string
  password: string
}

/** What this module needs from Electron, so a test can stand in for it. */
export interface RemoteSessionsElectron {
  sessionFor(partition: string): Pick<Session, 'setProxy' | 'closeAllConnections'> & {
    webRequest: Pick<Session['webRequest'], 'onBeforeRequest'>
  }
  contentsById(id: number): Pick<WebContents, 'loadURL' | 'isDestroyed' | 'getURL'> | undefined
}

/** Chromium's error for a proxy that does not answer (`net::ERR_PROXY_CONNECTION_FAILED`). */
const PROXY_CONNECTION_FAILED = -130
/** The guard's cancel (`net::ERR_BLOCKED_BY_CLIENT`). */
const BLOCKED_BY_CLIENT = -20
/** A session asks for its proxy again after a failure at most this often. */
const REFRESH_INTERVAL_MS = 3_000

/**
 * Whether a URL names this computer: loopback as Chromium treats it (`localhost` and its subdomains, `127/8`,
 * `[::1]`), and the unspecified addresses `0.0.0.0` and `[::]`, which a browser also connects to this computer.
 */
export function namesThisComputer(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/u, '')
  } catch {
    return false
  }
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/u.test(host) ||
    host === '[::1]' ||
    host === '0.0.0.0' ||
    host === '[::]'
  )
}

/**
 * The unspecified addresses a dev server often prints (`http://0.0.0.0:5173`). Chromium does not count them as
 * loopback, so the proxy rules would send them directly to this computer: in a remote session they are sent to the
 * loopback address of the same family instead, which goes through the proxy.
 */
const UNSPECIFIED_PATTERNS = ['http', 'https', 'ws', 'wss'].flatMap((scheme) => [
  `${scheme}://0.0.0.0/*`,
  `${scheme}://[::]/*`
])
export function towardLoopback(url: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.hostname === '0.0.0.0') parsed.hostname = 'localhost'
  else if (parsed.hostname === '[::]') parsed.hostname = '[::1]'
  else return undefined
  return parsed.toString()
}

interface RemoteSession {
  partition: string
  /** Set once the proxy rules are in place. */
  access?: BrowserProxyAccess
  preparing?: Promise<void>
  /** Main-frame loads the guard held while the proxy was being set: loaded again once it is. */
  held: Map<number, string>
  guarded: boolean
  lastRefresh: number
  ask: () => Promise<BrowserProxyAccess>
}

/**
 * `app.on('login')` for remote sessions: a proxy sign-in on `127.0.0.1` from a page of one of these sessions is
 * answered by `signIn` for that page's session, or cancelled. One with no page to tie it to a session (a worker) is left
 * to Electron, which cancels it. Anything else is not this module's.
 */
export function answerProxyLogin(
  remote: RemoteBrowserSessions,
  event: { preventDefault(): void },
  contents: { session: unknown } | null | undefined,
  authInfo: { isProxy: boolean; host: string; port: number },
  callback: (username?: string, password?: string) => void
): void {
  if (!authInfo.isProxy || authInfo.host !== '127.0.0.1' || !contents) return
  const partition = remote.partitionOf(contents.session)
  if (!partition) return
  event.preventDefault()
  void remote.signIn(partition, authInfo.port).then((access) =>
    access ? callback(access.username, access.password) : callback()
  )
}

export class RemoteBrowserSessions {
  private readonly sessions = new Map<string, RemoteSession>()

  constructor(
    private readonly electron: RemoteSessionsElectron,
    private readonly log: (event: string, details: Record<string, unknown>) => void = () => {}
  ) {}

  /**
   * A guest is about to attach in `partition`, the remote session of a computer: the guard is in place before the
   * guest exists, and the proxy is asked for (once). `ask` asks the daemon for the proxy of that computer.
   */
  attach(partition: string, ask: () => Promise<BrowserProxyAccess>): void {
    let entry = this.sessions.get(partition)
    if (!entry) {
      entry = { partition, held: new Map(), guarded: false, lastRefresh: 0, ask }
      this.sessions.set(partition, entry)
    }
    entry.ask = ask
    if (!entry.access) {
      this.guard(entry)
      void this.prepare(entry)
    }
  }

  /** The partition of `session` when it is one of these sessions. */
  partitionOf(session: unknown): string | undefined {
    for (const partition of this.sessions.keys())
      if (this.electron.sessionFor(partition) === session) return partition
    return undefined
  }

  /**
   * Answers a proxy sign-in that a page of `partition` met at `port`. The daemon is asked again, every time, for the
   * proxy of that session's own computer, and the answer is given only when that proxy is the one at `port`. A port a
   * restarted daemon gave to another computer's proxy, or a proxy that is gone, gets no credentials: the sign-in is
   * cancelled and the session takes its computer's proxy as it is now. Never throws.
   */
  async signIn(partition: string, port: number): Promise<BrowserProxyAccess | undefined> {
    const entry = this.sessions.get(partition)
    if (!entry) return undefined
    let access: BrowserProxyAccess
    try {
      access = await entry.ask()
    } catch {
      return undefined
    }
    if (access.port !== port) {
      // The session still points at a proxy that is not its computer's: it is set to the current one.
      void this.prepare(entry, true)
      return undefined
    }
    entry.access = access
    return access
  }

  /**
   * A page of `partition` failed to load. When its proxy did not answer (the daemon restarted, or networking was
   * turned off and on), the session asks for the proxy again and loads the page once it has it. So does a page the
   * guard held while the session has no proxy yet, because the first ask failed (the service was starting).
   */
  loadFailed(partition: string, contentsId: number, errorCode: number, url: string, isMainFrame: boolean): void {
    const entry = this.sessions.get(partition)
    if (!entry || !isMainFrame) return
    const heldByGuard = errorCode === BLOCKED_BY_CLIENT && !entry.access
    if (errorCode !== PROXY_CONNECTION_FAILED && !heldByGuard) return
    const now = Date.now()
    if (now - entry.lastRefresh < REFRESH_INTERVAL_MS) return
    entry.lastRefresh = now
    entry.held.set(contentsId, url)
    void this.prepare(entry, true)
  }

  private guard(entry: RemoteSession): void {
    if (entry.guarded) return
    entry.guarded = true
    this.electron.sessionFor(entry.partition).webRequest.onBeforeRequest((details, callback) => {
      if (entry.access) return callback({})
      if (!namesThisComputer(details.url)) {
        // A newer page in that tab: the load held before it is not loaded again over it.
        if (details.resourceType === 'mainFrame' && typeof details.webContentsId === 'number')
          entry.held.delete(details.webContentsId)
        return callback({})
      }
      if (details.resourceType === 'mainFrame' && typeof details.webContentsId === 'number')
        entry.held.set(details.webContentsId, details.url)
      callback({ cancel: true })
    })
  }

  private prepare(entry: RemoteSession, refresh = false): Promise<void> {
    if (entry.preparing) return entry.preparing
    const run = (async () => {
      let access: BrowserProxyAccess
      try {
        access = await entry.ask()
      } catch (error) {
        // Loopback stays blocked; the next tab that attaches, or a reload after a failure, asks again.
        this.log('remote-browser.proxy-unavailable', { partition: entry.partition, error: String(error) })
        // A failed ask is no reason to wait: the next failed load (networking is back, say) asks again at once.
        entry.lastRefresh = 0
        return
      }
      const session = this.electron.sessionFor(entry.partition)
      const same =
        entry.access?.port === access.port &&
        entry.access.username === access.username &&
        entry.access.password === access.password
      if (!same) {
        await session.setProxy({
          mode: 'fixed_servers',
          proxyRules: `127.0.0.1:${access.port}`,
          proxyBypassRules: REMOTE_PROXY_BYPASS_RULES
        })
        // Nothing kept from a proxy that is gone is used again.
        if (refresh) await session.closeAllConnections()
      }
      entry.access = access
      if (entry.guarded) {
        // The proxy is in place and Chromium never goes around it: the guard gives way to the one rule the proxy
        // rules cannot say, the unspecified addresses (it replaces the guard; a session has one such listener).
        session.webRequest.onBeforeRequest({ urls: UNSPECIFIED_PATTERNS }, (details, callback) => {
          const redirectURL = towardLoopback(details.url)
          callback(redirectURL ? { redirectURL } : { cancel: true })
        })
        entry.guarded = false
      }
      for (const [id, url] of entry.held) {
        const contents = this.electron.contentsById(id)
        if (!contents || contents.isDestroyed()) continue
        // Only a load the tab still shows (its held page, or nothing yet): a page the person went to since stays.
        const shown = contents.getURL()
        if (shown && shown !== url) continue
        void contents.loadURL(url).catch(() => {})
      }
      entry.held.clear()
    })()
    entry.preparing = run.finally(() => {
      entry.preparing = undefined
    })
    return entry.preparing
  }
}
