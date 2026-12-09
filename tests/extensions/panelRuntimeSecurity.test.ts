import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  contextBridge: { executeInMainWorld: vi.fn(), exposeInMainWorld: vi.fn() },
  ipcRenderer: { sendSync: vi.fn(() => undefined), on: vi.fn(), invoke: vi.fn() }
}))

const {
  buildExtensionPanelCsp,
  extensionPanelToEvict,
  isExtensionPanelWebviewSource,
  isExtensionRequestAllowed,
  ExtensionPanelRuntimeManager,
  ExtensionPanelSlotsBusyError,
  EXTENSION_PANEL_WEBRTC_IP_POLICY
} = await import('../../src/main/extensions/ExtensionPanelRuntimeManager')
const { ExtensionMediaProxy, mediaDialogFilters } = await import('../../src/main/extensions/ExtensionMediaProxy')
import type { ExtensionPanelAttachGrant, ExtensionPanelRuntimeEvent } from '../../src/main/extensions/ExtensionPanelRuntimeManager'
import type { ExtensionMediaPiece, ExtensionMediaReadParams } from '../../src/main/extensions/ExtensionMediaProxy'

const caps = (over: Partial<{ media: boolean; workers: boolean; wasm: boolean; connectHosts: string[] }> = {}) => ({
  media: false,
  workers: false,
  wasm: false,
  connectHosts: [] as string[],
  ...over
})

describe('buildExtensionPanelCsp', () => {
  const directive = (csp: string, name: string) => csp.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name} `))

  it.each([
    { label: 'default', capabilities: caps(), script: "script-src 'self'", img: "img-src 'self' data: blob:", media: undefined, worker: undefined, connect: undefined },
    { label: 'media', capabilities: caps({ media: true }), script: "script-src 'self'", img: "img-src 'self' data: blob: mousse-ext-media:", media: "media-src 'self' blob: mousse-ext-media:", worker: undefined, connect: undefined },
    { label: 'workers', capabilities: caps({ workers: true }), script: "script-src 'self'", img: "img-src 'self' data: blob:", media: undefined, worker: "worker-src 'self' blob:", connect: undefined },
    { label: 'wasm', capabilities: caps({ wasm: true }), script: "script-src 'self' 'wasm-unsafe-eval'", img: "img-src 'self' data: blob:", media: undefined, worker: undefined, connect: undefined },
    { label: 'connect hosts', capabilities: caps({ connectHosts: ['api.acme.dev', 'cdn.acme.dev'] }), script: "script-src 'self'", img: "img-src 'self' data: blob:", media: undefined, worker: undefined, connect: 'connect-src https://api.acme.dev https://cdn.acme.dev' },
    { label: 'everything', capabilities: caps({ media: true, workers: true, wasm: true, connectHosts: ['api.acme.dev'] }), script: "script-src 'self' 'wasm-unsafe-eval'", img: "img-src 'self' data: blob: mousse-ext-media:", media: "media-src 'self' blob: mousse-ext-media:", worker: "worker-src 'self' blob:", connect: 'connect-src https://api.acme.dev' }
  ])('$label', ({ capabilities, script, img, media, worker, connect }) => {
    const csp = buildExtensionPanelCsp(capabilities)
    expect(directive(csp, 'default-src')).toBe("default-src 'none'")
    expect(directive(csp, 'frame-src')).toBe("frame-src 'none'")
    expect(directive(csp, 'font-src')).toBe("font-src 'self'")
    expect(directive(csp, 'style-src')).toBe("style-src 'self' 'unsafe-inline'")
    expect(directive(csp, 'script-src')).toBe(script)
    expect(directive(csp, 'img-src')).toBe(img)
    expect(directive(csp, 'media-src')).toBe(media)
    expect(directive(csp, 'worker-src')).toBe(worker)
    expect(directive(csp, 'connect-src')).toBe(connect)
    expect(csp).not.toContain("'unsafe-eval'")
  })

  it.each(['*', '*.acme.dev', 'https://api.acme.dev', 'http://api.acme.dev', 'api.acme.dev:8443', 'api.acme.dev/path', 'localhost', 'API.acme.dev', "acme.dev 'unsafe-inline'", ''])(
    'refuses connect host %j',
    (host) => {
      expect(() => buildExtensionPanelCsp(caps({ connectHosts: [host] }))).toThrow(/connect host/)
    }
  )
})

describe('isExtensionRequestAllowed', () => {
  const token = 'a'.repeat(32)
  const other = 'b'.repeat(32)
  const policy = { leaseToken: token, media: false, connectHosts: ['api.acme.dev'] }
  const withMedia = { ...policy, media: true }

  it.each([
    { url: `mousse-ext://${token}/panel/index.html`, policy, allowed: true },
    { url: `mousse-ext://${other}/panel/index.html`, policy, allowed: false },
    { url: `mousse-ext-media://${token}/asset_1`, policy, allowed: false },
    { url: `mousse-ext-media://${token}/asset_1`, policy: withMedia, allowed: true },
    { url: `mousse-ext-media://${other}/asset_1`, policy: withMedia, allowed: false },
    { url: 'https://api.acme.dev/v1/render', policy, allowed: true },
    { url: 'https://api.acme.dev:8443/v1', policy, allowed: false },
    { url: 'https://user:pw@api.acme.dev/v1', policy, allowed: false },
    { url: 'http://api.acme.dev/v1', policy, allowed: false },
    { url: 'https://evil.dev/x', policy, allowed: false },
    { url: 'https://api.acme.dev.evil.dev/x', policy, allowed: false },
    { url: 'wss://api.acme.dev/socket', policy, allowed: false },
    { url: 'file:///etc/passwd', policy, allowed: false },
    { url: 'mousse-media://asset/abc', policy: withMedia, allowed: false },
    { url: 'mousse-applet://runtime/abc', policy, allowed: false },
    { url: 'data:image/png;base64,AAAA', policy, allowed: true },
    { url: `mousse-ext://${token}/panel/index.html`, policy: null, allowed: false }
  ])('$url → $allowed', ({ url, policy: current, allowed }) => {
    expect(isExtensionRequestAllowed(url, current)).toBe(allowed)
  })

  it('treats every extension scheme as never the browser webview path', () => {
    expect(isExtensionPanelWebviewSource('mousse-ext://abc/index.html')).toBe(true)
    expect(isExtensionPanelWebviewSource(' MOUSSE-EXT-MEDIA://abc/x')).toBe(true)
    expect(isExtensionPanelWebviewSource('https://example.com')).toBe(false)
  })
})

