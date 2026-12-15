/**
 * A thread agent's browser watched and used from another computer (issue #2706): one view stream per view on screen,
 * a `mousse.rpc` stream of the thread's lane whose first message is a watch, served by the engine host to the thread
 * views; pictures whole, numbered and acked; the device's hold and input under the routed checks; and a device that
 * loses access losing its view and its hold at once, so the agent has its browser back.
 */
import { describe, expect, it, vi } from 'vitest'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../../../../src/shared/browser/threadView'
import { THREAD_VIEW_STREAM_METHOD } from '../../../../src/shared/browser/threadView'
import { RemoteThreadBrowsers, type RemoteThreadBrowsersPort } from '../../../../src/mms/bridge/remote/RemoteThreadBrowsers'
import { REMOTE_VIEW_MAX_FPS, REMOTE_VIEW_MAX_WIDTH, UNPACED_VIEW_MAX_FPS, UNPACED_VIEW_MAX_WIDTH } from '../../../../src/mms/bridge/remote/RemoteBotBrowsers'
import { Channel } from '../../../../src/mms/netEngine/session/transport'
import { RemoteThreadViews } from '../../../../src/mms/bridge/routed/remoteThreadViews'
import { EngineHost, type EngineHostPort } from '../../../../src/mms/netEngine/session/host'
import { EngineSessions } from '../../../../src/mms/netEngine/sessions'
import { releaseUnservedViews } from '../../../../src/mms/netEngine/NetEngineService'
import { classOf } from '../../../../src/mms/netEngine/helper/connections'
import type { EngineCaller } from '../../../../src/mms/net/contracts'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

const THREAD = 'thread-1'
/** Another thread the device sees, whatever becomes of `THREAD`. */
const OTHER = 'thread-2'
const VIEW: ThreadBrowserView = { open: true, control: 'bot', holder: 'bot' }

