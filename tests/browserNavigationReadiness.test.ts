/**
 * When a managed browser's navigation is done: once its page has committed and its document is
 * ready. Waiting longer for `load` is "still loading", never a failure; a site that does not answer
 * by the ceiling is still loading too. Chromium's own failures come back in their class with its
 * code in the details. The ceiling scales with how long this computer's navigations have taken.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NavigationPace, navigateHistory, navigateTab, waitForLoad } from '../src/browser-worker/action/dispatch'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'
import { browserNoteForAgent, browserProblemForAgent } from '../src/shared/browser/navigation'

class NavigationTransport extends EventEmitter implements CdpTransport {
  connected = true
  navigate = vi.fn<() => Promise<unknown>>(() => Promise.resolve({ frameId: 'main', loaderId: 'new' }))
  sent: string[] = []
  /** Holds a command back before Chromium answers it (a slow setup step). */
  hold?: (method: string) => Promise<void> | undefined
  async send<T>(method: string): Promise<T> {
    this.sent.push(method)
    await this.hold?.(method)
    return (method === 'Page.navigate' ? await this.navigate() : {}) as T
  }
  lifecycle(name: string, frameId = 'main', loaderId = 'new', sessionId = 'tab'): void {
    this.emit('Page.lifecycleEvent', { name, frameId, loaderId }, sessionId)
  }
  committed(frame: Record<string, unknown>, sessionId = 'tab'): void {
    this.emit('Page.frameNavigated', { frame: { id: 'main', loaderId: 'new', url: 'https://fixture.test/', ...frame } }, sessionId)
  }
  listeners(): number {
    return this.listenerCount('Page.lifecycleEvent') + this.listenerCount('Page.frameNavigated') + this.listenerCount('Page.navigatedWithinDocument')
  }
}
/** Lets the navigation set itself up (its main frame, the site's answers) and start, as Chromium answers each step. */
const flush = async () => { for (let n = 0; n < 40; n++) await Promise.resolve() }
const quick = { ceilingMs: 1_000, loadGraceMs: 100, pace: new NavigationPace() }
afterEach(() => vi.useRealTimers())

