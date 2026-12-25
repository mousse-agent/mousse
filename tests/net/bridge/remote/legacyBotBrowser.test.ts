/**
 * The phone apps released before the native browser (mousse-client `src/connection/botBrowser.ts`,
 * `src/net/engine/threadView.ts`, `src/connection/browserControl.ts`) watch and use a bot's browser through the rows
 * `bots.browser.get`, `hold`, `send` (version 2) and `tab`, and a `mousse.botview` stream. These run that contract
 * against the layer over the native browser host, with the wire shapes those phones read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import type { BotLevel } from '../../../../src/shared/net/local'
import { BrowserHostTransportError, type BrowserHostFocus, type BrowserHostInput, type BrowserHostLiveTab } from '../../../../src/shared/browserHostTransport'
import { TabControls } from '../../../../src/mms/browser/TabControl'
import { botGate } from '../../../access/botGate'
import { LegacyBotBrowsers } from '../../../../src/mms/bridge/remote/legacyBotBrowser'
import { RemoteBrowsers } from '../../../../src/mms/bridge/routed/remoteBrowsers'
import { BOT, OTHER_BOT, nativeHost } from './legacyFakes'
import { remoteBotMethods, remoteBotVersions, validateRemoteBotParams, type RemoteBotsPort } from '../../../../src/mms/bridge/remote/RemoteBots'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { Channel } from '../../../../src/mms/netEngine/session/transport'
import type { EngineMessage } from '../../../../src/mms/netEngine/session/frame'
import type { RpcContext, RpcMethod } from '../../../../src/mms/net/contracts'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { releaseUnservedViews } from '../../../../src/mms/netEngine/NetEngineService'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'


/** A computer serving the layer on its engine host, and two devices (a phone and another) reaching it. */
function computer(options: { level?: BotLevel; framesKept?: number } = {}) {
  const host = nativeHost()
  const access = { level: options.level ?? 'full' as BotLevel, reach: true }
  const listeners = new Set<() => void>()
  const clock = { now: Date.now(), offset: 0 }
  const views = new LegacyBotBrowsers({
    source: () => host.source,
    bot: (botId) => {
      if (botId !== BOT && botId !== OTHER_BOT) throw new Error('gone')
    },
    reach: {
      level: () => access.level,
      canReach: () => access.reach,
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    computer: () => 'Desk',
    now: () => Date.now() + clock.offset,
    lingerMs: 50,
    ...(options.framesKept ? { framesKept: options.framesKept } : {})
  })
  const changed = (): void => {
    for (const listener of listeners) listener()
  }
  const device = (node?: NodeId): ReturnType<typeof devicePair> => devicePair(views, node)
  const methods = remoteBotMethods({
    bots: () => ({ get: (botId: string) => ({ summary: { id: botId } }) } as unknown as RemoteBotsPort),
    reach: { level: () => access.level, canReach: () => access.reach, isPhone: () => true },
    legacyBrowser: views
  })
  return { host, views, access, changed, device, methods, clock }
}

/** One device's link to the computer: its engine host serves `mousse.botview` with the layer. `node`: a device it has. */
function devicePair(views: LegacyBotBrowsers, node = newId('node') as NodeId) {
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: node, grant: '1', endpoint: 'e' })
  new EngineHost(link.inbound, {
    gate: () => undefined,
    caller: () => ({ node, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Desk',
    rpc: { dispatch: async () => ({}), result: async () => null, cancel: async () => undefined },
    botview: (_caller: unknown, channel: Channel) => views.attach(node, channel)
  } as never)
  helloFirst(link.outbound)
  return { node, link }
}

interface Heard {
  header: EngineMessage['header']
  picture?: Buffer
}

/** A view as the phone's `ThreadViewStream` reads one: answers, updates, whole pictures (acked when `acks`), the end. */
function phoneView(link: ReturnType<typeof fakeLink>, options: { botId?: string; viewId?: string; acks?: boolean } = {}) {
  const channel = new Channel(link.outbound.open('mousse.botview'))
  const heard: Heard[] = []
  let assembling: { header: EngineMessage['header']; left: number; parts: Uint8Array[] } | undefined
  let ended: string | undefined
  const unacked: number[] = []
  channel.onMessage((message) => {
    const header = message.header
    if (header.t !== 'part') assembling = undefined
    if (header.t === 'update' && typeof header.pieces === 'number') {
      assembling = { header, left: header.pieces, parts: [] }
    } else if (header.t !== 'part') {
      heard.push({ header })
      return
    }
    if (!assembling) return
    assembling.parts.push(message.parts[0]!)
    assembling.left -= 1
    if (assembling.left > 0) return
    const whole = assembling
    assembling = undefined
    heard.push({ header: whole.header, picture: Buffer.concat(whole.parts) })
    if (options.acks === false) unacked.push(whole.header.n as number)
    else if (channel.isOpen()) channel.send({ t: 'ack', n: whole.header.n })
  })
  channel.onEnd((reason) => {
    ended = reason ?? 'fin'
  })
  const watch = (extra: Record<string, unknown> = {}): void =>
    channel.send({ t: 'watch', botId: options.botId ?? BOT, watchId: 'w1', width: 1280, fps: 10, acks: 1, ...(options.viewId ? { viewId: options.viewId } : {}), ...extra })
  const answers = () => heard.filter((entry) => entry.header.t === 'view')
  const pictures = () => heard.filter((entry) => entry.picture)
  const updates = () => heard.filter((entry) => entry.header.t === 'update').map((entry) => entry.header.event as Record<string, unknown>)
  return {
    channel, heard, watch, answers, pictures, updates, unacked,
    ack: (n: number) => channel.send({ t: 'ack', n }),
    get ended() {
      return ended
    },
    close: () => channel.end()
  }
}

async function call(methods: RpcMethod[], name: string, params: unknown, node: string, level: BotLevel = 'full'): Promise<unknown> {
  botGate(() => level)(node, name)
  const context = { caller: { node, user: 'u' }, signal: new AbortController().signal, progress: () => undefined } as unknown as RpcContext
  const method = methods.find((entry) => entry.method === name)!
  const valid = method.validate ? method.validate(params) : params
  method.authorize?.(valid, context)
  await method.authorizeNew?.(valid, context)
  return method.handle(valid, context)
}

async function refusal(work: Promise<unknown>): Promise<NetError> {
  try {
    await work
  } catch (error) {
    expect(error).toBeInstanceOf(NetError)
    return error as NetError
  }
  throw new Error('expected a refusal')
}

const open: Array<{ close(): void }> = []
afterEach(() => {
  for (const view of open.splice(0)) view.close()
})

describe('the rows of the phone apps released before the native browser', () => {
  it('names get, hold and tab at version 1 and send at version 2 (focus-checked typing) in net.info.bots', () => {
    const versions = remoteBotVersions() as Record<string, number>
    expect(versions['bots.browser.get']).toBe(1)
    expect(versions['bots.browser.hold']).toBe(1)
    expect(versions['bots.browser.send']).toBe(2)
    expect(versions['bots.browser.tab']).toBe(1)
    expect(versions['bots.browser.resume']).toBe(1)
  })

  it('checks each row as the old desktop did', () => {
    const bad = (method: string, params: unknown) => expect(() => validateRemoteBotParams(method as never, params)).toThrow(NetError)
    expect(validateRemoteBotParams('bots.browser.get', { botId: BOT })).toEqual({ botId: BOT })
    bad('bots.browser.get', { botId: BOT, viewId: 'not an id!' })
    bad('bots.browser.get', { botId: BOT, frame: true })
    expect(validateRemoteBotParams('bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take', platform: 'other' } }).request).toEqual({ op: 'take' })
    bad('bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: 'h1' } })
    bad('bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'grab' } })
    const sent = { seq: 1, picture: 4, focus: 9, input: { kind: 'type', text: 'hi' } }
    expect(validateRemoteBotParams('bots.browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [sent, { seq: 2, skip: true }] }).inputs).toEqual([sent, { seq: 2, skip: true }])
    bad('bots.browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [] })
    bad('bots.browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [{ seq: 0, input: { kind: 'click', x: 1, y: 1 } }] })
    // Files come from the computer's own file dialog alone.
    bad('bots.browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_12', inputs: [{ seq: 1, input: { kind: 'files', token: 'files_abcdefgh' } }] })
    expect(validateRemoteBotParams('bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'show', tabId: 'tab-a' } }).request).toEqual({ op: 'show', tabId: 'tab-a' })
    expect(validateRemoteBotParams('bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: 'hold_12', requestId: 'ask_1' })).toEqual({ botId: BOT, viewId: 'v1', holdId: 'hold_12', requestId: 'ask_1' })
    bad('bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: 'bad', requestId: 'ask_1' })
    bad('bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: 'hold_12', requestId: 'bad id' })
    expect(validateRemoteBotParams('bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'close', tabId: 'tab-a' } }).request).toEqual({ op: 'close', tabId: 'tab-a' })
    bad('bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'steal', tabId: 'tab-a' } })
    bad('bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'new', url: 'javascript:alert(1)' } })
  })

  it('answers get with the bot’s own tabs only, in the old view’s shape', async () => {
    const { methods } = computer()
    const { browser } = await call(methods, 'bots.browser.get', { botId: BOT }, 'phone') as { browser: Record<string, unknown> }
    expect(browser).toEqual({
      open: true, control: 'bot', holder: 'bot', tabId: 'tab-a',
      tab: { url: 'https://example.org/a', title: 'A', pageKey: 'tab-a.3' },
      tabs: [{ id: 'tab-a', url: 'https://example.org/a', title: 'A' }],
      tabOperations: ['show', 'close'], loading: false, windowed: false, activations: []
    })
  })

  it('refuses holds and input to a device at Use, and every row once the bot is out of its reach', async () => {
    const use = computer({ level: 'use' })
    expect((await refusal(call(use.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, 'phone', 'use'))).code).toBe('forbidden')
    expect((await refusal(call(use.methods, 'bots.browser.send', { botId: BOT, viewId: 'v1', holdId: 'hold_1', inputs: [{ seq: 1, skip: true }] }, 'phone', 'use'))).code).toBe('forbidden')
    await call(use.methods, 'bots.browser.get', { botId: BOT }, 'phone')
    use.access.reach = false
    expect((await refusal(call(use.methods, 'bots.browser.get', { botId: BOT }, 'phone'))).code).toBe('stream_unknown')
  })
})

describe('mousse.botview over the native browser', () => {
  it('answers a watch, then pushes pictures in parts with their number, page key, viewport and size, each after the last was acked', async () => {
    const { device, host } = computer()
    const { link } = device()
    const view = phoneView(link, { acks: false })
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    expect(view.answers()[0]!.header).toMatchObject({ t: 'view', acks: true, browser: { open: true, tabId: 'tab-a', holder: 'bot', tab: { pageKey: 'tab-a.3' } } })
    const first = view.pictures()[0]!
    expect(first.header).toMatchObject({ t: 'update', n: expect.any(Number), pieces: Math.ceil(30_000 * 5 / (48 * 1024)) })
    expect(first.header.event).toMatchObject({ watchId: 'w1', viewport: { width: 400, height: 300 }, frame: { mimeType: 'image/jpeg', width: 800, height: 600, id: first.header.n, pageKey: 'tab-a.3' } })
    expect(first.picture!.toString()).toBe('first'.repeat(30_000))
    // Nothing more goes until this picture is acked, even as the page changes.
    host.pages[0]!.picture = 'second'
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(view.pictures()).toHaveLength(1)
    view.ack(view.unacked[0]!)
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(2))
    expect(view.pictures()[1]!.picture!.toString()).toBe('second'.repeat(30_000))
    expect((view.pictures()[1]!.header.n as number) > (first.header.n as number)).toBe(true)
    // The viewport was told once, with the first picture.
    expect(view.pictures()[1]!.header.event).not.toHaveProperty('viewport')
  })

  it('sends a picture again only when the page changed, and renews on each watch', async () => {
    const { device, host } = computer()
    const view = phoneView(device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const before = host.captures.mock.calls.length
    await vi.waitFor(() => expect(host.captures.mock.calls.length).toBeGreaterThan(before + 3))
    expect(view.pictures()).toHaveLength(1)
    view.watch()
    await vi.waitFor(() => expect(view.answers()).toHaveLength(2))
    host.pages[0]!.documentVersion = 4
    host.pages[0]!.picture = 'moved'
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(2))
    expect(view.pictures()[1]!.header.event).toMatchObject({ tab: { pageKey: 'tab-a.4' }, frame: { pageKey: 'tab-a.4' } })
  })

  it('ends a view whose watch is not renewed, and refuses a watch of a bot out of reach, at Off, or malformed', async () => {
    const c = computer()
    const view = phoneView(c.device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    c.clock.offset = 16_000
    await vi.waitFor(() => expect(view.ended).toBeDefined())
    expect(c.views.viewCount).toBe(0)

    c.clock.offset = 0
    c.access.reach = false
    const unreachable = phoneView(c.device().link)
    unreachable.watch()
    // The refusal is the stream's reset reason, which the phone reads as the view's end (`ThreadViewStream.errorOf`).
    await vi.waitFor(() => expect(unreachable.ended).toBe('stream_unknown'))

    c.access.reach = true
    c.access.level = 'off'
    const off = phoneView(c.device().link)
    off.watch()
    await vi.waitFor(() => expect(off.ended).toBe('forbidden'))

    c.access.level = 'full'
    const malformed = phoneView(c.device().link)
    malformed.watch({ width: 0 })
    await vi.waitFor(() => expect(malformed.ended).toBe('bad_request'))
  })

  it('ends a view at once when the device loses its reach (forbidden)', async () => {
    const c = computer()
    const view = phoneView(c.device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    c.access.level = 'off'
    c.changed()
    await vi.waitFor(() => expect(view.ended).toBeDefined())
    expect(view.heard.at(-1)!.header).toEqual({ t: 'end', reason: 'forbidden' })
  })
})

describe('a hold and its input', () => {
  /** A phone that watches with view `v1` and takes control: its picture, hold and focus. */
  async function held(c = computer(), options: { acks?: boolean } = {}) {
    const phone = c.device()
    const view = phoneView(phone.link, { viewId: 'v1', ...(options.acks === false ? { acks: false } : {}) })
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const taken = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take', platform: 'other' } }, phone.node) as {
      browser: Record<string, unknown>
      hold: { id: string; lastSeq: number; computer: string }
    }
    const picture = view.pictures()[0]!.header.n as number
    const send = (inputs: unknown[]) => call(c.methods, 'bots.browser.send', { botId: BOT, viewId: 'v1', holdId: taken.hold.id, inputs }, phone.node) as Promise<{ acks: Array<Record<string, unknown>>; lastSeq: number }>
    return { c, phone, view, taken, picture, send }
  }

  it('takes the followed tab: its control is the person’s, its id names the control epoch, and the view is told', async () => {
    const { c, view, taken } = await held()
    const control = c.host.controls.get('tab-a')!.current
    expect(control.kind).toBe('human')
    expect(taken.hold).toEqual({ id: `hold_${control.epoch}`, lastSeq: 0, computer: 'Desk' })
    expect(taken.browser).toMatchObject({ control: 'owner', holder: 'this-view', hold: taken.hold })
    await vi.waitFor(() => expect(view.updates().some((event) => event.holder === 'this-view' && event.control === 'owner')).toBe(true))
    // Where the keyboard is goes to the view that holds the tab.
    await vi.waitFor(() => expect(view.updates().some((event) => (event.focus as BrowserHostFocus | undefined)?.generation === 7)).toBe(true))
  })

  it('places a tap at the page’s CSS pixels on the picture the person saw, once per number', async () => {
    const { c, picture, send } = await held()
    const answer = await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])
    expect(answer).toEqual({ acks: [{ seq: 1, status: 'applied', focus: { kind: 'none', generation: 7 } }], lastSeq: 1 })
    expect(c.host.typed).toEqual([{ tabId: 'tab-a', version: 3, input: { kind: 'click', x: 0.25, y: 0.5 } }])
    // A retry of the same number is a duplicate, never applied again; a number past the next is a gap.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    expect((await send([{ seq: 3, picture, input: { kind: 'click', x: 1, y: 1 } }])).acks[0]).toMatchObject({ seq: 3, status: 'refused', reason: 'gap' })
    expect(c.host.typed).toHaveLength(1)
    // A skip uses its number and applies nothing.
    expect(await send([{ seq: 2, skip: true }])).toEqual({ acks: [{ seq: 2, status: 'refused', reason: 'skipped', text: 'Skipped' }], lastSeq: 2 })
  })

  it('scrolls, types and goes to an address, and refuses what the native browser cannot do instead of faking it', async () => {
    const { c, picture, send } = await held()
    const { acks } = await send([
      { seq: 1, picture, input: { kind: 'scroll', x: 200, y: 150, deltaX: 0, deltaY: 240.4 } },
      { seq: 2, focus: 7, input: { kind: 'type', text: 'hello' } },
      { seq: 3, input: { kind: 'keys', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } },
      { seq: 4, input: { kind: 'keys', type: 'up', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } },
      { seq: 5, input: { kind: 'navigate', url: 'https://example.com/' } },
      { seq: 6, input: { kind: 'dialog', accept: true } }
    ])
    expect(acks.map((ack) => [ack.seq, ack.status, ack.reason])).toEqual([
      [1, 'applied', undefined], [2, 'applied', undefined], [3, 'applied', undefined], [4, 'applied', undefined],
      [5, 'applied', undefined], [6, 'refused', 'failed']
    ])
    expect(c.host.done).toEqual(['navigate tab-a https://example.com/'])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([
      { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 240 },
      { kind: 'text', text: 'hello' },
      { kind: 'key', key: 'Enter' }
    ])
    expect(c.host.typed[1]!.focus).toBe(7)
  })

  it('waits for its own picture capture instead of refusing the input as busy', async () => {
    const { c, picture, send } = await held()
    c.host.hold()
    await vi.waitFor(() => expect(c.host.gate.inFlight).toBe(1))
    const sending = send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(c.host.typed).toEqual([])
    c.host.gate.release!()
    expect((await sending).acks).toEqual([{ seq: 1, status: 'applied', focus: { kind: 'none', generation: 7 } }])
    expect(c.host.typed).toHaveLength(1)
  })

  it('answers applied for an input that loaded a new page, and page-changed (never not-held) when the page moved under it', async () => {
    const { c, phone, view, taken, picture, send } = await held()
    c.host.gate.navigates = true
    c.host.pages[0]!.picture = 'loaded'
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ seq: 1, status: 'applied' })
    // A picture of the page it loaded; an input on it that the page leaves under it (a navigation mid-typing).
    await vi.waitFor(() => expect(view.pictures().some((entry) => (entry.header.event as { frame?: { pageKey?: string } }).frame?.pageKey === 'tab-a.4')).toBe(true))
    const fresh = view.pictures().at(-1)!.header.n as number
    c.host.gate.navigates = 'fails'
    const last = await send([{ seq: 2, picture: fresh, input: { kind: 'type', text: 'x' } }])
    expect(last.acks[0]).toMatchObject({ seq: 2, status: 'refused', reason: 'page-changed' })
    // The hold is still the device's.
    const renewed = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone.node) as { hold?: { id: string } }
    expect(renewed.hold?.id).toBe(taken.hold.id)
  })

  it('answers applied for a tap a single-page app turned into a new page version while the tab stayed the person’s', async () => {
    const { c, picture, send } = await held()
    c.host.gate.inPage = true
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ seq: 1, status: 'applied' })
    expect(c.host.typed).toHaveLength(1)
  })

  it('keeps where the keyboard went under the page version the input landed on', async () => {
    const { c, phone, picture, send } = await held()
    c.host.gate.navigates = true
    await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])
    c.host.hold()
    const { browser } = await call(c.methods, 'bots.browser.get', { botId: BOT, viewId: 'v1' }, phone.node) as { browser: Record<string, unknown> }
    expect(browser.focus).toEqual({ kind: 'text', generation: 107 })
    c.host.gate.release!()
  })

  it('needs the picture an input at a point was made on; keys and text go on the last picture this view was sent', async () => {
    const c = computer()
    const { send } = await held(c, { acks: false })
    // No picture: nothing at a point lands.
    const pointed = await send([
      { seq: 1, input: { kind: 'click', x: 10, y: 10 } },
      { seq: 2, input: { kind: 'scroll', x: 10, y: 10, deltaX: 0, deltaY: 100 } },
      { seq: 3, input: { kind: 'pointer', type: 'down', x: 10, y: 10, button: 'left', buttons: 1 } }
    ])
    expect(pointed.acks.map((ack) => ack.reason)).toEqual(['page-changed', 'page-changed', 'page-changed'])
    // Another device's view sees a newer page; this view was never sent it, so a key is not aimed at it.
    const laptop = phoneView(c.device().link, { viewId: 'v2' })
    open.push(laptop)
    c.host.pages[0]!.documentVersion = 4
    c.host.pages[0]!.picture = 'newer'
    laptop.watch()
    await vi.waitFor(() => expect(laptop.pictures().some((entry) => (entry.header.event as { frame?: { pageKey?: string } }).frame?.pageKey === 'tab-a.4')).toBe(true))
    const key = await send([{ seq: 4, input: { kind: 'keys', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } }])
    expect(key.acks[0]).toMatchObject({ seq: 4, status: 'refused', reason: 'page-changed' })
    expect(c.host.typed).toEqual([])
  })

  it('keeps each view its own pictures, and forgets what it knew of a tab once it closed', async () => {
    const c = computer({ framesKept: 2 })
    const { picture, send } = await held(c, { acks: false })
    const laptop = phoneView(c.device().link, { viewId: 'v2' })
    open.push(laptop)
    laptop.watch()
    for (const next of ['b', 'c', 'd']) {
      c.host.pages[0]!.picture = next
      await vi.waitFor(() => expect(laptop.pictures().at(-1)!.picture!.toString().startsWith(next)).toBe(true))
    }
    // The holder's picture is still the one its input names, whatever the other view was sent.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ status: 'applied' })
    const internals = c.views as unknown as { focused: Map<string, unknown>; viewports: Map<string, unknown> }
    expect(internals.focused.has('tab-a')).toBe(true)
    c.host.pages.splice(0, 1)
    await call(c.methods, 'bots.browser.get', { botId: BOT }, 'phone')
    expect(internals.focused.has('tab-a')).toBe(false)
    expect(internals.viewports.has('tab-a')).toBe(false)
  })

  it('presses, drags and releases at the page’s pixels, as a long press that selects text', async () => {
    const { c, picture, send } = await held()
    const { acks } = await send([
      { seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } },
      { seq: 2, picture, input: { kind: 'pointer', type: 'move', x: 200, y: 150, button: 'left', buttons: 1 } },
      { seq: 3, picture, input: { kind: 'pointer', type: 'up', x: 200, y: 150, button: 'left', buttons: 0 } }
    ])
    expect(acks.map((ack) => ack.status)).toEqual(['applied', 'applied', 'applied'])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([
      { kind: 'pointer', type: 'down', x: 0.25, y: 0.5 },
      { kind: 'pointer', type: 'move', x: 0.5, y: 0.5 },
      { kind: 'pointer', type: 'up', x: 0.5, y: 0.5 }
    ])
  })

  it('sends no press for a hover, and lets go of a held button even when its release is refused', async () => {
    const { c, picture, send } = await held()
    const { acks } = await send([
      { seq: 1, picture, input: { kind: 'pointer', type: 'move', x: 50, y: 50, button: 'none', buttons: 0 } },
      { seq: 2, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }
    ])
    expect(acks.map((ack) => ack.status)).toEqual(['applied', 'applied'])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([{ kind: 'pointer', type: 'down', x: 0.25, y: 0.5 }])
    // The page moved on under the press: the release on the old picture is refused, and the button is let go anyway.
    c.host.pages[0]!.documentVersion = 4
    const up = await send([{ seq: 3, picture, input: { kind: 'pointer', type: 'up', x: 120, y: 150, button: 'left', buttons: 0 } }])
    expect(up.acks[0]).toMatchObject({ seq: 3, status: 'refused', reason: 'page-changed' })
    expect(c.host.typed.at(-1)).toEqual({ tabId: 'tab-a', version: 4, input: { kind: 'pointer', type: 'up', x: 0.25, y: 0.5 } })
  })

  it('refuses typing for a focus that moved on (focus-changed), and nothing is typed', async () => {
    const { c, send } = await held()
    c.host.pages[0]!.focus = { kind: 'password', generation: 8 }
    const { acks } = await send([{ seq: 1, focus: 7, input: { kind: 'type', text: 'secret' } }])
    expect(acks).toEqual([{ seq: 1, status: 'refused', reason: 'focus-changed', text: expect.any(String), focus: { kind: 'none', generation: 7 } }])
    expect(c.host.typed).toEqual([])
  })

  it('refuses input on a picture of a page that is gone (page-changed), and nothing lands', async () => {
    const { c, picture, send } = await held()
    c.host.pages[0]!.documentVersion = 4
    const { acks } = await send([{ seq: 1, picture, input: { kind: 'click', x: 10, y: 10 } }])
    expect(acks[0]).toMatchObject({ seq: 1, status: 'refused', reason: 'page-changed' })
    expect((await send([{ seq: 2, picture: 99_999, input: { kind: 'click', x: 10, y: 10 } }])).acks[0]).toMatchObject({ reason: 'page-changed' })
    expect(c.host.typed).toEqual([])
  })

  it('refuses another view’s take (held_elsewhere) unless forced; a forced take ends the first hold and its view hears why', async () => {
    const { c, phone, view, taken, send } = await held()
    const laptop = c.device()
    const other = await refusal(call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take' } }, laptop.node))
    expect(other).toMatchObject({ code: 'conflict', details: { reason: 'held_elsewhere' } })
    const forced = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop.node) as { hold: { id: string } }
    expect(forced.hold.id).not.toBe(taken.hold.id)
    await vi.waitFor(() => expect(view.updates().some((event) => event.holdEnded === 'taken')).toBe(true))
    expect((await send([{ seq: 1, input: { kind: 'type', text: 'x' } }]).catch((error) => error))).toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
    const renew = await refusal(call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone.node))
    expect(renew.details).toMatchObject({ reason: 'hold_ended' })
  })

  it('ends as run out, not as taken by someone else, when the person’s message to the bot gives the tab back', async () => {
    const { c, view, send } = await held()
    c.host.controls.get('tab-a')!.handBackOwn()
    await vi.waitFor(() => expect(view.updates().some((event) => event.holdEnded === 'expired')).toBe(true))
    expect((await send([{ seq: 1, input: { kind: 'type', text: 'x' } }]).catch((error) => error))).toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
  })

  it('lets go of the first view’s pressed button, while that view still has the tab, before a forced take', async () => {
    const { c, picture, send } = await held()
    await send([{ seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }])
    const laptop = c.device()
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop.node)
    // The release went in under the first view's control, before the second took over.
    expect(c.host.typed.at(-1)).toEqual({ tabId: 'tab-a', version: expect.any(Number), input: { kind: 'pointer', type: 'up', x: 0.25, y: 0.5 } })
    expect(c.host.typed.map((entry) => entry.input.kind === 'pointer' ? entry.input.type : entry.input.kind)).toEqual(['down', 'up'])
  })

  it('lets go of the first view’s button after the drag move it still has on its way, when another view forces a take', async () => {
    const { c, picture, send } = await held()
    await send([{ seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }])
    c.host.holdInput()
    const moving = send([{ seq: 2, picture, input: { kind: 'pointer', type: 'move', x: 200, y: 150, button: 'left', buttons: 1 } }])
    await vi.waitFor(() => expect(c.host.typing.inFlight).toBe(1))
    const laptop = c.device()
    const taking = call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop.node)
    await new Promise((resolve) => setTimeout(resolve, 20))
    c.host.typing.through!()
    await Promise.all([moving, taking])
    expect(c.host.typed.map((entry) => entry.input)).toEqual([
      { kind: 'pointer', type: 'down', x: 0.25, y: 0.5 },
      { kind: 'pointer', type: 'move', x: 0.5, y: 0.5 },
      { kind: 'pointer', type: 'up', x: 0.5, y: 0.5 }
    ])
  })

  it('lets go of a press still on its way when another view forces a take', async () => {
    const { c, picture, send } = await held()
    c.host.holdInput()
    const pressing = send([{ seq: 1, picture, input: { kind: 'pointer', type: 'down', x: 100, y: 150, button: 'left', buttons: 1, clicks: 1 } }])
    await vi.waitFor(() => expect(c.host.typing.inFlight).toBe(1))
    const laptop = c.device()
    const taking = call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop.node)
    await new Promise((resolve) => setTimeout(resolve, 20))
    c.host.typing.through!()
    await Promise.all([pressing, taking])
    expect(c.host.typed.map((entry) => entry.input.kind === 'pointer' ? entry.input.type : entry.input.kind)).toEqual(['down', 'up'])
  })

  it('keeps the hold when the phone restarts its view (keyboard, rotation): the new view types on with it, the old one’s leftovers apply once', async () => {
    const { c, phone, view, taken, picture, send } = await held()
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ status: 'applied' })
    // The keyboard opens: rc.10 watches again from a new view, takes again (no force), and the old view gives back as it closes.
    const restarted = phoneView(phone.link, { viewId: 'v2' })
    open.push(restarted)
    restarted.watch()
    await vi.waitFor(() => expect(restarted.pictures().length).toBeGreaterThan(0))
    const again = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', platform: 'other' } }, phone.node) as { hold: { id: string; lastSeq: number } }
    expect(again.hold).toMatchObject({ id: taken.hold.id, lastSeq: 1 })
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken.hold.id } }, phone.node)
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('human')
    view.close()
    // The old view's input still on its way is the same number: a duplicate, never applied twice.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    // Typing from the new view lands, on the hold's id.
    const typed = await call(c.methods, 'bots.browser.send', { botId: BOT, viewId: 'v2', holdId: taken.hold.id, inputs: [{ seq: 2, focus: 7, input: { kind: 'type', text: 'hi' } }] }, phone.node) as { acks: Array<Record<string, unknown>> }
    expect(typed.acks[0]).toMatchObject({ seq: 2, status: 'applied' })
    expect(c.host.typed.map((entry) => entry.input)).toEqual([{ kind: 'click', x: 0.25, y: 0.5 }, { kind: 'text', text: 'hi' }])
    // Another device never carries it, even with its id.
    const laptop = c.device()
    expect(await refusal(call(c.methods, 'bots.browser.send', { botId: BOT, viewId: 'v2', holdId: taken.hold.id, inputs: [{ seq: 3, input: { kind: 'type', text: 'x' } }] }, laptop.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
    expect(c.host.typed).toHaveLength(2)
  })

  it('keeps the hold when the phone watches again after its view stream dropped, and types on with it', async () => {
    const { c, phone, view, taken } = await held()
    view.close()
    const back = phoneView(phone.link, { viewId: 'v3' })
    open.push(back)
    back.watch()
    await vi.waitFor(() => expect(back.pictures().length).toBeGreaterThan(0))
    const again = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v3', request: { op: 'take', platform: 'other' } }, phone.node) as { hold: { id: string } }
    expect(again.hold.id).toBe(taken.hold.id)
    const typed = await call(c.methods, 'bots.browser.send', { botId: BOT, viewId: 'v3', holdId: again.hold.id, inputs: [{ seq: 1, focus: 7, input: { kind: 'type', text: 'ok' } }] }, phone.node) as { acks: Array<Record<string, unknown>> }
    expect(typed.acks[0]).toMatchObject({ status: 'applied' })
    expect(c.host.typed.map((entry) => entry.input)).toEqual([{ kind: 'text', text: 'ok' }])
  })

  it('refuses a stale hold: renew and send after release answer hold_ended, and the tab is the bot’s again', async () => {
    const { c, phone, taken, send } = await held()
    const renewed = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone.node) as { hold: { id: string } }
    expect(renewed.hold.id).toBe(taken.hold.id)
    const released = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken.hold.id } }, phone.node) as { browser: Record<string, unknown> }
    expect(released.browser).toMatchObject({ control: 'bot', holder: 'bot' })
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('idle')
    for (const work of [
      call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'renew', holdId: taken.hold.id } }, phone.node),
      send([{ seq: 1, input: { kind: 'type', text: 'x' } }])
    ]) expect(await refusal(work)).toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
  })

  it('gives a run’s tab back to the run when the device loses Full, and on the device’s release', async () => {
    const c = computer()
    c.host.controls.observe('tab-a', 3).claim('run-1')
    const { phone } = await held(c)
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'human', interrupted: 'run-1' })
    c.access.level = 'use'
    c.changed()
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
    c.access.level = 'full'
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v9', request: { op: 'take' } }, phone.node)
    // Another connection of the device still serves it: its hold stays. Its last one gone, the run has the tab back.
    releaseUnservedViews(phone.node, true, { botViews: c.views, threadViews: { releaseNode: () => undefined } } as never)
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('human')
    releaseUnservedViews(phone.node, false, { botViews: c.views, threadViews: { releaseNode: () => undefined } } as never)
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
  })

  it('closes one of the bot’s tabs from another device (#3170), never another bot’s, and opens none', async () => {
    const c = computer()
    c.host.pages.push({ ...c.host.pages[0]!, id: 'tab-b', title: 'B', url: 'https://example.org/b', picture: 'bbb' })
    const closed = await call(c.methods, 'bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'close', tabId: 'tab-b' } }, 'phone') as { browser: Record<string, unknown> }
    expect(c.host.done).toEqual(['close tab-b'])
    expect(closed.browser).toMatchObject({ tabs: [{ id: 'tab-a' }], tabOperations: ['show', 'close'] })
    expect(await refusal(call(c.methods, 'bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'close', tabId: 'tab-x' } }, 'phone'))).toMatchObject({ code: 'conflict' })
    expect(await refusal(call(c.methods, 'bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'new', platform: 'other' } }, 'phone'))).toMatchObject({ code: 'conflict' })
    expect(c.host.done).toEqual(['close tab-b'])
  })

  it.each([
    ['reads', 'bots.browser.get', {}],
    ['takes', 'bots.browser.hold', { request: { op: 'take' } }],
    ['closes', 'bots.browser.tab', { request: { op: 'close', tabId: 'tab-a' } }]
  ])('never %s a tab once the device lost its access while the tabs were looked up', async (_does, row, params) => {
    const c = computer()
    const list = c.host.source.list
    let looked: () => void = () => undefined
    let through: () => void = () => undefined
    const looking = new Promise<void>((resolve) => { looked = resolve })
    c.host.source.list = async (signal) => {
      looked()
      await new Promise<void>((resolve) => { through = resolve })
      return list(signal)
    }
    const calling = refusal(call(c.methods, row, { botId: BOT, viewId: 'v1', ...params }, 'phone'))
    await looking
    c.access.level = 'off'
    c.changed()
    c.host.source.list = list
    through()
    expect((await calling).code).toBe('forbidden')
    expect(c.host.done).toEqual([])
    expect(c.host.controls.get('tab-a')?.current.kind ?? 'idle').toBe('idle')
  })

  it('takes the tab of the picture the person has, not the one the agent went to since', async () => {
    const c = computer()
    c.host.pages.push({ ...c.host.pages[0]!, id: 'tab-b', title: 'B', url: 'https://example.org/b', picture: 'bbb' })
    let target = 'tab-a'
    c.host.source.latestTarget = () => target
    const phone = c.device()
    const view = phoneView(phone.link, { viewId: 'v1', acks: false })
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    view.ack(view.unacked[0]!)
    await new Promise((resolve) => setTimeout(resolve, 20))
    c.host.hold()
    target = 'tab-b'
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone.node)
    expect(c.host.controls.get('tab-a')?.current.kind).toBe('human')
    expect(c.host.controls.get('tab-b')?.current.kind ?? 'idle').toBe('idle')
    c.host.gate.release!()
  })

  it('shows another of the bot’s tabs only: never another bot’s', async () => {
    const c = computer()
    c.host.pages.push({ ...c.host.pages[0]!, id: 'tab-b', title: 'B', url: 'https://example.org/b', picture: 'bbb' })
    const shown = await call(c.methods, 'bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'show', tabId: 'tab-a' } }, 'phone') as { browser: Record<string, unknown> }
    expect(shown.browser).toMatchObject({ tabId: 'tab-a', tabs: [{ id: 'tab-a' }, { id: 'tab-b' }] })
    expect(await refusal(call(c.methods, 'bots.browser.tab', { botId: BOT, viewId: 'v1', request: { op: 'show', tabId: 'tab-x' } }, 'phone'))).toMatchObject({ code: 'conflict' })
  })

  it('resumes an agent ask under the device’s hold, refuses stale/other/view-only callers, and keeps the ask open on hand-back without Resume', async () => {
    const c = computer()
    const control = c.host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Solve the captcha')
    const askId = control.openAsk!.askId
    const phone = c.device()
    const other = c.device()

    // Full device sees the ask and hostAsks; view-only device does not.
    const seen = await call(c.methods, 'bots.browser.get', { botId: BOT, viewId: 'v1' }, phone.node) as { browser: Record<string, unknown> }
    expect(seen.browser.ask).toEqual({ tabId: 'tab-a', requestId: askId })
    expect(seen.browser.hostAsks).toEqual([{ requestId: askId, tabId: 'tab-a', reason: 'Solve the captcha' }])
    c.access.level = 'use'
    const viewOnly = await call(c.methods, 'bots.browser.get', { botId: BOT, viewId: 'v2' }, other.node) as { browser: Record<string, unknown> }
    expect(viewOnly.browser.ask).toBeUndefined()
    expect(viewOnly.browser.hostAsks).toBeUndefined()
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v2', holdId: 'hold_1', requestId: askId }, other.node, 'use'))).toMatchObject({ code: 'forbidden' })
    c.access.level = 'full'

    // Resume without holding is refused with hold_ended.
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: 'hold_1', requestId: askId }, phone.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })

    // Take control and hand back without Resume: the ask stays open.
    const taken1 = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone.node) as { hold: { id: string } }
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken1.hold.id } }, phone.node)
    expect(control.current).toMatchObject({ kind: 'asked', runId: 'run-1', askId })

    // Take control again; another device or a wrong ask id is refused.
    const taken2 = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone.node) as { hold: { id: string } }
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: askId }, other.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: 'ask_wrong' }, phone.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'stale_ask' } })

    // Valid Resume clears the ask and keeps the hold; second Resume fails stale_ask; hand-back wakes the agent.
    const resumed = await call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: askId }, phone.node) as { browser: Record<string, unknown> }
    expect(resumed.browser.holder).toBe('this-view')
    expect(resumed.browser.ask).toBeUndefined()
    expect(resumed.browser.hostAsks).toBeUndefined()
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken2.hold.id, requestId: askId }, phone.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'stale_ask' } })
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken2.hold.id } }, phone.node)
    expect(control.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
  })

  it('applies a phone’s page size only while that phone holds control, and restores desktop layout on release, lost hold, or takeover (Option C)', async () => {
    const c = computer()
    const phoneA = c.device()
    const phoneB = c.device()
    const viewA = phoneView(phoneA.link, { viewId: 'va' })
    const viewB = phoneView(phoneB.link, { viewId: 'vb' })
    open.push(viewA, viewB)

    // Watching alone never changes the page size.
    viewA.watch({ page: { width: 390, height: 700, scale: 3 } })
    await vi.waitFor(() => expect(viewA.answers()).toHaveLength(1))
    expect(c.host.pageSizes).toEqual([])

    // Phone A takes control -> clamped to maxScale 2.
    const heldA = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'va', request: { op: 'take' } }, phoneA.node) as { hold: { id: string } }
    expect(c.host.pageSizes).toEqual([{ threadId: 'home', tabId: 'tab-a', page: { width: 390, height: 700, scale: 2 } }])

    // Phone B watching with a different size changes nothing.
    viewB.watch({ page: { width: 412, height: 915, scale: 2 } })
    await vi.waitFor(() => expect(viewB.answers()).toHaveLength(1))
    expect(c.host.pageSizes).toHaveLength(1)

    // Phone A rotating while holding updates the page size.
    viewA.watch({ page: { width: 700, height: 390, scale: 2 } })
    await vi.waitFor(() => expect(c.host.pageSizes).toHaveLength(2))
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 700, height: 390, scale: 2 } })

    // Phone B force-takes over -> switches to Phone B's size without flashing null.
    const heldB = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'vb', request: { op: 'take', force: true } }, phoneB.node) as { hold: { id: string } }
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 412, height: 915, scale: 2 } }))

    // Phone B hands back -> desktop layout restored (null).
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'vb', request: { op: 'release', holdId: heldB.hold.id } }, phoneB.node)
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: null })

    // Lost hold (desktop takes over) -> desktop layout restored (null).
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'va', request: { op: 'take' } }, phoneA.node)
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 700, height: 390, scale: 2 } })
    const control = c.host.controls.get('tab-a')!
    const desktop = new AbortController()
    control.takeOver(desktop.signal, control.current.epoch)
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: null }))
    expect(heldA.hold.id).not.toBe(heldB.hold.id)
    control.handBack(desktop.signal, control.current.epoch)

    // Re-watching without `page` clears the held view's requested page and restores desktop layout.
    const heldA2 = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'va', request: { op: 'take' } }, phoneA.node) as { hold: { id: string } }
    expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 700, height: 390, scale: 2 } })
    viewA.watch({ page: undefined })
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: null }))

    // Closing a held tab drops page tracking without sending a failing setPageSize(null) to the closed tab.
    viewA.watch({ page: { width: 390, height: 700, scale: 2 } })
    await vi.waitFor(() => expect(c.host.pageSizes.at(-1)).toEqual({ threadId: 'home', tabId: 'tab-a', page: { width: 390, height: 700, scale: 2 } }))
    const callsBeforeClose = c.host.pageSizes.length
    c.host.pages.splice(0, 1)
    c.host.controls.reconcile(c.host.pages)
    await vi.waitFor(() => expect(c.host.controls.get('tab-a')).toBeUndefined())
    expect(c.host.pageSizes.length).toBe(callsBeforeClose)

    // Ending a view clears its remembered page size.
    viewA.close()
    await vi.waitFor(() => expect(c.views.viewCount).toBe(1))
    expect(heldA2.hold.id).toBeTruthy()
  })

  it('retries after stale_document and empty_frame without reporting the browser unresponsive', async () => {
    const c = computer()
    const origCapture = c.host.source.capture
    const errors = [
      new BrowserHostTransportError('stale_document', 'The page changed while it was captured'),
      new BrowserHostTransportError('empty_frame', 'Captured frame is empty')
    ]
    c.host.source.capture = async (threadId, tabId, signal) => {
      const next = errors.shift()
      if (next) throw next
      return origCapture(threadId, tabId, signal)
    }
    const view = phoneView(c.device().link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1), { timeout: 3000 })
    expect(errors).toEqual([])
    expect(view.updates().some((event) => typeof event.stalled === 'string')).toBe(false)
  })
})

