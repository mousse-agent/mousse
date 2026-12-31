/**
 * A bot's browser watched and used from the phone app (mousse-client `src/connection/botBrowser.ts`) and from another
 * computer's windows (`RemoteBrowsers`), through the rows `bots.browser.*` and a `mousse.botview` stream: who may drive
 * a tab, which page their input reaches, and who has the tab afterwards. What bots and threads share and a thread's
 * browser already proves is in `legacyThreadBrowser.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import { LegacyBotBrowsers } from '../../../../src/mms/bridge/remote/legacyBotBrowser'
import { RemoteBrowsers } from '../../../../src/mms/bridge/routed/remoteBrowsers'
import { BOT, OTHER_BOT, nativeHost } from './legacyFakes'
import { remoteBotMethods, type RemoteBotsPort } from '../../../../src/mms/bridge/remote/RemoteBots'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { Channel } from '../../../../src/mms/netEngine/session/transport'
import type { EngineMessage } from '../../../../src/mms/netEngine/session/frame'
import type { RpcContext, RpcMethod } from '../../../../src/mms/net/contracts'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { releaseUnservedViews } from '../../../../src/mms/netEngine/NetEngineService'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

/** A computer serving the layer on its engine host, and two devices (a phone and another) reaching it. */
function computer() {
  const host = nativeHost()
  const access = { reach: true }
  const listeners = new Set<() => void>()
  const views = new LegacyBotBrowsers({
    source: () => host.source,
    bot: (botId) => {
      if (botId !== BOT && botId !== OTHER_BOT) throw new Error('gone')
    },
    reach: {
      canReach: () => access.reach,
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    computer: () => 'Desk',
    lingerMs: 50
  })
  const changed = (): void => {
    for (const listener of listeners) listener()
  }
  const device = (node?: NodeId): ReturnType<typeof devicePair> => devicePair(views, node)
  const methods = remoteBotMethods({
    bots: () => ({ get: (botId: string) => ({ summary: { id: botId } }) } as unknown as RemoteBotsPort),
    reach: { canReach: () => access.reach, isPhone: () => true },
    legacyBrowser: views
  })
  return { host, views, access, changed, device, methods }
}

/** One device's link to the computer: its engine host serves `mousse.botview` with the layer. `node`: a device it has. */
function devicePair(views: LegacyBotBrowsers, node = newId('node') as NodeId) {
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: node, grant: '1', endpoint: 'e' })
  new EngineHost(link.inbound, {
    gate: () => undefined,
    level: () => 'full',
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

/** A view as the phone's `ThreadViewStream` reads one: its whole pictures, acked when `acks`. */
function phoneView(link: ReturnType<typeof fakeLink>, options: { viewId: string; acks?: boolean }) {
  const channel = new Channel(link.outbound.open('mousse.botview'))
  const heard: Heard[] = []
  let assembling: { header: EngineMessage['header']; left: number; parts: Uint8Array[] } | undefined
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
  const watch = (): void => channel.send({ t: 'watch', botId: BOT, watchId: 'w1', width: 1280, fps: 10, acks: 1, viewId: options.viewId })
  const pictures = () => heard.filter((entry) => entry.picture)
  return {
    watch, pictures, unacked,
    ack: (n: number) => channel.send({ t: 'ack', n }),
    close: () => channel.end()
  }
}

async function call(methods: RpcMethod[], name: string, params: unknown, node: string): Promise<unknown> {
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

describe('a hold and its input', () => {
  /** A phone that watches with view `v1` and takes control. */
  async function held(c = computer(), options: { acks?: boolean } = {}) {
    const phone = c.device()
    const view = phoneView(phone.link, { viewId: 'v1', ...(options.acks === false ? { acks: false } : {}) })
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const taken = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take', platform: 'other' } }, phone.node) as { hold: { id: string } }
    const picture = view.pictures()[0]!.header.n as number
    const send = (inputs: unknown[]) => call(c.methods, 'bots.browser.send', { botId: BOT, viewId: 'v1', holdId: taken.hold.id, inputs }, phone.node) as Promise<{ acks: Array<Record<string, unknown>>; lastSeq: number }>
    return { c, phone, taken, picture, send }
  }

  it('answers applied for a tap a single-page app turned into a new page version while the tab stayed the person’s', async () => {
    const { c, picture, send } = await held()
    c.host.gate.inPage = true
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ seq: 1, status: 'applied' })
    expect(c.host.typed).toHaveLength(1)
  })

  it('sends a key to the page this device was last shown, never to a newer one only another device saw', async () => {
    const c = computer()
    const { send } = await held(c, { acks: false })
    const laptop = phoneView(c.device().link, { viewId: 'v2' })
    open.push(laptop)
    c.host.pages[0]!.documentVersion = 4
    c.host.pages[0]!.picture = 'newer'
    laptop.watch()
    await vi.waitFor(() => expect(laptop.pictures().some((entry) => (entry.header.event as { frame?: { pageKey?: string } }).frame?.pageKey === 'tab-a.4')).toBe(true))
    const key = await send([{ seq: 1, input: { kind: 'keys', type: 'down', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } }])
    expect(key.acks[0]).toMatchObject({ seq: 1, status: 'refused', reason: 'page-changed' })
    expect(c.host.typed).toEqual([])
  })

  it('refuses another view’s take (held_elsewhere) unless forced; a forced take ends the first hold', async () => {
    const { c, taken, send } = await held()
    const laptop = c.device()
    const other = await refusal(call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take' } }, laptop.node))
    expect(other).toMatchObject({ code: 'conflict', details: { reason: 'held_elsewhere' } })
    const forced = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v2', request: { op: 'take', force: true } }, laptop.node) as { hold: { id: string } }
    expect(forced.hold.id).not.toBe(taken.hold.id)
    expect((await send([{ seq: 1, input: { kind: 'type', text: 'x' } }]).catch((error) => error))).toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
  })

  it('gives a run’s tab back to the run when the device loses Full, and on the device’s release', async () => {
    const c = computer()
    c.host.controls.observe('tab-a', 3).claim('run-1')
    const { phone } = await held(c)
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'human', interrupted: 'run-1' })
    c.access.reach = false
    c.changed()
    expect(c.host.controls.get('tab-a')!.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
    c.access.reach = true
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
    c.access.reach = false
    c.changed()
    c.host.source.list = list
    through()
    expect((await calling).code).toBe('stream_unknown')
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
    await vi.waitFor(() => expect(c.host.captures.mock.calls.length).toBeGreaterThan(1))
    c.host.hold()
    target = 'tab-b'
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone.node)
    expect(c.host.controls.get('tab-a')?.current.kind).toBe('human')
    expect(c.host.controls.get('tab-b')?.current.kind ?? 'idle').toBe('idle')
    c.host.gate.release!()
  })

  it('resumes an agent’s ask once, under this device’s own hold alone, and the run has the tab back with it', async () => {
    const c = computer()
    const control = c.host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Solve the captcha')
    const askId = control.openAsk!.askId
    const phone = c.device()
    const other = c.device()

    // Resume without holding is refused with hold_ended.
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: 'hold_1', requestId: askId }, phone.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })

    // Take control; another device or a wrong ask id is refused.
    const taken = await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'take' } }, phone.node) as { hold: { id: string } }
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken.hold.id, requestId: askId }, other.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'hold_ended' } })
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken.hold.id, requestId: 'ask_wrong' }, phone.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'stale_ask' } })

    // Valid Resume clears the ask and keeps the hold; second Resume fails stale_ask; hand-back wakes the agent.
    const resumed = await call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken.hold.id, requestId: askId }, phone.node) as { browser: Record<string, unknown> }
    expect(resumed.browser.holder).toBe('this-view')
    expect(resumed.browser.ask).toBeUndefined()
    expect(await refusal(call(c.methods, 'bots.browser.resume', { botId: BOT, viewId: 'v1', holdId: taken.hold.id, requestId: askId }, phone.node)))
      .toMatchObject({ code: 'conflict', details: { reason: 'stale_ask' } })
    await call(c.methods, 'bots.browser.hold', { botId: BOT, viewId: 'v1', request: { op: 'release', holdId: taken.hold.id } }, phone.node)
    expect(control.current).toMatchObject({ kind: 'agent', runId: 'run-1' })
  })
})

