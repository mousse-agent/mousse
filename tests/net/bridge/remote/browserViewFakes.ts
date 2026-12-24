/**
 * For the tests of `browserViews.ts`: the native browser host as it sees it (the tabs of a bot, another bot and two
 * threads, their pictures, focus and input, with gates that hold a capture or an input on its way), a computer that
 * serves them, and the devices that reach it.
 */
import { expect, vi } from 'vitest'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import type { BotLevel } from '../../../../src/shared/net/local'
import type { RoutedReply } from '../../../../src/shared/bridge/routed'
import type { BrowserMethod, BrowserTarget } from '../../../../src/shared/browserView'
import { BrowserHostTransportError, type BrowserHostFocus, type BrowserHostInput, type BrowserHostLiveTab, type BrowserHostPageSize } from '../../../../src/shared/browserHostTransport'
import { TabControls } from '../../../../src/mms/browser/TabControl'
import { BrowserViews, type BrowserSource } from '../../../../src/mms/bridge/remote/browserViews'
import { botBrowserScope, browserMethods } from '../../../../src/mms/bridge/remote/browserCalls'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { Channel } from '../../../../src/mms/netEngine/session/transport'
import type { EngineMessage } from '../../../../src/mms/netEngine/session/frame'
import type { RpcCaller, RpcContext } from '../../../../src/mms/net/contracts'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

export const BOT = 'bot-0123456789ab'
export const OTHER_BOT = 'bot-ba9876543210'

export interface Page extends BrowserHostLiveTab {
  picture: string
  focus: BrowserHostFocus
}

/** The native host as the layer sees it: the bot's tabs (and another bot's), pictures, focus and input. */
export function nativeHost() {
  const pages: Page[] = [
    { id: 'tab-a', threadId: 'home', url: 'https://example.org/a', title: 'A', loading: false, canGoBack: false, canGoForward: false, documentVersion: 3, openedBy: 'agent', pageCount: 1, picture: 'first', focus: { kind: 'none', generation: 7 } },
    { id: 'tab-x', threadId: 'other-bot', url: 'https://example.org/x', title: 'X', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'agent', pageCount: 1, picture: 'other', focus: { kind: 'none', generation: 1 } }
  ]
  const controls = new TabControls()
  const typed: Array<{ tabId: string; version: number; input: BrowserHostInput; focus?: number }> = []
  const captures = vi.fn()
  /** A capture held until released, and whether one is on its way (input meets it as busy, as Electron main does). */
  const gate: { held?: Promise<void>; release?: () => void; inFlight: number; navigates?: boolean | 'fails'; inPage?: boolean } = { inFlight: 0 }
  /** An input held on its way until let through; another input meanwhile meets it as busy (one per tab, as main). */
  const typing: { held?: Promise<void>; through?: () => void; inFlight: number } = { inFlight: 0 }
  /** The tab operations and address bar the host carried out, in order. */
  const done: string[] = []
  /** Every `setPageSize` call the layer made, in order (`null` means restored desktop layout). */
  const pageSizes: Array<{ threadId: string; tabId: string; page: BrowserHostPageSize | null }> = []
  let opened = 0
  const source: BrowserSource = {
    controls,
    open: async (threadId, url) => {
      const page: Page = { id: `tab-new-${++opened}`, threadId, url: url ?? '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'person', pageCount: 1, picture: `new-${opened}`, focus: { kind: 'none', generation: 1 } }
      pages.push(page)
      done.push(`open ${threadId} ${url ?? ''}`.trim())
      const { picture: _picture, focus: _focus, ...tab } = page
      return tab
    },
    close: async (threadId, tabId, runId) => {
      const at = pages.findIndex((page) => page.id === tabId && page.threadId === threadId)
      if (at >= 0) pages.splice(at, 1)
      done.push(`close ${tabId}${runId ? ` of ${runId}` : ''}`)
    },
    navigate: async (threadId, tabId, version, to) => {
      const page = pages.find((tab) => tab.id === tabId && tab.threadId === threadId)!
      if (version !== page.documentVersion) throw new BrowserHostTransportError('stale_document', 'Document changed')
      done.push(`navigate ${tabId} ${'url' in to ? to.url : to.history}`)
      page.documentVersion += 1
      if ('url' in to) page.url = to.url
    },
    setPageSize: async (threadId, tabId, page) => {
      pageSizes.push({ threadId, tabId, page })
    },
    list: async () => {
      const live = pages.map(({ picture: _picture, focus: _focus, ...tab }) => ({ ...tab }))
      controls.reconcile(live)
      return live
    },
    capture: async (threadId, tabId) => {
      captures(tabId)
      const page = pages.find((tab) => tab.id === tabId && tab.threadId === threadId)
      if (!page) throw new BrowserHostTransportError('unauthorized_thread', 'No such tab')
      gate.inFlight += 1
      try {
        if (gate.held) await gate.held
      } finally {
        gate.inFlight -= 1
      }
      return {
        tabId, threadId, documentVersion: page.documentVersion, mimeType: 'image/jpeg', width: 800, height: 600,
        data: Buffer.from(page.picture.repeat(30_000)).toString('base64'), viewport: { width: 400, height: 300 }, focus: page.focus
      }
    },
    input: async (threadId, tabId, version, input, signal, focus) => {
      const page = pages.find((tab) => tab.id === tabId && tab.threadId === threadId)!
      if (version !== page.documentVersion) throw new BrowserHostTransportError('stale_document', 'Document changed')
      if (focus !== undefined && focus !== page.focus.generation) throw new BrowserHostTransportError('focus_changed', 'The focused field changed')
      if (gate.inFlight > 0) throw new BrowserHostTransportError('busy', 'Capture in progress')
      if (typing.inFlight > 0) throw new BrowserHostTransportError('busy', 'Input is already in flight for this tab')
      if (typing.held) {
        typing.inFlight += 1
        try { await typing.held } finally { typing.inFlight -= 1 }
      }
      typed.push({ tabId, version, input, ...(focus !== undefined ? { focus } : {}) })
      // A single-page app's link: the page's version moves while main still reads the focus, and the view's own list
      // sees it meanwhile. As the transport does, a cancelled request never answers.
      if (gate.inPage) {
        page.documentVersion += 1
        await source.list(new AbortController().signal)
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (signal.aborted) throw new BrowserHostTransportError('cancelled', 'Browser host request was cancelled')
        return { documentVersion: page.documentVersion - 1, focus: page.focus }
      }
      // An input that loads a new page (a link, Enter on a form): the tab's control changes epoch with it.
      if (gate.navigates === 'fails') {
        page.documentVersion += 1
        controls.reconcile(pages)
        throw new BrowserHostTransportError('cancelled', 'Input cancelled')
      }
      if (gate.navigates) {
        page.documentVersion += 1
        page.focus = { kind: 'text', generation: page.focus.generation + 100 }
        controls.reconcile(pages)
        return { documentVersion: page.documentVersion, focus: page.focus }
      }
      return { documentVersion: page.documentVersion, focus: page.focus }
    }
  }
  const hold = () => { gate.held = new Promise((resolve) => { gate.release = () => { gate.held = undefined; resolve() } }) }
  const holdInput = () => { typing.held = new Promise((resolve) => { typing.through = () => { typing.held = undefined; resolve() } }) }
  return { pages, controls, typed, captures, source, gate, hold, holdInput, typing, done, pageSizes }
}

export const THREAD = 'thread-1'
export const OTHER_THREAD = 'thread-2'

/** A device's link: its engine host hands a stream whose first message is a watch to the views. */
function deviceOf(views: BrowserViews) {
  const node = newId('node') as NodeId
  const caller = { node, user: 'owner', grant: '1' } as unknown as RpcCaller
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: node, grant: '1', endpoint: 'e' })
  new EngineHost(link.inbound, {
    caller: () => caller,
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Desk',
    rpc: { dispatch: async () => ({}), result: async () => null, cancel: async () => undefined },
    browserview: (engineCaller: unknown, channel: Channel) => views.attach(engineCaller as RpcCaller, channel)
  } as never)
  helloFirst(link.outbound)
  return { node, caller, link }
}