/** The thread browsers on the thread's computer: each watch, hold and input, and what ended. */
function browsers(options: { paintsFirst?: boolean } = {}) {
  /** The tab operations the host offers each view (none: an older or non-pilot host). */
  const offered: { list?: Array<'show' | 'new' | 'close'>; view?: Partial<ThreadBrowserView> } = {}
  const watches: Array<{ threadId: string; watchId: string; width: number; fps: number; connectionId: string; page?: unknown; emit(event: ThreadBrowserFrameEvent): Promise<void> }> = []
  const unwatched: string[] = []
  const holds: string[] = []
  const sent: string[] = []
  const tabs: string[] = []
  const ended: string[] = []
  /** What `WatchedBrowser` does for each view: one update on its way, and only the newest waiting. */
  const slot = { busy: false, next: undefined as ThreadBrowserFrameEvent | undefined }
  const push = (event: ThreadBrowserFrameEvent): void => {
    const watch = watches.at(-1)!
    if (slot.busy) {
      slot.next = event
      return
    }
    slot.busy = true
    void watch.emit(event).catch(() => undefined).finally(() => {
      slot.busy = false
      const next = slot.next
      slot.next = undefined
      if (next) push(next)
    })
  }
  const port: RemoteThreadBrowsersPort = {
    view: async () => (offered.list ? { ...VIEW, tabOperations: [...offered.list] } : VIEW),
    watch: async (threadId, watchId, input) => {
      watches.push({ threadId, watchId, width: input.width, fps: input.fps, connectionId: input.connectionId, page: input.page, emit: input.emit })
      // A page already being pictured hands the new view a picture before the watch is answered.
      if (options.paintsFirst && watches.length === 1) {
        push(picture(1))
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return { ...(offered.list ? { ...VIEW, tabOperations: [...offered.list] } : VIEW), ...offered.view }
    },
    unwatch: (threadId, watchId) => void unwatched.push(`${threadId}/${watchId}`),
    hold: async (threadId, _viewId, request, connectionId) => {
      holds.push(`${threadId} ${request.op} ${connectionId}`)
      return { browser: { ...VIEW, control: 'owner', holder: 'this-view' }, hold: { id: 'hold_1', lastSeq: 0, computer: 'Owner' } }
    },
    tab: async (threadId, _viewId, request, connectionId) => {
      tabs.push(`${threadId} ${request.op} ${connectionId}`)
      const browser: ThreadBrowserView = { ...VIEW, tabOperations: ['show', 'close'], frame: { data: 'AAAA', mimeType: 'image/jpeg', width: 1, height: 1, viewport: { width: 1, height: 1 }, at: 1 } }
      return request.op === 'new' ? { browser: { ...browser, control: 'owner', holder: 'this-view' }, hold: { id: 'hold_2', lastSeq: 0, computer: 'Owner' } } : { browser }
    },
    send: async (threadId, _viewId, holdId, inputs, connectionId) => {
      sent.push(`${threadId} ${holdId} ${inputs.map((input) => input.seq).join(',')} ${connectionId}`)
      return { acks: inputs.map((input) => ({ seq: input.seq, status: 'applied' as const })), lastSeq: inputs.at(-1)?.seq ?? 0 }
    },
    endHoldsOf: async (connectionId, threadIds) => void ended.push(threadIds ? `${connectionId} ${[...threadIds].join(',')}` : connectionId)
  }
  return { port, watches, unwatched, holds, sent, tabs, ended, push, offered }
}

/** A picture of `bytes` bytes, numbered `at`. */
const picture = (at: number, bytes = 1000): ThreadBrowserFrameEvent => ({
  threadId: THREAD,
  watchId: 'w1',
  frame: { data: Buffer.alloc(bytes, at % 251).toString('base64'), mimeType: 'image/jpeg', width: 1280, height: 720, at }
})

/** The thread's computer (its engine host and thread views) and a viewer, over one link. */
function setup(options: { serves?: boolean; paintsFirst?: boolean } = {}) {
  const viewerNode = newId('node') as NodeId
  const ownerNode = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: ownerNode, callerOnOwner: viewerNode, grant: '1', endpoint: 'e' })
  helloFirst(link.outbound)
  const caller = { source: 'engine', node: viewerNode, role: 'owner', grant: '1', endpoint: 'e' } as unknown as EngineCaller
  // What the routed checks say of the device: it may watch the thread's browser, and use it.
  const access = { watch: true, use: true, shared: true }
  const owner = browsers({ paintsFirst: options.paintsFirst })
  const host = new RemoteThreadBrowsers({
    browsers: () => owner.port,
    admit: (who, threadId) => {
      expect(who.node).toBe(viewerNode)
      if (!access.watch) throw new NetError('forbidden')
      if (threadId === OTHER) return
      if (!access.shared || threadId !== THREAD) throw new NetError('stream_unknown')
    },
    mayUse: () => {
      if (!access.use) throw new NetError('forbidden')
    }
  })
  // The engine host of the thread's computer: a thread view's stream is handed over, anything else is its own.
  const port = {
    caller: () => caller,
    name: () => 'Owner',
    ...(options.serves === false ? {} : { threadview: (who: EngineCaller, channel: Parameters<NonNullable<EngineHostPort['threadview']>>[1]) => host.accept(who, channel) })
  } as unknown as EngineHostPort
  new EngineHost(link.inbound, port)
  const shown: ThreadBrowserFrameEvent[] = []
  const window = { id: 'window-1', emit: (_type: string, data: unknown) => void shown.push(data as ThreadBrowserFrameEvent) }
  const viewer = new RemoteThreadViews({
    open: () => link.outbound.open('mousse.rpc', THREAD_VIEW_STREAM_METHOD),
    status: () => undefined,
    online: () => link.outbound.isOpen(),
    computer: (node) => ({ node, name: 'Owner' })
  })
  return { link, host, viewer, owner, window, shown, ownerNode, viewerNode, caller, access }
}

const viewStreams = (crossed: ReturnType<typeof fakeLink>['crossed']) => crossed.filter((row) => row.label === 'mousse.rpc')

