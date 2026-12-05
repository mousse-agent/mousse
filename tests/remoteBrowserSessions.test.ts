/**
 * The main process's remote browser sessions (issue #2706), with Electron stood in for. A tab of one computer's
 * session never reaches another session's localhost: a page that names a remote session not of its window's profile is
 * refused, never put in the profile's own session; a proxy sign-in is answered only with the credentials of the
 * session's own computer's proxy as the daemon gives them now, so a port a restarted daemon gave to another computer's
 * proxy gets nothing. A tab whose first ask for its proxy failed asks again when its page is loaded again.
 */
import { describe, expect, it, vi } from 'vitest'
import { answerProxyLogin, RemoteBrowserSessions, type BrowserProxyAccess } from '../src/main/browser/remoteBrowserSessions'
import { guestPartition } from '../src/shared/browser/remoteTabs'

type Guard = (details: { url: string; resourceType: string; webContentsId?: number }, callback: (answer: object) => void) => void

/** Electron's sessions, one per partition, and the pages loaded again. */
function electron() {
  const loaded: string[] = []
  /** What each tab shows now (its `getURL`). */
  const shown = new Map<number, string>()
  const sessions = new Map<string, { setProxy: ReturnType<typeof vi.fn>; closeAllConnections: ReturnType<typeof vi.fn>; guard?: Guard; webRequest: object }>()
  const sessionFor = (partition: string) => {
    let session = sessions.get(partition)
    if (!session) {
      const made = {
        setProxy: vi.fn(async () => {}),
        closeAllConnections: vi.fn(async () => {}),
        guard: undefined as Guard | undefined,
        webRequest: { onBeforeRequest: vi.fn((...args: unknown[]) => void (made.guard = (args.length === 1 ? args[0] : args[1]) as Guard)) }
      }
      session = made
      sessions.set(partition, made)
    }
    return session
  }
  return {
    loaded,
    sessionFor,
    request: (partition: string, url: string) =>
      new Promise<object>((resolve) => sessionFor(partition).guard!({ url, resourceType: 'mainFrame', webContentsId: 7 }, resolve)),
    
    shown,
    port: {
      sessionFor: sessionFor as never,
      contentsById: (id: number) => ({ isDestroyed: () => false, getURL: () => shown.get(id) ?? '', loadURL: async (url: string) => void loaded.push(url) }) as never
    }
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const A = 'persist:mousse-profile-default-on-nod_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'persist:mousse-profile-default-on-nod_bbbbbbbbbbbbbbbbbbbbbbbbbb'
const proxy = (port: number, password: string): BrowserProxyAccess => ({ port, username: 'mousse', password })

/** A proxy sign-in a page of `partition` meets at `port`, through the app's `login` handler. */
async function login(remote: RemoteBrowserSessions, e: ReturnType<typeof electron>, partition: string | null, port: number) {
  const event = { preventDefault: vi.fn() }
  const answered = new Promise<string[]>((resolve) => {
    answerProxyLogin(remote, event, partition ? { session: e.sessionFor(partition) } : null, { isProxy: true, host: '127.0.0.1', port }, (...args) => resolve(args as string[]))
    // Left to Electron (not prevented): nothing will call back.
    if (!event.preventDefault.mock.calls.length) resolve(['left'])
  })
  return answered
}

describe('a proxy sign-in of a remote tab', () => {
  it('is answered with its own computer\'s current credentials, and never at a port another computer\'s proxy took', async () => {
    const e = electron()
    const remote = new RemoteBrowserSessions(e.port)
    // Before a daemon restart: A's proxy at 5001, B's at 5002.
    let a = proxy(5001, 'a-1')
    let b = proxy(5002, 'b-1')
    remote.attach(A, async () => a)
    remote.attach(B, async () => b)
    await settle()
    expect(await login(remote, e, A, 5001)).toEqual(['mousse', 'a-1'])
    // After it: B's proxy took 5001, A's is at 5003, each with new credentials. A's session still points at 5001.
    a = proxy(5003, 'a-2')
    b = proxy(5001, 'b-2')
    expect(await login(remote, e, A, 5001)).toEqual([])
    await settle()
    // A's session is set to its own proxy now, and signs in there with its new credentials.
    expect(e.sessionFor(A).setProxy).toHaveBeenLastCalledWith(expect.objectContaining({ proxyRules: '127.0.0.1:5003' }))
    expect(await login(remote, e, A, 5003)).toEqual(['mousse', 'a-2'])
    expect(await login(remote, e, B, 5001)).toEqual(['mousse', 'b-2'])
  })

  it('is cancelled when the daemon cannot say where its computer\'s proxy is', async () => {
    const e = electron()
    const remote = new RemoteBrowserSessions(e.port)
    const ask = vi.fn().mockResolvedValueOnce(proxy(5001, 'a-1')).mockRejectedValue(new Error('offline'))
    remote.attach(A, ask)
    await settle()
    expect(await login(remote, e, A, 5001)).toEqual([])
  })

  it('is left alone for a session that is not a remote one, or with no page to tell its session', async () => {
    const e = electron()
    const remote = new RemoteBrowserSessions(e.port)
    remote.attach(A, async () => proxy(5001, 'a-1'))
    await settle()
    expect(await login(remote, e, 'persist:mousse-profile-default', 5001)).toEqual(['left'])
    expect(await login(remote, e, null, 5001)).toEqual(['left'])
  })
})

describe('a remote tab whose first ask for its proxy failed', () => {
  it('asks again when the guard holds its page, and loads the page once the proxy is set', async () => {
    const e = electron()
    const remote = new RemoteBrowserSessions(e.port)
    const access = proxy(4321, 'secret')
    const ask = vi.fn().mockRejectedValueOnce(new Error('disabled')).mockResolvedValue(access)
    remote.attach(A, ask)
    await settle()
    // The page is held: no proxy yet.
    expect(await e.request(A, 'http://localhost:5173/')).toEqual({ cancel: true })
    expect(e.sessionFor(A).setProxy).not.toHaveBeenCalled()
    remote.loadFailed(A, 7, -20, 'http://localhost:5173/', true)
    await settle()
    expect(ask).toHaveBeenCalledTimes(2)
    expect(e.sessionFor(A).setProxy).toHaveBeenCalledWith(expect.objectContaining({ proxyRules: '127.0.0.1:4321' }))
    expect(e.loaded).toEqual(['http://localhost:5173/'])
  })
})

describe('a page the guard held before the proxy was set', () => {
  it('is not loaded over a page the person went to since', async () => {
    const e = electron()
    const remote = new RemoteBrowserSessions(e.port)
    let release!: (access: BrowserProxyAccess) => void
    remote.attach(A, () => new Promise((resolve) => (release = resolve)))
    expect(await e.request(A, 'http://localhost:5173/')).toEqual({ cancel: true })
    // Before the proxy is set, the tab goes to a site: it passes, and the held page is no longer the tab's.
    expect(await e.request(A, 'https://example.com/')).toEqual({})
    e.shown.set(7, 'https://example.com/')
    release(proxy(5001, 'a-1'))
    await settle()
    expect(e.loaded).toEqual([])
  })
})

describe('the session a guest attaches in', () => {
  const node = 'nod_0123456789abcdefghjkmnpqrs'
  it.each([
    ['the profile\'s own', 'persist:mousse-profile-work', { partition: 'persist:mousse-profile-work' }],
    ['another profile\'s own (a switch in progress)', 'persist:mousse-profile-home', { partition: 'persist:mousse-profile-work' }],
    ['none named', undefined, { partition: 'persist:mousse-profile-work' }],
    ['a remote one of this profile', `persist:mousse-profile-work-on-${node}`, { partition: `persist:mousse-profile-work-on-${node}`, node }],
    ['a remote one of another profile', `persist:mousse-profile-home-on-${node}`, undefined],
    ['a remote one whose node is not an id', 'persist:mousse-profile-work-on-nod_x', undefined],
    ['a remote one with something after the node', `persist:mousse-profile-work-on-${node}-x`, undefined]
  ])('%s', (_what, requested, expected) => {
    expect(guestPartition('Work', requested)).toEqual(expected)
  })

  it('keeps a profile whose own name has "-on-" in its own session', () => {
    expect(guestPartition('on-call', 'persist:mousse-profile-on-call')).toEqual({ partition: 'persist:mousse-profile-on-call' })
  })
})
