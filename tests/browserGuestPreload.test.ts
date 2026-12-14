/**
 * The in-app browser's preload (see tests/browser-passkeys-electron.test.ts for real pages): which sessions get it, and
 * how the correction treats pages whose `PublicKeyCredential` is not Chromium's usual one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OnBeforeSendHeadersListenerDetails } from 'electron'
import { prepareBrowserGuestSession, registerBrowserGuestPreload } from '../src/main/browser/browserGuestPreload'
import { addRequestHeaderRewrite } from '../src/main/browser/requestHeaders'
import {
  limitPasskeyRequestWait,
  PASSKEY_REQUEST_DEADLINE_MS,
  passkeyRequestsNeedDeadline,
  reportPasskeySupportHonestly
} from '../src/shared/browser/passkeyCapabilities'

const ELECTRON_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Mousse/1.2.3 Chrome/140.0.7339.5 Electron/38.1.0 Safari/537.36'
const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

function browserSession() {
  const scripts: Array<{ id: string; type: string; filePath: string }> = []
  let userAgent = ELECTRON_UA
  let listener: ((details: OnBeforeSendHeadersListenerDetails, callback: (response: { requestHeaders: Record<string, string> }) => void) => void) | undefined
  const permissions: { request: Array<(...args: unknown[]) => void>; check: Array<(...args: unknown[]) => boolean> } = { request: [], check: [] }
  return {
    scripts,
    permissions,
    setPermissionRequestHandler: vi.fn((handler: (...args: unknown[]) => void) => { permissions.request.push(handler) }),
    setPermissionCheckHandler: vi.fn((handler: (...args: unknown[]) => boolean) => { permissions.check.push(handler) }),
    webRequest: { onBeforeSendHeaders: vi.fn((next: typeof listener) => { listener = next }) },
    /** The headers a request to `url` goes out with. */
    send(url: string, requestHeaders: Record<string, string>): Record<string, string> {
      let sent: Record<string, string> | undefined
      listener!({ url, requestHeaders } as OnBeforeSendHeadersListenerDetails, (response) => { sent = response.requestHeaders })
      return sent!
    },
    getUserAgent: () => userAgent,
    setUserAgent: vi.fn((next: string) => { userAgent = next }),
    getPreloadScripts: () => scripts,
    registerPreloadScript: vi.fn((script: { id?: string; type: 'frame' | 'service-worker'; filePath: string }) => {
      scripts.push({ id: script.id ?? 'random', type: script.type, filePath: script.filePath })
      return script.id ?? 'random'
    })
  }
}

describe('which in-app browser sessions get the preload', () => {
  it.each([
    ['Linux', 'linux', 1],
    ['macOS', 'darwin', 1],
    // Electron hands passkey requests to Windows' own window, which does phone sign-in and Windows Hello.
    ['Windows', 'win32', 0]
  ])('%s', (_name, platform, count) => {
    const target = browserSession()
    registerBrowserGuestPreload(target, '/app/out/preload/browserGuest.cjs', platform)
    // A second tab of the same session, or the window opened again, adds nothing.
    registerBrowserGuestPreload(target, '/app/out/preload/browserGuest.cjs', platform)
    expect(target.scripts).toEqual(count ? [{ id: 'mousse-browser-guest', type: 'frame', filePath: '/app/out/preload/browserGuest.cjs' }] : [])
  })
})