describe('a window of another computer, over the same stream and rows (`RemoteBrowsers`)', () => {
  /** Another computer's windows, watching the bots here; `lose` says which of their calls never arrive. */
  function windows(c: ReturnType<typeof computer>, lose: (row: string, params: Record<string, unknown>) => boolean = () => false) {
    const { node, link: first } = c.device()
    let link = first
    const rows: string[] = []
    const remote = new RemoteBrowsers({
      whose: 'bot',
      open: () => link.outbound.open('mousse.botview'),
      call: async (_node, row, params) => {
        rows.push(row)
        if (lose(row, params)) throw new DomainRpcError('computer_offline', 'Lost.')
        return call(c.methods, row, params, node)
      }
    })
    open.push(remote)
    const there = newId('node') as NodeId
    return {
      rows,
      /** A better connection takes over: new streams open on it, and the one before closes. */
      replacePath: () => {
        const before = link
        link = c.device(node).link
        before.cut('path_replaced')
      },
      cut: () => link.cut(),
      view: (tabId?: string) => remote.view(there, BOT, tabId),
      control: (params: Parameters<RemoteBrowsers['control']>[2]) => remote.control(there, BOT, params)
    }
  }
  const text = (data: string): string => Buffer.from(data, 'base64').toString().slice(0, 6)

  it('gets each new picture as the page changes, asking no row for one', async () => {
    const c = computer()
    const w = windows(c)
    const first = await w.view()
    expect(first).toMatchObject({ tabs: [{ id: 'tab-a', title: 'A' }], frame: { tabId: 'tab-a', width: 800, height: 600, control: { held: false } } })
    expect(text(first.frame!.data)).toBe('firstf')
    const next = w.view()
    c.host.pages[0]!.picture = 'second'
    expect(text((await next).frame!.data)).toBe('second')
    expect(w.rows).toEqual([])
  })

  it('shows a device at Use the picture and its other tabs, with no control', async () => {
    const c = computer({ level: 'use' })
    c.host.pages.push({ ...c.host.pages[0]!, id: 'tab-b', title: 'B', picture: 'other' })
    const w = windows(c)
    expect((await w.view()).frame).not.toHaveProperty('control')
    const other = await w.view('tab-b')
    expect(other.frame).toMatchObject({ tabId: 'tab-b' })
    expect(text(other.frame!.data)).toBe('othero')
    // Allowed to use it meanwhile: control shows without a new watch.
    c.access.level = 'full'
    expect((await w.view('tab-b')).frame).toHaveProperty('control')
  })

  it('takes the tab the person sees though the agent went to another one, and sends a press there', async () => {
    const c = computer()
    c.host.pages.push({ ...c.host.pages[0]!, id: 'tab-b', title: 'B', picture: 'other' })
    let target = 'tab-a'
    c.host.source.latestTarget = () => target
    const w = windows(c)
    const { frame } = await w.view()
    target = 'tab-b'
    await vi.waitFor(async () => expect((await w.view()).frame!.tabId).toBe('tab-b'))
    const at = { tabId: 'tab-a', documentVersion: frame!.documentVersion }
    const taken = await w.control({ ...at, op: 'take', epoch: frame!.control!.epoch })
    expect(taken.held).toBe(true)
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('human')
    expect(c.host.controls.get('tab-b')!.current.kind).toBe('idle')
    const held = (await w.view('tab-a')).frame!
    expect(held).toMatchObject({ tabId: 'tab-a', control: taken })
    await w.control({ tabId: 'tab-a', documentVersion: held.documentVersion, epoch: taken.epoch, op: 'input', input: { kind: 'click', x: 0.25, y: 0.5 } })
    expect(c.host.typed.map((entry) => entry.tabId)).toEqual(['tab-a'])
  })

  it('gives the tab back to the waiting agent after Resume even when the first tries to are lost', async () => {
    const c = computer()
    const control = c.host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Solve the captcha')
    let losses = 2
    const w = windows(c, (_row, params) => (params.request as { op?: string } | undefined)?.op === 'release' && losses-- > 0)
    const { frame } = await w.view()
    expect(frame!.ask).toEqual({ requestId: control.openAsk!.askId, reason: 'Solve the captcha' })
    await w.control({ tabId: 'tab-a', documentVersion: frame!.documentVersion, epoch: frame!.control!.epoch, op: 'resume', requestId: frame!.ask!.requestId })
    await vi.waitFor(() => expect(control.current).toMatchObject({ kind: 'agent', runId: 'run-1' }), { timeout: 5_000 })
  })

  it('goes on over the connection that replaced its own, with the tab still held', async () => {
    const c = computer()
    const w = windows(c)
    const { frame } = await w.view()
    const at = { tabId: 'tab-a', documentVersion: frame!.documentVersion }
    const taken = await w.control({ ...at, op: 'take', epoch: frame!.control!.epoch })
    await w.view()
    const next = w.view()
    w.replacePath()
    c.host.pages[0]!.picture = 'second'
    expect((await next).frame!.control).toEqual(taken)
    await vi.waitFor(async () => expect(text((await w.view()).frame!.data)).toBe('second'))
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('human')
    await w.control({ ...at, epoch: taken.epoch, op: 'input', input: { kind: 'click', x: 0.25, y: 0.5 } })
    expect(c.host.typed.map((entry) => entry.tabId)).toEqual(['tab-a'])
  })

  it('ends when its connection is lost and none took over', async () => {
    const c = computer()
    const w = windows(c)
    await w.view()
    const next = w.view()
    w.cut()
    await expect(next).rejects.toMatchObject({ code: 'computer_offline' })
  })
})