describe('a navigation is done when its page has committed and its document is ready', () => {
  it('waits for this navigation\'s own document, never a stale one, a child frame or another tab', async () => {
    const cdp = new NavigationTransport()
    let outcome: unknown
    const waiting = navigateTab(cdp, 'tab', 'https://fixture.test', quick).then((value) => { outcome = value })
    await flush()
    cdp.lifecycle('load', 'main', 'about-blank')
    cdp.lifecycle('DOMContentLoaded', 'child', 'new')
    cdp.lifecycle('load', 'main', 'new', 'other-tab')
    await flush()
    expect(outcome).toBeUndefined()
    cdp.lifecycle('DOMContentLoaded')
    cdp.lifecycle('load')
    await waiting
    expect(outcome).toEqual({ url: 'https://fixture.test/', state: 'ready' })
    expect(cdp.listeners()).toBe(0)
  })

  it('answers "still loading" when the document is ready and the page goes on loading, without failing', async () => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    const waiting = navigateTab(cdp, 'tab', 'https://fixture.test', quick)
    await flush()
    cdp.lifecycle('DOMContentLoaded')
    await vi.advanceTimersByTimeAsync(100)
    await expect(waiting).resolves.toEqual({ url: 'https://fixture.test/', state: 'loading' })
    expect(cdp.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('answers "still loading" when the site has not answered, or the document is not ready, by the ceiling', async () => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    cdp.navigate.mockImplementation(() => new Promise(() => undefined))
    const silent = navigateTab(cdp, 'tab', 'https://fixture.test', quick)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(silent).resolves.toEqual({ url: 'https://fixture.test/', state: 'loading' })
    cdp.navigate.mockResolvedValue({ frameId: 'main', loaderId: 'new' })
    const committedOnly = navigateTab(cdp, 'tab', 'https://fixture.test', quick)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(committedOnly).resolves.toEqual({ url: 'https://fixture.test/', state: 'loading' })
    expect(cdp.listeners()).toBe(0)
  })

  it('keeps a load that arrives before the navigate command answers', async () => {
    const cdp = new NavigationTransport()
    cdp.navigate.mockImplementation(async () => {
      cdp.lifecycle('load', 'main', 'old')
      cdp.lifecycle('DOMContentLoaded')
      cdp.lifecycle('load')
      return { frameId: 'main', loaderId: 'new' }
    })
    await expect(navigateTab(cdp, 'tab', 'https://fixture.test', quick)).resolves.toMatchObject({ state: 'ready' })
  })

  it('a same-document navigation is done at once; a person\'s own navigation answers at the commit', async () => {
    const cdp = new NavigationTransport()
    cdp.navigate.mockResolvedValueOnce({ frameId: 'main' })
    await expect(navigateTab(cdp, 'tab', 'https://fixture.test/#hash', quick)).resolves.toMatchObject({ state: 'ready' })
    await expect(navigateTab(cdp, 'tab', 'https://fixture.test', { ...quick, untilCommit: true })).resolves.toEqual({ url: 'https://fixture.test/', state: 'loading' })
  })

  it('a download says so with its name, and a navigation another replaced says where the tab really is', async () => {
    const cdp = new NavigationTransport()
    let where = 'https://fixture.test/before'
    const send = cdp.send.bind(cdp)
    cdp.send = (async <T>(method: string) => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main', url: where } } } as T : send<T>(method)) as typeof cdp.send
    // Chromium drops the navigation and starts a download instead: the tab stays where it was.
    cdp.navigate.mockImplementationOnce(async () => {
      setTimeout(() => cdp.emit('Page.downloadWillBegin', { frameId: 'main', suggestedFilename: 'report.csv' }, 'tab'), 20)
      return { frameId: 'main', loaderId: 'dl', errorText: 'net::ERR_ABORTED' }
    })
    await expect(navigateTab(cdp, 'tab', 'https://fixture.test/report.csv', quick)).resolves.toEqual({ url: 'https://fixture.test/before', state: 'ready', download: { name: 'report.csv' } })
    // Another navigation replaced it: never "ready at the address asked for".
    where = 'https://fixture.test/elsewhere'
    cdp.navigate.mockResolvedValueOnce({ frameId: 'main', loaderId: 'x', errorText: 'net::ERR_ABORTED' })
    await expect(navigateTab(cdp, 'tab', 'https://fixture.test/asked', quick)).resolves.toMatchObject({ url: 'https://fixture.test/elsewhere', replaced: { asked: 'https://fixture.test/asked' } })
    expect(cdp.listeners()).toBe(0)
  })

  it('keeps the main frame\'s own events however many frames the page has', async () => {
    const cdp = new NavigationTransport()
    const send = cdp.send.bind(cdp)
    cdp.send = (async <T>(method: string) => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main', url: 'about:blank' } } } as T : send<T>(method)) as typeof cdp.send
    let outcome: unknown
    const waiting = navigateTab(cdp, 'tab', 'https://fixture.test', quick).then((value) => { outcome = value })
    await flush()
    // A page of 300 frames, each with its own events, before the main frame's.
    for (let frame = 0; frame < 300; frame += 1) {
      for (const name of ['init', 'DOMContentLoaded', 'load']) cdp.lifecycle(name, `child-${frame}`, `loader-${frame}`)
    }
    cdp.lifecycle('DOMContentLoaded')
    cdp.lifecycle('load')
    await waiting
    expect(outcome).toEqual({ url: 'https://fixture.test/', state: 'ready' })
  })

  it('cancels an in-flight navigation and leaves no listener or timer', async () => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    const abort = new AbortController()
    const waiting = expect(navigateTab(cdp, 'tab', 'https://fixture.test', { ...quick, signal: abort.signal })).rejects.toMatchObject({ code: 'cancelled' })
    await flush()
    abort.abort()
    await waiting
    expect(cdp.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('a failed navigation comes back in its class', () => {
  it.each([
    ['net::ERR_NAME_NOT_RESOLVED', 'site_unreachable', 'unreachable'],
    ['net::ERR_BLOCKED_BY_RESPONSE', 'site_blocked', 'blocked'],
    ['net::ERR_UNSAFE_PORT', 'browser_refused', 'browser-refused'],
    ['net::ERR_BLOCKED_BY_CLIENT', 'browser_refused', 'browser-refused'],
    ['net::ERR_CERT_AUTHORITY_INVALID', 'browser_refused', 'browser-refused']
  ])('%s is %s, with Chromium\'s code kept for details', async (errorText, code, kind) => {
    const cdp = new NavigationTransport()
    cdp.navigate.mockResolvedValueOnce({ frameId: 'main', loaderId: 'x', errorText })
    const failed = await navigateTab(cdp, 'tab', 'https://www.fixture.test/a', quick).catch((error: unknown) => error)
    expect(failed).toMatchObject({ code, problem: { kind, code: errorText, host: 'fixture.test' } })
    expect((failed as Error).message).toContain(errorText)
    expect(cdp.listeners()).toBe(0)
  })

  it('says truly what the browser refused: an unsafe port, its own rules, an untrusted certificate, as facts', () => {
    const lines = (code: string) => browserProblemForAgent({ kind: 'browser-refused', reason: code === 'net::ERR_UNSAFE_PORT' ? 'unsafe-port' : code.startsWith('net::ERR_CERT') ? 'certificate' : 'browser-rules', code, host: 'fixture.test' })
    expect(lines('net::ERR_UNSAFE_PORT')).toMatch(/^This browser won't open that address: its port is one browsers refuse \(net::ERR_UNSAFE_PORT\)/)
    expect(lines('net::ERR_BLOCKED_BY_CLIENT')).toMatch(/^This browser's own rules refuse that address/)
    expect(lines('net::ERR_CERT_AUTHORITY_INVALID')).toBe("fixture.test's certificate is not trusted (net::ERR_CERT_AUTHORITY_INVALID), so this browser won't open it.")
    for (const code of ['net::ERR_UNSAFE_PORT', 'net::ERR_BLOCKED_BY_CLIENT', 'net::ERR_CERT_AUTHORITY_INVALID']) expect(lines(code)).not.toMatch(/blocked this browser|try again later|proceed|bypass|ignore|get around|don't|ask the person/i)
  })

  it('an error status with no page is a page the tab shows, with a note of the status: 401, 403, 429, 404 and 5xx alike', async () => {
    const cdp = new NavigationTransport()
    const answered = async (status: number, headers: Record<string, string> = {}) => {
      cdp.navigate.mockImplementationOnce(async () => {
        cdp.emit('Network.responseReceived', { type: 'Document', frameId: 'main', loaderId: `l${status}`, response: { status, headers } }, 'tab')
        return { frameId: 'main', loaderId: `l${status}`, errorText: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' }
      })
      return navigateTab(cdp, 'tab', 'https://fixture.test/x', quick).catch((error: unknown) => error)
    }
    expect(await answered(403)).toEqual({ url: 'https://fixture.test/x', state: 'ready', notes: [{ kind: 'http-status', status: 403 }] })
    expect(await answered(401)).toEqual({ url: 'https://fixture.test/x', state: 'ready', notes: [{ kind: 'http-status', status: 401 }] })
    expect(await answered(429, { 'Retry-After': '30' })).toEqual({ url: 'https://fixture.test/x', state: 'ready', notes: [{ kind: 'http-status', status: 429, retryAfterSeconds: 30 }] })
    expect(await answered(404)).toEqual({ url: 'https://fixture.test/x', state: 'ready', notes: [{ kind: 'http-status', status: 404 }] })
    expect(await answered(503)).toMatchObject({ state: 'ready', notes: [{ kind: 'http-status', status: 503 }] })
    expect(browserNoteForAgent({ kind: 'http-status', status: 429, retryAfterSeconds: 30 })).toBe('The site asked to slow down (HTTP 429, Retry-After 30 s). The page is open.')
    expect(browserNoteForAgent({ kind: 'http-status', status: 404 })).toBe('The page was not found (HTTP 404). It is open.')
    expect(browserNoteForAgent({ kind: 'http-status', status: 500 })).toBe('The site had an error (HTTP 500). The page is open.')
    expect(browserNoteForAgent({ kind: 'http-status', status: 401 })).toBe('The site asks for a sign-in (HTTP 401). The page is open.')
    expect(browserNoteForAgent({ kind: 'http-status', status: 403 })).toBe('The site refused access (HTTP 403). The page is open.')
  })

  it('a page that opened is never a failure: a check, a wall, 401 or 403 open as pages with plain notes', async () => {
    const cdp = new NavigationTransport()
    const open = async (signs: Record<string, unknown>) => {
      const waiting = navigateTab(cdp, 'tab', 'https://fixture.test/account', { ...quick, signs: async () => signs })
      await flush()
      cdp.lifecycle('DOMContentLoaded')
      cdp.lifecycle('load')
      return waiting
    }
    expect(await open({ status: 200, humanCheck: 'page' })).toEqual({ url: 'https://fixture.test/account', state: 'ready', notes: [{ kind: 'human-check', covers: true }] })
    expect(await open({ status: 403, humanCheck: 'page' })).toEqual({ url: 'https://fixture.test/account', state: 'ready', notes: [{ kind: 'human-check', covers: true }, { kind: 'http-status', status: 403 }] })
    expect(await open({ status: 200, consent: 'wall' })).toEqual({ url: 'https://fixture.test/account', state: 'ready', notes: [{ kind: 'consent-wall' }] })
    expect(await open({ status: 403 })).toEqual({ url: 'https://fixture.test/account', state: 'ready', notes: [{ kind: 'http-status', status: 403 }] })
    expect(await open({ status: 401 })).toEqual({ url: 'https://fixture.test/account', state: 'ready', notes: [{ kind: 'http-status', status: 401 }] })
    expect(await open({ status: 401, signInForm: true })).toEqual({ url: 'https://fixture.test/account', state: 'ready', notes: [{ kind: 'sign-in-form' }, { kind: 'http-status', status: 401 }] })
    expect(await open({ status: 200, signInForm: true, title: 'Sign in' })).toEqual({ url: 'https://fixture.test/account', state: 'ready', notes: [{ kind: 'sign-in-form' }] })
    expect(await open({ status: 200, humanCheck: 'part' })).toMatchObject({ state: 'ready', notes: [{ kind: 'human-check' }] })
    expect(await open({ status: 200, consent: 'banner' })).toMatchObject({ state: 'ready', notes: [{ kind: 'cookie-banner' }] })
    expect(await open({ status: 429 })).toMatchObject({ state: 'ready', notes: [{ kind: 'http-status', status: 429 }] })
    // What a page controls alone (its title, its classes) decides nothing.
    expect(await open({ status: 200, title: 'Just a moment...' })).toEqual({ url: 'https://fixture.test/account', state: 'ready' })
    expect(await open({ status: 200, title: 'Welcome' })).toEqual({ url: 'https://fixture.test/account', state: 'ready' })
    // The notes' words are facts about the page: never "don't retry", "get around it" or "ask the person".
    const notes = [{ kind: 'sign-in-form' }, { kind: 'cookie-banner' }, { kind: 'consent-wall' }, { kind: 'human-check' }, { kind: 'human-check', covers: true }, { kind: 'http-status', status: 403 }, { kind: 'http-status', status: 401 }, { kind: 'http-status', status: 429 }] as const
    for (const note of notes) {
      for (const reader of ['agent', 'bot'] as const) expect(browserNoteForAgent(note, reader)).not.toMatch(/retry|stop|work around|get around|ask the person|ask your owner|you may|try once/i)
    }
    expect(browserNoteForAgent({ kind: 'human-check', covers: true })).toBe('A human check covers this page.')
    expect(browserNoteForAgent({ kind: 'consent-wall' })).toBe('A consent dialog covers this page.')
    expect(browserNoteForAgent({ kind: 'sign-in-form' }, 'agent')).toBe('This page shows a sign-in form.')
    expect(browserNoteForAgent({ kind: 'sign-in-form' }, 'bot')).toMatch(/Your owner can sign in here by taking over your browser/)
  })
})

describe('back, forward and reload', () => {
  it('follow the next commit of the main frame to a ready document', async () => {
    const cdp = new NavigationTransport()
    const waiting = navigateHistory(cdp, 'tab', 'reload', 'https://fixture.test/', quick)
    await flush()
    expect(cdp.sent).toContain('Page.reload')
    cdp.committed({ id: 'child', parentId: 'main' })
    cdp.committed({})
    cdp.lifecycle('DOMContentLoaded')
    cdp.lifecycle('load')
    await expect(waiting).resolves.toEqual({ url: 'https://fixture.test/', state: 'ready' })
    expect(cdp.listeners()).toBe(0)
  })

  it('a page that could not be loaded is a site that can\'t be reached; a same-document step is done at once', async () => {
    const cdp = new NavigationTransport()
    const failing = navigateHistory(cdp, 'tab', 'reload', 'https://fixture.test/', quick).catch((error: unknown) => error)
    await flush()
    cdp.committed({ url: 'chrome-error://chromewebdata/', unreachableUrl: 'https://fixture.test/' })
    expect(await failing).toMatchObject({ code: 'site_unreachable', problem: { kind: 'unreachable', host: 'fixture.test' } })
    const within = navigateHistory(cdp, 'tab', 'reload', 'https://fixture.test/', quick)
    await flush()
    cdp.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://fixture.test/#b' }, 'tab')
    await expect(within).resolves.toEqual({ url: 'https://fixture.test/#b', state: 'ready' })
  })
})

describe('the ceiling a navigation waits for its page', () => {
  it('is 15 s until there are recent navigations, then four times their median, between 10 and 45 s', () => {
    const pace = new NavigationPace()
    expect(pace.ceilingMs()).toBe(15_000)
    for (let index = 0; index < 4; index += 1) pace.record(6_000)
    expect(pace.ceilingMs()).toBe(15_000)
    pace.record(6_000)
    expect(pace.ceilingMs()).toBe(24_000)
    for (let index = 0; index < 20; index += 1) pace.record(500)
    expect(pace.ceilingMs()).toBe(10_000)
    for (let index = 0; index < 20; index += 1) pace.record(30_000)
    expect(pace.ceilingMs()).toBe(45_000)
  })

  it('learns from each navigation that reached a ready document', async () => {
    const cdp = new NavigationTransport()
    const pace = new NavigationPace()
    const record = vi.spyOn(pace, 'record')
    const waiting = navigateTab(cdp, 'tab', 'https://fixture.test', { ...quick, pace })
    await flush()
    cdp.lifecycle('DOMContentLoaded')
    cdp.lifecycle('load')
    await waiting
    expect(record).toHaveBeenCalledTimes(1)
  })
})

describe('a connection the site dropped before answering is tried once more', () => {
  /** The site's page opens: its document is ready and loaded as the command answers. */
  const opens = (cdp: NavigationTransport) => async () => {
    cdp.lifecycle('DOMContentLoaded')
    cdp.lifecycle('load')
    return { frameId: 'main', loaderId: 'new' }
  }

  it.each(['net::ERR_CONNECTION_CLOSED', 'net::ERR_CONNECTION_RESET'])('%s, and the page opens on the second try', async (errorText) => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    cdp.navigate.mockResolvedValueOnce({ frameId: 'main', loaderId: 'dropped', errorText }).mockImplementationOnce(opens(cdp))
    const waiting = navigateTab(cdp, 'tab', 'https://fixture.test', quick)
    await vi.advanceTimersByTimeAsync(250)
    await expect(waiting).resolves.toEqual({ url: 'https://fixture.test/', state: 'ready' })
    expect(cdp.navigate).toHaveBeenCalledTimes(2)
    expect(cdp.listeners()).toBe(0)
  })

  it.each([
    ['refused', 'net::ERR_CONNECTION_REFUSED', {}],
    ['a name that does not resolve', 'net::ERR_NAME_NOT_RESOLVED', {}],
    ['a TLS failure', 'net::ERR_SSL_PROTOCOL_ERROR', {}],
    ['a dropped connection with retries off', 'net::ERR_CONNECTION_CLOSED', { retryTransient: false }],
    ['a dropped connection with too little of the ceiling left', 'net::ERR_CONNECTION_CLOSED', { ceilingMs: 700 }]
  ])('is not retried: %s', async (_case, errorText, options) => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    cdp.navigate.mockResolvedValue({ frameId: 'main', loaderId: 'x', errorText })
    const failing = navigateTab(cdp, 'tab', 'https://fixture.test', { ...quick, ...options }).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await failing).toMatchObject({ code: 'site_unreachable', problem: { code: errorText } })
    expect(cdp.navigate).toHaveBeenCalledTimes(1)
  })

  it('is tried only once: a second drop fails', async () => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    cdp.navigate.mockResolvedValue({ frameId: 'main', loaderId: 'x', errorText: 'net::ERR_CONNECTION_RESET' })
    const failing = navigateTab(cdp, 'tab', 'https://fixture.test', quick).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await failing).toMatchObject({ code: 'site_unreachable', problem: { code: 'net::ERR_CONNECTION_RESET' } })
    expect(cdp.navigate).toHaveBeenCalledTimes(2)
  })

  it('both tries share the first one\'s ceiling: a slow setup of the retry is spent from it, not added to it', async () => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    // The retry's setup takes 400ms and the site then never answers: still loading at the 1,000ms ceiling, not at 1,400.
    let setups = 0
    cdp.hold = (method) => method === 'Page.setLifecycleEventsEnabled' && ++setups === 2 ? new Promise((resolve) => setTimeout(resolve, 400)) : undefined
    cdp.navigate.mockResolvedValueOnce({ frameId: 'main', loaderId: 'dropped', errorText: 'net::ERR_CONNECTION_CLOSED' }).mockImplementationOnce(() => new Promise(() => undefined))
    let outcome: unknown
    void navigateTab(cdp, 'tab', 'https://fixture.test', quick).then((value) => { outcome = value })
    await vi.advanceTimersByTimeAsync(990)
    expect(cdp.navigate).toHaveBeenCalledTimes(2)
    expect(outcome).toBeUndefined()
    await vi.advanceTimersByTimeAsync(20)
    expect(outcome).toEqual({ url: 'https://fixture.test/', state: 'loading' })
    expect(cdp.listeners()).toBe(0)
  })

  it.each([
    ['during the wait before the retry', 100, false],
    ['while the retry is being set up', 300, true]
  ])('a navigation that commits in the tab %s is never replaced by the retry', async (_case, commitAtMs, slowSetup) => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    let setups = 0
    if (slowSetup) cdp.hold = (method) => method === 'Page.setLifecycleEventsEnabled' && ++setups === 2 ? new Promise((resolve) => setTimeout(resolve, 200)) : undefined
    cdp.navigate.mockResolvedValue({ frameId: 'main', loaderId: 'dropped', errorText: 'net::ERR_CONNECTION_CLOSED' })
    const failing = navigateTab(cdp, 'tab', 'https://fixture.test', quick).catch((error: unknown) => error)
    // Chromium's own error page for the dropped address does not count as another navigation.
    cdp.committed({ loaderId: 'error-page', url: 'chrome-error://chromewebdata/', unreachableUrl: 'https://fixture.test/' })
    await vi.advanceTimersByTimeAsync(commitAtMs)
    cdp.committed({ loaderId: 'person', url: 'https://elsewhere.test/' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await failing).toMatchObject({ code: 'site_unreachable', problem: { code: 'net::ERR_CONNECTION_CLOSED' } })
    expect(cdp.navigate).toHaveBeenCalledTimes(1)
    expect(cdp.listeners()).toBe(0)
  })

  it('Chromium\'s error page for the dropped address alone does not stop the retry', async () => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    cdp.navigate.mockImplementationOnce(async () => {
      cdp.committed({ loaderId: 'error-page', url: 'chrome-error://chromewebdata/', unreachableUrl: 'https://fixture.test/' })
      return { frameId: 'main', loaderId: 'dropped', errorText: 'net::ERR_CONNECTION_RESET' }
    }).mockImplementationOnce(opens(cdp))
    const waiting = navigateTab(cdp, 'tab', 'https://fixture.test', quick)
    await vi.advanceTimersByTimeAsync(250)
    await expect(waiting).resolves.toEqual({ url: 'https://fixture.test/', state: 'ready' })
    expect(cdp.navigate).toHaveBeenCalledTimes(2)
  })

  it('a cancel during the wait before the retry answers "cancelled" and never retries', async () => {
    vi.useFakeTimers()
    const cdp = new NavigationTransport()
    const abort = new AbortController()
    cdp.navigate.mockResolvedValue({ frameId: 'main', loaderId: 'x', errorText: 'net::ERR_CONNECTION_CLOSED' })
    const failing = navigateTab(cdp, 'tab', 'https://fixture.test', { ...quick, signal: abort.signal }).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(100)
    expect(cdp.navigate).toHaveBeenCalledTimes(1)
    abort.abort()
    expect(await failing).toMatchObject({ code: 'cancelled' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(cdp.navigate).toHaveBeenCalledTimes(1)
    expect(cdp.listeners()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('waiting for a page to load after an action', () => {
  it('ends at once when the navigation stays in the same document (a hash change), not at the ceiling', async () => {
    const cdp = new NavigationTransport()
    const send = cdp.send.bind(cdp)
    cdp.send = (async <T>(method: string) => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main', url: 'https://fixture.test/' } } } as T : send<T>(method)) as typeof cdp.send
    const started = Date.now()
    const waited = waitForLoad(cdp, 'tab', 30_000)
    let done = false
    void waited.then(() => { done = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Another tab's, or a child frame's, hash change leaves it waiting.
    cdp.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://fixture.test/#b' }, 'other')
    cdp.emit('Page.navigatedWithinDocument', { frameId: 'child', url: 'https://ads.test/#x' }, 'tab')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(done).toBe(false)
    cdp.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://fixture.test/#b' }, 'tab')
    await waited
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(cdp.listenerCount('Page.navigatedWithinDocument')).toBe(0)
  })
  it("says whether the page loaded: only its main frame's load counts, and a wait that runs out says no", async () => {
    const cdp = new NavigationTransport()
    const send = cdp.send.bind(cdp)
    cdp.send = (async <T>(method: string) => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main', url: 'https://fixture.test/' } } } as T : send<T>(method)) as typeof cdp.send
    // Nothing loads (a page that hangs, a Back with no history): the wait runs out and confirms nothing.
    expect(await waitForLoad(cdp, 'tab', 50)).toBe(false)
    // A child frame's load, or another tab's, is not this page's.
    const waited = waitForLoad(cdp, 'tab', 200)
    await new Promise((resolve) => setTimeout(resolve, 20))
    cdp.lifecycle('load', 'child')
    cdp.lifecycle('load', 'main', 'new', 'other')
    expect(await waited).toBe(false)
    const loads = waitForLoad(cdp, 'tab', 5_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    cdp.lifecycle('DOMContentLoaded')
    expect(await loads).toBe(true)
    expect(cdp.listeners()).toBe(0)
  })
})