describe('readying an in-app browser session', () => {
  const options = { filePath: '/app/out/preload/browserGuest.cjs', platform: 'linux', chromeVersion: '140.0.7339.5' }

  it('a profile, bot, remote or fallback session sends Chrome\'s reduced User-Agent and gets the preload, once', () => {
    const target = browserSession()
    prepareBrowserGuestSession(target as never, options)
    prepareBrowserGuestSession(target as never, options)
    expect(target.getUserAgent()).toBe(CHROME_UA)
    expect(target.setUserAgent).toHaveBeenCalledTimes(1)
    expect(target.webRequest.onBeforeSendHeaders).toHaveBeenCalledTimes(1)
    expect(target.scripts).toHaveLength(1)
  })

  it('adds the client hints a tab\'s navigation lacks, and leaves the ones Chromium sent', () => {
    const target = browserSession()
    prepareBrowserGuestSession(target as never, options)
    expect(target.send('https://accounts.example/', { 'User-Agent': CHROME_UA })).toEqual({
      'User-Agent': CHROME_UA,
      'Sec-CH-UA': '"Not=A?Brand";v="24", "Chromium";v="140"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"Linux"'
    })
    const fromChromium = { 'sec-ch-ua': 'chromium value', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Linux"' }
    expect(target.send('https://accounts.example/api', fromChromium)).toEqual(fromChromium)
  })

  it('keeps a header rewrite added to the same session before or after it', () => {
    const target = browserSession()
    addRequestHeaderRewrite(target as never, (_details, headers) => ({ ...headers, 'X-Before': '1' }))
    prepareBrowserGuestSession(target as never, options)
    addRequestHeaderRewrite(target as never, () => { throw new Error('broken rewrite') })
    addRequestHeaderRewrite(target as never, (_details, headers) => ({ ...headers, 'X-After': '1' }))
    const sent = target.send('https://example.com/', {})
    expect(sent).toMatchObject({ 'X-Before': '1', 'X-After': '1', 'Sec-CH-UA-Mobile': '?0' })
    expect(target.webRequest.onBeforeSendHeaders).toHaveBeenCalledTimes(1)
  })
})

describe('the permissions an in-app browser page gets', () => {
  const options = { filePath: '/app/out/preload/browserGuest.cjs', platform: 'linux', chromeVersion: '140.0.7339.5' }
  const allowed = ['clipboard-sanitized-write', 'fullscreen', 'pointerLock', 'local-network-access', 'local-network', 'loopback-network']
  const denied = [
    'notifications', 'media', 'geolocation', 'clipboard-read', 'display-capture', 'midi', 'midiSysex', 'mediaKeySystem', 'hid', 'serial',
    'usb', 'idle-detection', 'keyboardLock', 'openExternal', 'speaker-selection', 'storage-access', 'top-level-storage-access',
    'window-management', 'fileSystem', 'deprecated-sync-clipboard-read', 'unknown'
  ]

  function answers(target: ReturnType<typeof browserSession>, permission: string) {
    let requested: boolean | undefined
    target.permissions.request[0]!(null, permission, (granted: boolean) => { requested = granted }, {})
    return { requested, checked: target.permissions.check[0]!(null, permission, 'https://accounts.example', {}) }
  }

  it('allows only the listed permissions, and a request and a query answer the same', () => {
    const target = browserSession()
    prepareBrowserGuestSession(target as never, options)
    for (const permission of allowed) expect(answers(target, permission), permission).toEqual({ requested: true, checked: true })
    for (const permission of denied) expect(answers(target, permission), permission).toEqual({ requested: false, checked: false })
  })

  it('sets each handler once when the session is readied again', () => {
    const target = browserSession()
    prepareBrowserGuestSession(target as never, options)
    prepareBrowserGuestSession(target as never, options)
    expect(target.permissions.request).toHaveLength(1)
    expect(target.permissions.check).toHaveLength(1)
  })
})

describe('the correction on pages Chromium did not shape as usual', () => {
  const global = globalThis as { PublicKeyCredential?: unknown }
  afterEach(() => { delete global.PublicKeyCredential })

  it('leaves a page without PublicKeyCredential (not a secure context) as it is', () => {
    expect(() => reportPasskeySupportHonestly()).not.toThrow()
    expect(global.PublicKeyCredential).toBeUndefined()
  })

  it('adds no capability the browser did not report', async () => {
    global.PublicKeyCredential = { getClientCapabilities: async () => ({ hybridTransport: true, relatedOrigins: true }) }
    reportPasskeySupportHonestly()
    const credential = global.PublicKeyCredential as { getClientCapabilities(): Promise<object>; isConditionalMediationAvailable?: unknown }
    expect(await credential.getClientCapabilities()).toEqual({ hybridTransport: false, relatedOrigins: true })
    expect(credential.isConditionalMediationAvailable).toBeUndefined()
  })

  it('keeps a page working whose PublicKeyCredential cannot be changed', async () => {
    const frozen = Object.freeze({ isConditionalMediationAvailable: async () => true })
    global.PublicKeyCredential = frozen
    expect(() => reportPasskeySupportHonestly()).not.toThrow()
    expect(await frozen.isConditionalMediationAvailable()).toBe(true)
  })
})

describe('the passkey request deadline', () => {
  /** A `navigator.credentials` whose requests wait until cancelled, as Chromium's do with nothing on screen to answer them. */
  function hangingCredentials() {
    const seen: Array<{ name: string; signal?: AbortSignal; aborted?: unknown }> = []
    const request = (name: string) => function (options?: { signal?: AbortSignal }) {
      const entry: { name: string; signal?: AbortSignal; aborted?: unknown } = { name, signal: options?.signal }
      seen.push(entry)
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => { entry.aborted = options.signal!.reason; reject(options.signal!.reason) })
      })
    }
    class CredentialsContainer {}
    Object.assign(CredentialsContainer.prototype, { get: request('get'), create: request('create') })
    return { credentials: new CredentialsContainer() as { get(o?: object): Promise<unknown>; create(o?: object): Promise<unknown> }, seen }
  }

  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  function install() {
    vi.useFakeTimers()
    const fake = hangingCredentials()
    vi.stubGlobal('navigator', { credentials: fake.credentials })
    limitPasskeyRequestWait(PASSKEY_REQUEST_DEADLINE_MS)
    return fake
  }

  async function outcome(pending: Promise<unknown>, ms: number): Promise<unknown> {
    let result: unknown = 'still waiting'
    pending.then((value) => { result = value }, (error: unknown) => { result = error })
    await vi.advanceTimersByTimeAsync(ms)
    return result
  }

  it.each(['get', 'create'] as const)('a passkey %s with nothing to answer it fails with NotAllowedError at the deadline, and is cancelled', async (name) => {
    const fake = install()
    const pending = fake.credentials[name]({ publicKey: { challenge: new Uint8Array(32) } })
    expect(await outcome(pending, PASSKEY_REQUEST_DEADLINE_MS - 1)).toBe('still waiting')
    const error = await outcome(pending, 1)
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe('NotAllowedError')
    // The browser's own request is cancelled too, so the next one is not refused as already pending.
    expect(fake.seen[0].aborted).toBe(error)
  })

  it.each([
    ['a password or federated request', { password: true }],
    ['a request with no options', undefined],
    ['passkey autofill, which waits for the person by design', { publicKey: {}, mediation: 'conditional' }]
  ])('leaves %s waiting as the browser does', async (_name, options) => {
    const fake = install()
    const pending = fake.credentials.get(options)
    expect(await outcome(pending, 10 * PASSKEY_REQUEST_DEADLINE_MS)).toBe('still waiting')
    expect(fake.seen[0].signal).toBe((options as { signal?: AbortSignal } | undefined)?.signal)
  })

  it('passes on an answer that comes before the deadline', async () => {
    vi.useFakeTimers()
    class CredentialsContainer {}
    Object.assign(CredentialsContainer.prototype, { get: () => new Promise((resolve) => setTimeout(() => resolve('credential'), 3000)) })
    vi.stubGlobal('navigator', { credentials: new CredentialsContainer() })
    limitPasskeyRequestWait(PASSKEY_REQUEST_DEADLINE_MS)
    const pending = (navigator as unknown as { credentials: { get(o: object): Promise<unknown> } }).credentials.get({ publicKey: {} })
    expect(await outcome(pending, 3000)).toBe('credential')
    // Nothing fires later.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a page that cancels its own request gets its own reason', async () => {
    const fake = install()
    const controller = new AbortController()
    const pending = fake.credentials.get({ publicKey: {}, signal: controller.signal })
    const reason = new DOMException('page gave up', 'AbortError')
    controller.abort(reason)
    expect(await outcome(pending, 0)).toBe(reason)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([['Linux', 'linux', true], ['macOS', 'darwin', true], ['Windows, whose own passkey window answers', 'win32', false]])(
    'applies on %s: %s',
    (_name, platform, applies) => expect(passkeyRequestsNeedDeadline(platform)).toBe(applies)
  )
})