describe('a thread agent\'s browser watched from another computer', () => {
  it('opens a bulk view stream on the thread lane while it is shown, sends pictures whole and numbered, acks them, and closes it when hidden', async () => {
    const { link, host, viewer, owner, window, shown, ownerNode } = setup()
    expect(classOf('mousse.rpc', THREAD_VIEW_STREAM_METHOD)).toBe('bulk')
    const page = { width: 900, height: 600, scale: 2 }
    const answer = await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 5000, fps: 60, viewId: 'view-1', page })
    expect(answer.browser).toMatchObject({ open: true })
    // Within the remote size and rate, laid out at the window's size, under a connection of the view's own.
    expect(owner.watches).toEqual([expect.objectContaining({ threadId: THREAD, watchId: 'w1', width: REMOTE_VIEW_MAX_WIDTH, fps: REMOTE_VIEW_MAX_FPS, page })])
    expect(owner.watches[0]!.connectionId).toMatch(/^remote:nod_[a-z0-9]+:v1$/)
    expect([viewer.viewCount, host.viewCount]).toEqual([1, 1])
    // The view's answer says the thread's computer reads acks.
    expect(viewStreams(link.crossed).find((row) => row.header.t === 'view')?.header).toMatchObject({ acks: true })
    // A renewal goes on the same stream, and is checked again.
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 480, fps: 5 })
    expect(viewStreams(link.crossed).filter((row) => row.header.t === 'browser.watch')).toHaveLength(2)

    // A picture larger than one message crosses in parts and shows whole, under the thread's qualified id; it is acked.
    const big = picture(1, 120 * 1024)
    owner.push(big)
    await vi.waitFor(() => expect(shown).toHaveLength(1))
    expect(shown[0]).toMatchObject({ threadId: `${ownerNode}:${THREAD}`, watchId: 'w1', frame: { width: 1280, height: 720, at: 1 } })
    expect(shown[0]!.frame!.data).toBe(big.frame!.data)
    await vi.waitFor(() => expect(viewStreams(link.crossed).filter((row) => row.header.t === 'ack').map((row) => row.header.n)).toEqual([1]))
    // State alone goes at once.
    owner.push({ threadId: THREAD, watchId: 'w1', loading: true })
    await vi.waitFor(() => expect(shown.at(-1)).toMatchObject({ threadId: `${ownerNode}:${THREAD}`, loading: true }))

    // Hidden: the stream closes on both sides, and the browser stops picturing for it; the window is told nothing.
    viewer.unwatch(window.id, ownerNode, THREAD, 'w1')
    await vi.waitFor(() => expect(owner.unwatched).toEqual([`${THREAD}/w1`]))
    expect([viewer.viewCount, host.viewCount]).toEqual([0, 0])
    expect(shown.filter((event) => event.stalled)).toEqual([])
  })

  it('keeps only the newest picture waiting while the viewer has not acked the one on its way', async () => {
    const { viewer, owner, window, shown, ownerNode, link } = setup()
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 30 })
    // The first goes alone; four more come before its ack is back: only the newest of them goes next.
    for (let at = 1; at <= 5; at += 1) owner.push(picture(at))
    await vi.waitFor(() => expect(shown.map((event) => event.frame?.at)).toEqual([1, 5]))
    expect(viewStreams(link.crossed).filter((row) => row.header.t === 'update').map((row) => row.header.n)).toEqual([1, 2])
  })

  it('takes and uses the browser as the device, and a device that loses its access loses its view and its hold at once', async () => {
    const { host, viewer, owner, window, shown, ownerNode, caller, access } = setup()
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
    // The routed rows: a hold and its numbered input, both bound to the device, never to one view's stream.
    await expect(host.hold(caller, THREAD, 'view-1', { op: 'take', platform: 'other' })).resolves.toMatchObject({ hold: { id: 'hold_1' } })
    await host.send(caller, THREAD, 'view-1', 'hold_1', [{ seq: 1, input: { kind: 'type', text: 'hi' } }, { seq: 2, input: { kind: 'type', text: '!' } }])
    const device = `remote:${caller.node}`
    expect(owner.holds).toEqual([`${THREAD} take ${device}`])
    expect(owner.sent).toEqual([`${THREAD} hold_1 1,2 ${device}`])

    // Still allowed: nothing ends.
    host.reconcile()
    expect(owner.ended).toEqual([])
    // "Work on threads" goes off: the hold ends as if its lease ran out, so the agent has its browser back; the view stays.
    access.use = false
    host.reconcile()
    expect(owner.ended).toEqual([device])
    expect(host.viewCount).toBe(1)
    // The device may no longer watch either: its window hears the hold ended, then that the view is refused.
    access.use = true
    await host.hold(caller, THREAD, 'view-1', { op: 'take' })
    access.watch = false
    host.reconcile()
    await vi.waitFor(() => expect(shown.find((event) => event.stalled)).toMatchObject({ threadId: `${ownerNode}:${THREAD}`, stalled: 'forbidden' }))
    expect(shown.find((event) => event.holdEnded)).toMatchObject({ holdEnded: 'expired', control: 'bot' })
    expect(viewer.viewCount).toBe(0)
    // Its next watch is refused, and no stream stays open.
    await expect(viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15 })).rejects.toMatchObject({ code: 'forbidden' })
    await vi.waitFor(() => expect([viewer.viewCount, host.viewCount]).toEqual([0, 0]))
  })

  it('refuses a thread it does not share as gone, and a device it no longer reaches loses everything at once', async () => {
    const { host, viewer, owner, window, ownerNode, caller, viewerNode } = setup()
    await expect(viewer.watch(window, ownerNode, 'thread-private', { watchId: 'w2', width: 960, fps: 15 })).rejects.toMatchObject({ code: 'stream_unknown' })
    expect(owner.watches).toEqual([])
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
    await host.hold(caller, THREAD, 'view-1', { op: 'take' })
    host.releaseNode(viewerNode)
    expect(owner.ended).toEqual([`remote:${viewerNode}`])
    await vi.waitFor(() => expect([viewer.viewCount, host.viewCount]).toEqual([0, 0]))
  })

  it('an older thread computer answers the view\'s first message as a bad call, and serves its own calls as before', async () => {
    const { viewer, window, ownerNode } = setup({ serves: false })
    await expect(viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15 })).rejects.toMatchObject({ code: 'bad_request' })
    await vi.waitFor(() => expect(viewer.viewCount).toBe(0))
  })

  it('acks a picture that came before the watch was answered, so the next is not held back', async () => {
    const { viewer, owner, window, shown, ownerNode, link } = setup({ paintsFirst: true })
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 30 })
    await vi.waitFor(() => expect(viewStreams(link.crossed).filter((row) => row.header.t === 'ack').map((row) => row.header.n)).toEqual([1]))
    owner.push(picture(2))
    await vi.waitFor(() => expect(shown.map((event) => event.frame?.at)).toEqual([1, 2]), { timeout: 500 })
  })

  it('keeps an older viewer, which does not ack, to the small view it always had', async () => {
    const { link, owner, ownerNode: _ownerNode } = setup()
    const stream = link.outbound.open('mousse.rpc', THREAD_VIEW_STREAM_METHOD)
    const channel = new Channel(stream)
    const answers: Array<Record<string, unknown>> = []
    channel.onMessage((message) => void answers.push(message.header))
    channel.send({ t: 'browser.watch', threadId: THREAD, watchId: 'w1', width: 2560, fps: 30 })
    await vi.waitFor(() => expect(answers.map((answer) => answer.t)).toEqual(['view']))
    expect(answers[0]!.acks).toBeUndefined()
    expect(owner.watches).toEqual([expect.objectContaining({ width: UNPACED_VIEW_MAX_WIDTH, fps: UNPACED_VIEW_MAX_FPS })])
  })

  it('ends a device’s hold of a thread once it no longer sees it, and only that one', async () => {
    const { host, owner, caller, access } = setup()
    await host.hold(caller, THREAD, 'view-1', { op: 'take' })
    await host.hold(caller, OTHER, 'view-2', { op: 'take' })
    host.reconcile()
    expect(owner.ended).toEqual([])
    access.shared = false
    host.reconcile()
    expect(owner.ended).toEqual([`remote:${caller.node} ${THREAD}`])
    // Ended once: the thread is no longer counted as held.
    host.reconcile()
    expect(owner.ended).toHaveLength(1)
  })

  it('refuses a tab operation the host does not offer the device, before anything changes', async () => {
    const { host, owner, caller } = setup()
    for (const request of [{ op: 'show' as const, tabId: 'tab_2' }, { op: 'close' as const, tabId: 'tab_2' }, { op: 'new' as const }])
      await expect(host.tab(caller, THREAD, 'view-1', request), request.op).rejects.toMatchObject({ code: 'unsupported' })
    owner.offered.list = ['show']
    await expect(host.tab(caller, THREAD, 'view-1', { op: 'close', tabId: 'tab_2' })).rejects.toMatchObject({ code: 'unsupported' })
    await expect(host.tab(caller, THREAD, 'view-1', { op: 'new' })).rejects.toMatchObject({ code: 'unsupported' })
    expect(owner.tabs).toEqual([])
    // Nothing became the device's hold either.
    host.reconcile()
    expect(owner.ended).toEqual([])
  })

  it('carries an offered tab operation as the device, without a picture; a new tab is its hold, which its lost access ends', async () => {
    const { host, owner, caller, access } = setup()
    owner.offered.list = ['show', 'new', 'close']
    const device = `remote:${caller.node}`
    const shown = await host.tab(caller, THREAD, 'view-1', { op: 'show', tabId: 'tab_2' })
    expect(shown.browser.frame).toBeUndefined()
    expect(shown.browser.tabOperations).toEqual(['show', 'close'])
    await host.tab(caller, THREAD, 'view-1', { op: 'close', tabId: 'tab_2' })
    // Show and Close take nothing: losing access has no hold to end.
    access.use = false
    host.reconcile()
    expect(owner.ended).toEqual([])
    access.use = true
    await expect(host.tab(caller, THREAD, 'view-1', { op: 'new', url: 'https://example.test/' })).resolves.toMatchObject({ hold: { id: 'hold_2' } })
    expect(owner.tabs).toEqual([`${THREAD} show ${device}`, `${THREAD} close ${device}`, `${THREAD} new ${device}`])
    host.reconcile()
    expect(owner.ended).toEqual([])
    access.use = false
    host.reconcile()
    expect(owner.ended).toEqual([device])
  })

  it('a device that may watch but no longer use the browser is offered no tab operation, on its answers and its view at once', async () => {
    const { host, viewer, owner, window, shown, ownerNode, caller, access } = setup()
    owner.offered.list = ['show', 'close']
    await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
    expect((await host.view(caller, THREAD, 'view-1')).browser.tabOperations).toEqual(['show', 'close'])
    access.use = false
    expect((await host.view(caller, THREAD, 'view-1')).browser.tabOperations).toEqual([])
    host.reconcile()
    await vi.waitFor(() => expect(shown.find((event) => Array.isArray(event.tabOperations))).toMatchObject({ threadId: `${ownerNode}:${THREAD}`, tabOperations: [] }))
    // The view itself goes on.
    expect(host.viewCount).toBe(1)
  })

  it('never tells an older host\'s view of tab operations when the device\'s access changes; a pilot view gets them back with its access', async () => {
    const legacy = setup()
    await legacy.viewer.watch(legacy.window, legacy.ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
    legacy.access.use = false
    legacy.host.reconcile()
    legacy.access.use = true
    legacy.host.reconcile()
    legacy.owner.push(picture(8))
    await vi.waitFor(() => expect(legacy.shown.some((event) => event.frame?.at === 8)).toBe(true))
    expect(legacy.shown.filter((event) => event.tabOperations !== undefined)).toEqual([])

    const pilot = setup()
    pilot.owner.offered.list = ['show', 'close']
    await pilot.viewer.watch(pilot.window, pilot.ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
    pilot.access.use = false
    pilot.host.reconcile()
    pilot.host.reconcile()
    await vi.waitFor(() => expect(pilot.shown.filter((event) => event.tabOperations !== undefined).map((event) => event.tabOperations)).toEqual([[]]))
    pilot.access.use = true
    pilot.host.reconcile()
    await vi.waitFor(() => expect(pilot.shown.filter((event) => event.tabOperations !== undefined).map((event) => event.tabOperations)).toEqual([[], ['show', 'close']]))
  })

  describe('a device whose connections to this computer all close', () => {
    /** The owner's engine sessions, and the hook `NetEngineService` gives them: the device's views and holds go back once nothing serves it. */
    async function served(host: RemoteThreadBrowsers, node: NodeId) {
      const sessions = new EngineSessions({
        host: { caller: () => undefined } as never,
        client: {} as never,
        name: () => 'owner',
        hooks: {
          onClientReady: () => undefined,
          onClientClosed: () => undefined,
          onServingChanged: (peer) => releaseUnservedViews(peer, sessions.serving(peer), { botViews: { releaseNode: () => undefined } as never, threadViews: host })
        }
      })
      const connect = async () => {
        const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: node, grant: '1', endpoint: 'owner' })
        await sessions.attach(link.inbound)
        return link
      }
      return { sessions, connect }
    }
    const settle = () => new Promise((resolve) => setImmediate(resolve))

    it('gives back its Take over and its New tab at once, not after the lease; another device keeps its own', async () => {
      const { host, owner, caller, viewerNode } = setup()
      owner.offered.list = ['show', 'new', 'close']
      const other = { ...caller, node: newId('node') } as unknown as EngineCaller
      const { connect } = await served(host, viewerNode)
      const link = await connect()
      await host.hold(caller, THREAD, 'view-1', { op: 'take' })
      await host.tab(caller, OTHER, 'view-2', { op: 'new' })
      await host.hold(other, THREAD, 'view-9', { op: 'take' })
      link.cut()
      await settle()
      expect(owner.ended).toEqual([`remote:${viewerNode}`])
    })

    it('keeps the hold while another connection (a new path) still serves the device, and gives it back when the last closes', async () => {
      const { host, owner, caller, viewerNode } = setup()
      const { connect, sessions } = await served(host, viewerNode)
      const first = await connect()
      const second = await connect()
      await host.hold(caller, THREAD, 'view-1', { op: 'take' })
      first.cut()
      await settle()
      expect(sessions.serving(viewerNode)).toBe(true)
      expect(owner.ended).toEqual([])
      second.cut()
      await settle()
      expect(owner.ended).toEqual([`remote:${viewerNode}`])
    })

    it('is not refused: its open view gets no forbidden end, it watches again on reconnect, and takes nothing back by itself', async () => {
      const { host, viewer, owner, window, shown, ownerNode, caller, viewerNode } = setup()
      const { connect } = await served(host, viewerNode)
      const link = await connect()
      await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
      await host.hold(caller, THREAD, 'view-1', { op: 'take' })
      link.cut()
      await settle()
      expect(owner.ended).toEqual([`remote:${viewerNode}`])
      expect(shown.filter((event) => event.stalled === 'forbidden')).toEqual([])
      await connect()
      await settle()
      await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
      expect(owner.holds).toEqual([`${THREAD} take remote:${viewerNode}`])
      // Its passive watch goes on; only a new Take over holds it again.
      expect(owner.watches.length).toBeGreaterThanOrEqual(1)
    })
  })

  describe('a long tab list', () => {
    // 64 tabs (the most a view is told of), each with an address of 3,938 characters and a title of 512 CJK ones.
    const long = (id: number) => ({ id: `tab_${id}`, url: `https://example.test/${id}/${'a'.repeat(3_900)}?q=${'%E6%BC%A2'.repeat(3)}`, title: `${id} ${'漢'.repeat(510)}` })
    const tabs = Array.from({ length: 64 }, (_, at) => long(at + 1))

    it('keeps every tab by id and in order, and the shown tab whole, in the first view and in each update with or without a picture', async () => {
      const { viewer, owner, window, shown, ownerNode, link } = setup()
      owner.offered.view = { tabs, tabId: 'tab_5', tabOperations: ['show', 'new', 'close'] }
      const answer = await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
      expect(answer.browser.tabs!.map((tab) => tab.id)).toEqual(tabs.map((tab) => tab.id))
      expect(answer.browser.tabs![4]).toEqual(tabs[4])
      expect(answer.browser.tabs![0]!.url.length).toBeLessThan(tabs[0]!.url.length)
      // A list change with the tab shown changing, then a picture with a new list: each crosses, under the message size.
      const changed = tabs.map((tab, at) => ({ ...tab, title: `${tab.title}!${at}` })).reverse()
      owner.push({ threadId: THREAD, watchId: 'w1', tabs: changed, tabId: 'tab_60' })
      await vi.waitFor(() => expect(shown.at(-1)?.tabs?.map((tab) => tab.id)).toEqual(changed.map((tab) => tab.id)))
      expect(shown.at(-1)!.tabs!.find((tab) => tab.id === 'tab_60')).toEqual(changed.find((tab) => tab.id === 'tab_60'))
      owner.push({ ...picture(1, 200 * 1024), tabs, tab: { url: tabs[1]!.url, title: tabs[1]!.title, pageKey: 'p2' }, tabId: 'tab_2' })
      await vi.waitFor(() => expect(shown.some((event) => event.frame?.at === 1)).toBe(true))
      const withList = shown.findLast((event) => event.tabs)!
      expect(withList.tabs!.map((tab) => tab.id)).toEqual(tabs.map((tab) => tab.id))
      expect(withList.tabs![1]).toEqual(tabs[1])
      expect(withList).toMatchObject({ tabId: 'tab_2', tab: { url: tabs[1]!.url, pageKey: 'p2' } })
      // In order: the list and the page before its picture, and the picture whole.
      expect(shown.indexOf(withList)).toBeLessThan(shown.findIndex((event) => event.frame?.at === 1))
      expect(shown.find((event) => event.frame?.at === 1)!.frame!.data).toBe(picture(1, 200 * 1024).frame!.data)
      // Nothing ended the stream.
      expect(shown.filter((event) => event.stalled)).toEqual([])
      expect(viewStreams(link.crossed).every((row) => Buffer.byteLength(JSON.stringify(row.header)) + row.parts.reduce((sum, part) => sum + part.byteLength, 0) <= 64 * 1024)).toBe(true)
    })

    it('sends a small state and a normal picture as before (control)', async () => {
      const { viewer, owner, window, ownerNode, link } = setup()
      owner.offered.view = { tabs: tabs.slice(0, 2).map((tab) => ({ ...tab, url: 'https://example.test/', title: 'Short' })), tabId: 'tab_1' }
      const answer = await viewer.watch(window, ownerNode, THREAD, { watchId: 'w1', width: 960, fps: 15, viewId: 'view-1' })
      expect(answer.browser.tabs).toEqual([{ id: 'tab_1', url: 'https://example.test/', title: 'Short' }, { id: 'tab_2', url: 'https://example.test/', title: 'Short' }])
      owner.push({ ...picture(1), tab: { url: 'https://example.test/', title: 'Short' } })
      await vi.waitFor(() => expect(viewStreams(link.crossed).filter((row) => row.header.t === 'update')).toHaveLength(1))
      expect(viewStreams(link.crossed).find((row) => row.header.t === 'update')!.header).toMatchObject({ pieces: 1, event: { tab: { title: 'Short' } } })
    })
  })
})