describe('a window of another computer, over the same stream and rows (`RemoteBrowsers`)', () => {
  /** Another computer's windows, watching the bots here; `lose` says which of their calls never arrive. */
  function windows(c: ReturnType<typeof computer>, lose: (row: string, params: Record<string, unknown>) => boolean = () => false) {
    const { node, link: first } = c.device()
    let link = first
    const remote = new RemoteBrowsers({
      whose: 'bot',
      computer: (at) => ({ node: at, name: 'Studio' }),
      open: () => link.outbound.open('mousse.botview'),
      call: async (_node, row, params) => {
        if (lose(row, params)) throw new DomainRpcError('computer_offline', 'Lost.')
        return call(c.methods, row, params, node)
      }
    })
    open.push(remote)
    const there = newId('node') as NodeId
    return {
      /** A better connection takes over: new streams open on it, and the one before closes. */
      replacePath: () => {
        const before = link
        link = c.device(node).link
        before.cut('path_replaced')
      },
      view: (tabId?: string) => remote.view(there, BOT, tabId),
      control: (params: Parameters<RemoteBrowsers['control']>[2]) => remote.control(there, BOT, params)
    }
  }
  const text = (data: string): string => Buffer.from(data, 'base64').toString().slice(0, 6)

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

  it('gives the tab back to the waiting agent after Resume even when the first try to is lost', async () => {
    const c = computer()
    const control = c.host.controls.observe('tab-a', 3)
    control.claim('run-1')
    control.ask('run-1', 'Solve the captcha')
    let losses = 1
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
})