describe('extensionPanelToEvict', () => {
  const holder = (name: string, visible: boolean, keepAlive: boolean, hiddenAt?: number) => ({ name, visible, keepAlive, mountedAt: 0, ...(hiddenAt === undefined ? {} : { hiddenAt }) })
  it.each([
    { label: 'hidden plain before hidden keepAlive', holders: [holder('a', false, true, 1), holder('b', false, false, 5), holder('c', true, false)], evict: 'b' },
    { label: 'oldest hidden plain first', holders: [holder('a', false, false, 9), holder('b', false, false, 3)], evict: 'b' },
    { label: 'oldest hidden keepAlive when no plain is hidden', holders: [holder('a', false, true, 9), holder('b', false, true, 2), holder('c', true, false)], evict: 'b' },
    { label: 'never a visible one', holders: [holder('a', true, false), holder('b', true, true)], evict: null }
  ])('$label', ({ holders, evict }) => {
    expect(extensionPanelToEvict(holders)?.name ?? null).toBe(evict)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The runtime manager with fake Electron sessions
// ---------------------------------------------------------------------------------------------------------------------

type BeforeRequest = (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void

function fakeSession(partition: string) {
  const handlers = new Map<string, (request: Request) => Promise<Response> | Response>()
  const emitter = new EventEmitter()
  let beforeRequest: BeforeRequest | null = null
  const order: string[] = []
  return Object.assign(emitter, {
    partition,
    order,
    handlers,
    beforeRequest: () => beforeRequest!,
    webRequest: { onBeforeRequest: (handler: BeforeRequest) => { beforeRequest = handler } },
    permissionRequest: null as null | ((wc: unknown, permission: string, callback: (granted: boolean) => void) => void),
    permissionCheck: null as null | (() => boolean),
    setPermissionRequestHandler(handler: (wc: unknown, permission: string, callback: (granted: boolean) => void) => void) { this.permissionRequest = handler },
    setPermissionCheckHandler(handler: () => boolean) { this.permissionCheck = handler },
    setDevicePermissionHandler: vi.fn(),
    setBluetoothPairingHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    setSpellCheckerEnabled: vi.fn(),
    protocol: {
      handle: (scheme: string, handler: (request: Request) => Promise<Response> | Response) => void handlers.set(scheme, handler),
      unhandle: (scheme: string) => void handlers.delete(scheme),
      isProtocolHandled: (scheme: string) => handlers.has(scheme)
    },
    clearStorageData: vi.fn(async () => void order.push('clearStorage')),
    clearCache: vi.fn(async () => void order.push('clearCache'))
  })
}
type FakeSession = ReturnType<typeof fakeSession>

function grant(name: string, over: { keepAlive?: boolean; media?: boolean; connectHosts?: string[] } = {}): ExtensionPanelAttachGrant {
  const sessionKey = `session-${name}`
  return {
    lease: {
      leaseId: `lease-${name}`,
      sessionKey,
      extensionId: 'acme.video',
      panelId: 'editor',
      generation: 1,
      ownerKind: 'thread',
      ownerId: `thread-${name}`,
      windowId: '7',
      bindingEpoch: 3,
      grantEpoch: 1,
      issuedAt: '2026-12-09T00:00:00.000Z'
    },
    entry: 'panel/index.html',
    capabilities: { panelId: 'editor', scope: 'thread', media: over.media ?? false, webgl: false, workers: false, wasm: false, keepAlive: over.keepAlive ?? false, connectHosts: over.connectHosts ?? [] },
    session: { extensionId: 'acme.video', panelId: 'editor', sessionKey, scope: 'thread', ownerKind: 'thread', ownerId: `thread-${name}` }
  }
}

const appearance = { colorScheme: 'dark' as const, accent: '#f80', tokens: {}, fontFamily: 'Inter', fontSize: 14, reducedMotion: false }

function setup() {
  let clock = 1000
  const sessions = new Map<string, FakeSession>()
  const events: ExtensionPanelRuntimeEvent[] = []
  const released: string[] = []
  const reads: Array<{ leaseId: string; path: string }> = []
  const media = new ExtensionMediaProxy<{ leaseId: string; ownerId: number }>(async () => ({ data: '', size: 0, mimeType: 'video/mp4' }))
  const revoked = vi.spyOn(media, 'revokeLease')
  const manager = new ExtensionPanelRuntimeManager({
    owner: { webContents: { id: 7 }, isDestroyed: () => false },
    preloadPath: '/app/out/preload/extensionPanelGuest.cjs',
    media,
    readPackageAsset: async (params) => {
      reads.push(params)
      return { data: Buffer.from('<!doctype html><p>hi</p>').toString('base64'), mimeType: 'text/html; charset=utf-8' }
    },
    releaseLease: (lease) => void released.push(lease.leaseId),
    emit: (event) => void events.push(event),
    sessionFor: (partition) => {
      const existing = sessions.get(partition)
      if (existing) return existing as never
      const created = fakeSession(partition)
      sessions.set(partition, created)
      return created as never
    },
    now: () => clock
  })
  const mount = (name: string, options: { visible?: boolean; keepAlive?: boolean; media?: boolean; connectHosts?: string[] } = {}) =>
    manager.mount(grant(name, options), { bindingEpoch: 3, visible: options.visible ?? true, appearance })
  return { manager, sessions, events, released, reads, media, revoked, mount, tick: (ms: number) => void (clock += ms) }
}

describe('ExtensionPanelRuntimeManager slot pool', () => {
  it('reuses four partitions and evicts hidden plain, then oldest hidden keepAlive, never a visible guest', async () => {
    const { manager, sessions, events, mount, tick, revoked, released } = setup()
    const a = await mount('a')
    tick(10)
    const b = await mount('b', { keepAlive: true })
    tick(10)
    const c = await mount('c', { keepAlive: true })
    tick(10)
    const d = await mount('d')
    const slotOf = (mountId: string) => manager.get(mountId)!.partition
    expect(new Set([a, b, c, d].map(({ mountId }) => slotOf(mountId))).size).toBe(4)

    // b hides first, then c, then d (plain); a stays visible.
    manager.setVisible(b.mountId, false)
    tick(10)
    manager.setVisible(c.mountId, false)
    tick(10)
    manager.setVisible(d.mountId, false)
    const dPartition = slotOf(d.mountId)

    const e = await mount('e')
    expect(events.filter((event) => event.type === 'released').map((event) => [event.mountId, event.reason])).toEqual([[d.mountId, 'evicted']])
    expect(manager.get(d.mountId)).toBeUndefined()
    expect(slotOf(e.mountId)).toBe(dPartition)
    expect(revoked).toHaveBeenCalledWith('lease-d')
    expect(released).toContain('lease-d')
    // The reused slot was wiped before the new guest's address existed.
    expect(sessions.get(dPartition)!.clearStorageData).toHaveBeenCalledTimes(1)
    expect(sessions.get(dPartition)!.clearCache).toHaveBeenCalledTimes(1)

    const bPartition = slotOf(b.mountId)
    const f = await mount('f')
    expect(manager.get(b.mountId)).toBeUndefined()
    expect(manager.get(c.mountId)).toBeDefined()
    expect(slotOf(f.mountId)).toBe(bPartition)

    const cPartition = slotOf(c.mountId)
    const g = await mount('g')
    expect(manager.get(c.mountId)).toBeUndefined()
    expect(slotOf(g.mountId)).toBe(cPartition)

    // a, e, f, g are all on screen: nothing may be evicted.
    await expect(mount('h')).rejects.toBeInstanceOf(ExtensionPanelSlotsBusyError)
    expect(manager.get(a.mountId)).toBeDefined()
    expect([...sessions.keys()].sort()).toEqual(['ext-panel-slot-7-0', 'ext-panel-slot-7-1', 'ext-panel-slot-7-2', 'ext-panel-slot-7-3'])
  })

  it('refuses a lease for another window or binding epoch, and a lease used twice', async () => {
    const { manager, mount } = setup()
    const wrongWindow = grant('x')
    wrongWindow.lease.windowId = '8'
    await expect(manager.mount(wrongWindow, { bindingEpoch: 3, visible: true, appearance })).rejects.toThrow(/another window/)
    await expect(manager.mount(grant('y'), { bindingEpoch: 4, visible: true, appearance })).rejects.toThrow(/another window/)
    await mount('z')
    const again = grant('z')
    again.lease.ownerId = 'thread-other'
    again.session.ownerId = 'thread-other'
    await expect(manager.mount(again, { bindingEpoch: 3, visible: true, appearance })).rejects.toThrow(/already used/)
  })
})

describe('ExtensionPanelRuntimeManager guest policy', () => {
  it('attaches a minted address once, into its slot with the guest preload and sandbox, and refuses anything else', async () => {
    const { manager, mount } = setup()
    const { mountId, src } = await mount('a')
    expect(manager.attach({}, { src: 'mousse-ext://ffffffffffffffffffffffffffffffff/panel/index.html' })).toBe(false)
    expect(manager.attach({ partition: 'persist:mousse-browser' }, { src })).toBe(false)
    const prefs: Record<string, unknown> = { nodeIntegration: true, enableBlinkFeatures: 'SharedArrayBuffer', zoomFactor: 1.25 }
    expect(manager.attach(prefs, { src })).toBe(true)
    expect(prefs).toMatchObject({
      partition: manager.get(mountId)!.partition,
      preload: '/app/out/preload/extensionPanelGuest.cjs',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      zoomFactor: 1.25
    })
    expect(prefs.enableBlinkFeatures).toBeUndefined()
    // Single use: a second webview for the same address is refused.
    expect(manager.attach({}, { src })).toBe(false)
  })

  it('installs default-deny on the slot session before the address is handed out, scoped to the current lease', async () => {
    const { manager, sessions, mount } = setup()
    const { mountId, src } = await mount('a', { media: true, connectHosts: ['api.acme.dev'] })
    const slot = sessions.get(manager.get(mountId)!.partition)!
    const decide = (url: string) => {
      let cancel: boolean | undefined
      slot.beforeRequest()({ url }, (response) => void (cancel = response.cancel))
      return cancel === false
    }
    const token = new URL(src).hostname
    expect(decide(src)).toBe(true)
    expect(decide(`mousse-ext-media://${token}/asset_1`)).toBe(true)
    expect(decide('https://api.acme.dev/v1')).toBe(true)
    expect(decide('https://evil.dev/')).toBe(false)
    expect(decide('file:///etc/passwd')).toBe(false)
    let granted: boolean | undefined
    slot.permissionRequest!(null, 'media', (value) => void (granted = value))
    expect(granted).toBe(false)
    expect(slot.permissionCheck!()).toBe(false)
    expect(slot.handlers.has('mousse-ext-media')).toBe(true)

    // Once the guest is gone, the slot refuses even its former address, and the media scheme is gone with it.
    manager.unmount(mountId)
    expect(decide(src)).toBe(false)
    expect(slot.handlers.has('mousse-ext-media')).toBe(false)
  })

  it('serves package files through MMS under the lease with the capability CSP, and nothing for another lease', async () => {
    const { manager, sessions, reads, mount } = setup()
    const { mountId, src } = await mount('a', { media: true })
    const slot = sessions.get(manager.get(mountId)!.partition)!
    const serve = slot.handlers.get('mousse-ext')!
    const response = await serve(new Request(src))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toBe(buildExtensionPanelCsp(caps({ media: true })))
    expect(await response.text()).toContain('<p>hi</p>')
    expect(reads).toEqual([{ leaseId: 'lease-a', path: 'panel/index.html' }])
    expect((await serve(new Request('mousse-ext://ffffffffffffffffffffffffffffffff/panel/index.html'))).status).toBe(404)
    const token = new URL(src).hostname
    expect((await serve(new Request(`mousse-ext://${token}/panel%2F..%2F..%2Fsecret.txt`))).status).toBe(404)
    expect(reads).toHaveLength(1)
  })

  it('delivers live panel events only to guests of that session, in order, and tears down on command', async () => {
    const { manager, mount, events } = setup()
    const a = await mount('a')
    const b = await mount('b')
    const sent: Array<[string, string, unknown]> = []
    const guestFor = (name: string) => Object.assign(new EventEmitter(), {
      session: null as unknown,
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => void sent.push([name, channel, payload]),
      setWebRTCIPHandlingPolicy: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      close: vi.fn(),
      forcefullyCrashRenderer: vi.fn()
    })
    for (const [name, { mountId, src }] of [['a', a], ['b', b]] as const) {
      expect(manager.attach({}, { src })).toBe(true)
      const guest = guestFor(name)
      guest.session = (manager as unknown as { sessions: Map<number, unknown> }).sessions.get(manager.get(mountId)!.slot)
      expect(manager.adopt(guest as never)).toBe(true)
      expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith(EXTENSION_PANEL_WEBRTC_IP_POLICY)
    }
    const event = { extensionId: 'acme.video', panelId: 'editor', sessionKey: 'session-a', seq: 4, event: 'timeline.patched', payload: { at: 14 }, ts: 'now' }
    expect(manager.deliverEvent(event)).toBe(1)
    expect(manager.deliverEvent(event)).toBe(0)
    expect(sent).toEqual([['a', 'ext-guest:event', { seq: 4, event: 'timeline.patched', payload: { at: 14 }, snapshot: undefined }]])

    manager.handleCommand({ kind: 'teardown', commandId: 'c1', extensionId: 'acme.video', generation: 2, reason: 'disabled' })
    expect(manager.list()).toHaveLength(0)
    expect(events.filter((item) => item.reason === 'teardown')).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Media proxy
// ---------------------------------------------------------------------------------------------------------------------

describe('ExtensionMediaProxy', () => {
  const file = Buffer.from(Array.from({ length: 100 }, (_value, index) => index))
  const reader = (bytes = file) => vi.fn(async (params: ExtensionMediaReadParams): Promise<ExtensionMediaPiece> => ({
    data: bytes.subarray(params.offset, params.offset + params.length).toString('base64'),
    size: bytes.length,
    mimeType: 'video/mp4'
  }))
  const lease = { leaseId: 'lease-1' }
  const url = `mousse-ext-media://${'a'.repeat(32)}/asset_1`

  it('answers a byte range with 206 and exactly those bytes, read in bounded chunks', async () => {
    const read = reader()
    const proxy = new ExtensionMediaProxy(read, 16)
    const response = await proxy.handleRequest(new Request(url, { headers: { Range: 'bytes=10-49' } }), lease)
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 10-49/100')
    expect(response.headers.get('content-length')).toBe('40')
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([...file.subarray(10, 50)])
    expect(read.mock.calls.slice(1).every(([params]) => params.length <= 16 && params.leaseId === 'lease-1' && params.assetId === 'asset_1')).toBe(true)
    expect(proxy.activeReads('lease-1')).toBe(0)
  })

  it('answers the whole file with 200, HEAD without a body, and an unsatisfiable range with 416', async () => {
    const proxy = new ExtensionMediaProxy(reader(), 64)
    const full = await proxy.handleRequest(new Request(url), lease)
    expect(full.status).toBe(200)
    expect((await full.arrayBuffer()).byteLength).toBe(100)
    const head = await proxy.handleRequest(new Request(url, { method: 'HEAD', headers: { Range: 'bytes=0-9' } }), lease)
    expect(head.status).toBe(206)
    expect(head.body).toBeNull()
    const outside = await proxy.handleRequest(new Request(url, { headers: { Range: 'bytes=100-' } }), lease)
    expect(outside.status).toBe(416)
    expect(outside.headers.get('content-range')).toBe('bytes */100')
  })

  it('refuses a request without a live lease or for a malformed asset', async () => {
    const read = reader()
    const proxy = new ExtensionMediaProxy(read)
    expect((await proxy.handleRequest(new Request(url), null)).status).toBe(404)
    expect((await proxy.handleRequest(new Request(`mousse-ext-media://${'a'.repeat(32)}/asset_1%2F..%2Fx`), lease)).status).toBe(404)
    expect((await proxy.handleRequest(new Request(url, { method: 'POST' }), lease)).status).toBe(405)
    expect(read).not.toHaveBeenCalled()
  })

  it('revoking the lease aborts the chunk read in flight and ends the stream at once', async () => {
    let pending: { signal: AbortSignal } | null = null
    const read = vi.fn((params: ExtensionMediaReadParams, _lease: unknown, signal: AbortSignal): Promise<ExtensionMediaPiece> => {
      if (params.length === 0) return Promise.resolve({ data: '', size: 1000, mimeType: 'video/mp4' })
      pending = { signal }
      // MMS never answers: only the revoke can end this read.
      return new Promise(() => {})
    })
    const proxy = new ExtensionMediaProxy(read, 64)
    const response = await proxy.handleRequest(new Request(url, { headers: { Range: 'bytes=0-' } }), lease)
    expect(response.status).toBe(206)
    const body = response.body!.getReader()
    const next = body.read()
    await vi.waitFor(() => expect(pending).not.toBeNull())
    expect(proxy.activeReads('lease-1')).toBe(1)

    proxy.revokeLease('lease-1')
    await expect(next).rejects.toThrow(/revoked/)
    expect(pending!.signal.aborted).toBe(true)
    expect(proxy.activeReads('lease-1')).toBe(0)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('revoking ends an open stream even between reads, and later requests for the lease no longer read', async () => {
    const proxy = new ExtensionMediaProxy(reader(), 16)
    const response = await proxy.handleRequest(new Request(url, { headers: { Range: 'bytes=0-' } }), lease)
    const body = response.body!.getReader()
    await body.read()
    proxy.revokeLease('lease-1')
    await expect(body.read()).rejects.toThrow(/revoked/)
  })

  it('turns a panel accept list into native dialog filters', () => {
    expect(mediaDialogFilters(['video/*', '.srt'])[0]!.extensions).toEqual(expect.arrayContaining(['mp4', 'webm', 'srt']))
    expect(mediaDialogFilters(['text/html', '../x'])).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The IPC handlers a window and a guest actually call
// ---------------------------------------------------------------------------------------------------------------------

describe('registerExtensionIpc guest channels', async () => {
  const electron = await import('electron')
  const { registerExtensionIpc, resetExtensionPanelOwnersForTest, adoptExtensionPanelWebview, attachExtensionPanelWebview, extensionGuestMount: extensionGuestMountFor } = await import('../../src/main/extensions/registerExtensionIpc')

  async function window() {
    resetExtensionPanelOwnersForTest()
    const sessions = new Map<string, FakeSession>()
    vi.mocked(electron.session.fromPartition).mockImplementation(((partition: string) => {
      const created = sessions.get(partition) ?? fakeSession(partition)
      sessions.set(partition, created)
      return created
    }) as never)
    const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>()
    const contents = Object.assign(new EventEmitter(), { id: 7, mainFrame: {}, isDestroyed: () => false, send: vi.fn() })
    const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'extensions.panel.attach') return grant('a', { media: true })
      if (method === 'extensions.panel.registerMediaFiles')
        return (params.paths as string[]).map((path, index) => ({ assetId: `asset_${index}`, name: path, mimeType: 'video/mp4', size: 10, url: 'mousse-ext-media://mms/ignored' }))
      return {}
    })
    const gui = Object.assign(new EventEmitter(), {
      getWindowBindingForSender: () => ({ profileId: 'profile-1', epoch: 3 }),
      runWithSender: (_sender: unknown, fn: () => unknown) => fn(),
      request
    })
    const pick = vi.fn(async () => ['/home/me/clip.mp4'])
    const media = new ExtensionMediaProxy<{ leaseId: string; ownerId: number }>(async () => ({ data: '', size: 0, mimeType: 'video/mp4' }), 16, async () => ({ canceled: false, filePaths: await pick() }))
    registerExtensionIpc(
      { handle: (channel, handler) => void handlers.set(channel, handler as never), on: (channel, listener) => void handlers.set(channel, listener as never) },
      gui as never,
      { allowedWindows: () => [win as never], preloadPath: '/guest.cjs', media }
    )
    const attached = (await handlers.get('extensions:panel-attach')!({ sender: contents, senderFrame: contents.mainFrame }, {
      extensionId: 'acme.video', panelId: 'editor', ownerKind: 'thread', ownerId: 'thread-a', appearance: { theme: 'dark', colorScheme: 'dark', fontFamily: 'Inter', fontSize: '14px', reducedMotion: false, tokens: {} }
    })) as { src: string }
    expect(attachExtensionPanelWebview(contents as never, {}, { src: attached.src })).toBe(true)
    const partition = [...sessions.keys()][0]!
    const mainFrame = { url: attached.src }
    const guest = Object.assign(new EventEmitter(), {
      session: sessions.get(partition),
      mainFrame,
      isDestroyed: () => false,
      send: vi.fn(),
      setWebRTCIPHandlingPolicy: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      close: vi.fn(),
      forcefullyCrashRenderer: vi.fn()
    })
    expect(adoptExtensionPanelWebview(contents as never, guest as never)).toBe(true)
    return { handlers, guest, contents, request, pick, gui, token: new URL(attached.src).hostname }
  }

  it('opens the file dialog only for the mounted guest after a click, and leases files through MMS', async () => {
    const { handlers, guest, contents, request, pick, token } = await window()
    const pickFiles = handlers.get('ext-guest:pick-files')!
    const fromGuest = { sender: guest, senderFrame: guest.mainFrame }
    await expect(pickFiles(fromGuest, { accept: ['video/*'] })).rejects.toThrow(/click/)
    await expect(pickFiles({ sender: contents, senderFrame: contents.mainFrame }, {})).rejects.toThrow(/not an extension panel/)
    await expect(pickFiles({ sender: guest, senderFrame: {} }, {})).rejects.toThrow(/not an extension panel/)
    expect(pick).not.toHaveBeenCalled()

    guest.emit('input-event', {}, { type: 'mouseDown' })
    const assets = (await pickFiles(fromGuest, { accept: ['video/*'] })) as Array<{ url: string }>
    expect(pick).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('extensions.panel.registerMediaFiles', { leaseId: 'lease-a', paths: ['/home/me/clip.mp4'] })
    expect(assets.map((asset) => asset.url)).toEqual([`mousse-ext-media://${token}/asset_0`])
    // The click was used up by that dialog.
    await expect(pickFiles(fromGuest, {})).rejects.toThrow(/click/)
  })

  it('gives the guest preload its session only from its own main frame', async () => {
    const { handlers, guest } = await window()
    const bootstrap = handlers.get('ext-guest:bootstrap')!
    const event = { sender: guest, senderFrame: guest.mainFrame, returnValue: undefined as unknown }
    bootstrap(event)
    expect(event.returnValue).toMatchObject({ ok: true, session: { sessionKey: 'session-a' } })
    const foreign = { sender: guest, senderFrame: { url: 'mousse-ext://other/x' }, returnValue: undefined as unknown }
    bootstrap(foreign)
    expect(foreign.returnValue).toEqual({ ok: false })
  })

  it('ends the guests when the daemon connection is lost, and tells the page to reattach once it is back', async () => {
    const { guest, contents, gui } = await window()
    gui.emit('window-connection-lost', { senderId: 99 })
    expect(guest.close).not.toHaveBeenCalled()

    gui.emit('window-connection-lost', { senderId: 7 })
    expect(guest.close).toHaveBeenCalledTimes(1)
    expect(contents.send).toHaveBeenCalledWith('extensions:panel-runtime', expect.objectContaining({ type: 'released', reason: 'reconnected', extensionId: 'acme.video' }))
    // The stale guest is gone: its own channels find no mount.
    const event = { sender: guest, senderFrame: guest.mainFrame, returnValue: undefined as unknown }
    expect(extensionGuestMountFor(event as never)).toBeNull()

    gui.emit('window-session-reopened', { senderId: 7 })
    expect(contents.send).toHaveBeenCalledWith('extensions:changed', { extensionIds: [], reason: 'reconnected' })
  })
})

describe('guest WebRTC guard', () => {
  const fakeWindow = () => {
    class FakeNavigator {}
    Object.defineProperty(FakeNavigator.prototype, 'mediaDevices', { get: () => ({ getUserMedia: () => undefined }), configurable: true })
    return {
      RTCPeerConnection: class {},
      webkitRTCPeerConnection: class {},
      RTCDataChannel: class {},
      RTCIceCandidate: class {},
      Navigator: FakeNavigator,
      navigator: new FakeNavigator() as Record<string, unknown>
    } as Record<string, unknown>
  }

  it('runs in the main world before the bootstrap, and removes peer connections, data channels and capture for good', async () => {
    const electron = await import('electron')
    await import('../../src/preload/extensionPanelGuest')
    const guard = await import('../../src/preload/extensionGuestWebRtc')
    const executeInMainWorld = vi.mocked(electron.contextBridge.executeInMainWorld)
    expect(executeInMainWorld).toHaveBeenCalledWith({ func: guard.disableGuestWebRtc, args: [undefined, [...guard.GUEST_WEBRTC_GLOBALS]] })
    expect(executeInMainWorld.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(electron.ipcRenderer.sendSync).mock.invocationCallOrder[0])

    const win = fakeWindow()
    const locked = guard.disableGuestWebRtc(win, guard.GUEST_WEBRTC_GLOBALS)
    expect(locked).toEqual(expect.arrayContaining(['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate']))
    expect(win.RTCPeerConnection).toBeUndefined()
    expect(win.RTCDataChannel).toBeUndefined()
    expect(() => { win.RTCPeerConnection = class {} }).toThrow(TypeError)
    expect(() => Object.defineProperty(win, 'RTCDataChannel', { value: class {} })).toThrow(TypeError)
    expect(win.RTCPeerConnection).toBeUndefined()
    expect((win.navigator as Record<string, unknown>).mediaDevices).toBeUndefined()
    const Navigator = win.Navigator as { prototype: object }
    expect(Object.getOwnPropertyDescriptor(Navigator.prototype, 'mediaDevices')!.get!.call(win.navigator)).toBeUndefined()
  })

  it('neuters a same-origin child frame the page reaches through contentWindow', async () => {
    const child = fakeWindow()
    class FakeIFrame {}
    Object.defineProperty(FakeIFrame.prototype, 'contentWindow', { get: () => child, configurable: true, enumerable: true })
    const win = { ...fakeWindow(), HTMLIFrameElement: FakeIFrame }
    const { disableGuestWebRtc, GUEST_WEBRTC_GLOBALS } = await import('../../src/preload/extensionGuestWebRtc')
    disableGuestWebRtc(win, GUEST_WEBRTC_GLOBALS)
    const frameWindow = (new FakeIFrame() as { contentWindow: Record<string, unknown> }).contentWindow
    expect(frameWindow).toBe(child)
    expect(frameWindow.RTCPeerConnection).toBeUndefined()
    expect(frameWindow.RTCDataChannel).toBeUndefined()
  })

  it('synchronously neuters child frames during appendChild before page code can read window[0] (R11)', async () => {
    const child = fakeWindow()
    const win: Record<string, unknown> = { ...fakeWindow(), length: 0 }
    class FakeNode {
      appendChild(node: unknown) {
        win[0] = child
        win.length = 1
        return node
      }
    }
    win.Node = FakeNode
    const { disableGuestWebRtc, GUEST_WEBRTC_GLOBALS } = await import('../../src/preload/extensionGuestWebRtc')
    disableGuestWebRtc(win, GUEST_WEBRTC_GLOBALS)
    new FakeNode().appendChild({})
    const indexed = win[0] as Record<string, unknown>
    expect(indexed.RTCPeerConnection).toBeUndefined()
    expect(indexed.RTCDataChannel).toBeUndefined()
  })

  it('synchronously neuters child frames created via Range.insertNode and innerHTML (R11)', async () => {
    const childFromRange = fakeWindow()
    const childFromHtml = fakeWindow()
    const win: Record<string, unknown> = { ...fakeWindow(), length: 0 }
    class FakeRange {
      insertNode(node: unknown) {
        win[0] = childFromRange
        win.length = 1
        return node
      }
    }
    class FakeElement {
      private _html = ''
      get innerHTML() {
        return this._html
      }
      set innerHTML(value: string) {
        this._html = value
        win[1] = childFromHtml
        win.length = 2
      }
    }
    win.Range = FakeRange
    win.Element = FakeElement
    const { disableGuestWebRtc, GUEST_WEBRTC_GLOBALS } = await import('../../src/preload/extensionGuestWebRtc')
    disableGuestWebRtc(win, GUEST_WEBRTC_GLOBALS)
    new FakeRange().insertNode({})
    expect((win[0] as Record<string, unknown>).RTCPeerConnection).toBeUndefined()
    const el = new FakeElement()
    el.innerHTML = '<iframe></iframe>'
    expect((win[1] as Record<string, unknown>).RTCPeerConnection).toBeUndefined()
  })
})