/** A computer with those tabs, serving them to its devices; `access` is what a device may do there now. */
export function computer(options: { level?: BotLevel; framesKept?: number } = {}) {
  const host = nativeHost()
  const access = {
    level: options.level ?? 'full' as BotLevel, reach: true, blocked: false,
    view: true, use: true, shared: new Set([THREAD, OTHER_THREAD])
  }
  const listeners = new Set<() => void>()
  const onChange = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const clock = { offset: 0 }
  const views = new BrowserViews({
    source: () => host.source,
    thread: {
      owns: (threadId, tabThreadId) => tabThreadId === threadId,
      admit: (_caller, threadId, to) => {
        if (access.blocked || !access.view || (to === 'use' && !access.use)) throw new NetError('forbidden')
        if (!access.shared.has(threadId)) throw new NetError('stream_unknown', 'This thread is gone.')
      },
      onChange,
      empty: 'The thread has no page open.',
      tabOps: ['show', 'new', 'close'],
      opensIn: (threadId) => threadId
    },
    bot: botBrowserScope({
      bot: (botId) => {
        if (botId !== BOT && botId !== OTHER_BOT) throw new Error('gone')
      },
      owns: (botId, threadId) => (botId === BOT && threadId === 'home') || (botId === OTHER_BOT && threadId === 'other-bot'),
      reach: { level: () => access.level, canReach: () => access.reach, onChange } as never,
      blocked: () => access.blocked
    }),
    computer: () => 'Desk',
    now: () => Date.now() + clock.offset,
    lingerMs: 50,
    ...(options.framesKept ? { framesKept: options.framesKept } : {})
  })
  const methods = browserMethods(views)
  const changed = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const device = () => deviceOf(views)

  /** One call as a device makes it; a refusal it is told as a reply is thrown as the conflict it was here. */
  const call = async (method: BrowserMethod, params: unknown, from: { caller: RpcCaller }): Promise<unknown> => {
    const row = methods.find((entry) => entry.method === method)!
    const context = { caller: from.caller, signal: new AbortController().signal, progress: () => undefined } as unknown as RpcContext
    const reply = await row.handle(row.validate!(params), context) as RoutedReply
    if (!reply.ok) throw new NetError('conflict', reply.error.message, { details: { reason: reply.error.code } })
    return reply.result
  }
  return { host, views, access, changed, device, call, clock }
}

export type Device = ReturnType<typeof deviceOf>

/** A live view as a viewer reads one: answers, updates, whole pictures (acked unless `acks` is false), the end. */
export function liveView(link: Device['link'], options: { on?: BrowserTarget; viewId?: string; acks?: boolean } = {}) {
  const on = options.on ?? { botId: BOT }
  const channel = new Channel(link.outbound.open(on.botId === undefined ? 'mousse.rpc' : 'mousse.botview'))
  const heard: Array<{ header: EngineMessage['header']; picture?: Buffer }> = []
  let assembling: { header: EngineMessage['header']; left: number; parts: Uint8Array[] } | undefined
  let ended: string | undefined
  const unacked: number[] = []
  const ack = (n: number): void => channel.send({ t: 'ack', n })
  channel.onMessage((message) => {
    const header = message.header
    if (header.t !== 'part') assembling = undefined
    if (header.t === 'update' && typeof header.pieces === 'number') assembling = { header, left: header.pieces, parts: [] }
    else if (header.t !== 'part') return void heard.push({ header })
    if (!assembling) return
    assembling.parts.push(message.parts[0]!)
    if (--assembling.left > 0) return
    const whole = assembling
    assembling = undefined
    heard.push({ header: whole.header, picture: Buffer.concat(whole.parts) })
    if (options.acks === false) unacked.push(whole.header.n as number)
    else if (channel.isOpen()) ack(whole.header.n as number)
  })
  channel.onEnd((reason) => {
    ended = reason ?? 'fin'
  })
  return {
    channel, heard, unacked, ack,
    watch: (extra: Record<string, unknown> = {}): void =>
      channel.send({ t: 'browser.watch', ...on, watchId: 'w1', width: 1280, fps: 10, acks: 1, ...(options.viewId ? { viewId: options.viewId } : {}), ...extra }),
    answers: () => heard.filter((entry) => entry.header.t === 'view'),
    pictures: () => heard.filter((entry) => entry.picture),
    updates: () => heard.filter((entry) => entry.header.t === 'update').map((entry) => entry.header.event as Record<string, unknown>),
    errors: () => heard.filter((entry) => entry.header.t === 'error' || entry.header.t === 'end'),
    get ended() {
      return ended
    },
    close: () => channel.end()
  }
}

export async function refusal(work: Promise<unknown>): Promise<NetError> {
  try {
    await work
  } catch (error) {
    expect(error).toBeInstanceOf(NetError)
    return error as NetError
  }
  throw new Error('expected a refusal')
}

/** A person on another device, using one browser made of the tabs `owns` accepts, over the real `BrowserViews`. */
export function person(source: BrowserSource, owns: (threadId: string) => boolean) {
  const scope = { owns: (_id: string, threadId: string) => owns(threadId), admit: () => {}, empty: 'No page open.', tabOps: ['show' as const, 'close' as const] }
  const views = new BrowserViews({ source: () => source, thread: scope, bot: scope })
  const { node, caller, link } = deviceOf(views)
  const on = { botId: 'bot' }
  let held: string | undefined
  let seq = 0
  return {
    get: async () => (await views.get(caller, on, 'v1')).browser,
    take: async (tabId: string) => {
      await views.tab(caller, on, 'v1', { op: 'show', tabId })
      const { hold, browser } = await views.hold(caller, on, 'v1', { op: 'take' })
      held = hold!.id
      return browser.holder
    },
    /** Types on the page as this device's own live view of it last showed it. */
    type: async (text: string) => {
      const view = liveView(link, { on, viewId: 'v1' })
      view.watch()
      await vi.waitFor(() => expect(view.pictures().length).toBeGreaterThan(0), { timeout: 5_000 })
      const { acks } = await views.send(caller, on, 'v1', held!, [{ seq: ++seq, input: { kind: 'type', text } }])
      view.close()
      return acks[0]!.status
    },
    release: async () => (await views.hold(caller, on, 'v1', { op: 'release', holdId: held! })).browser.holder,
    close: async (tabId: string) => (await views.tab(caller, on, 'v1', { op: 'close', tabId })).browser.tabs.map((tab) => tab.id),
    /** The device goes out of reach. */
    leave: () => views.releaseNode(node)
  }
}
