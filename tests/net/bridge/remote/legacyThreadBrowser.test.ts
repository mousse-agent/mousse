/**
 * A thread's browser as the phone app (mousse-client `src/connection/threadPanels.ts`, `src/net/engine/threadView.ts`)
 * and other computers' windows (`RemoteBrowsers`) watch and use it: a view stream that is a `mousse.rpc` stream of the thread's
 * lane whose first message is a `browser.watch`, and the hold, input and tab of the routed rows, on the same layer as a
 * bot's (`LegacyBrowsers`), whose holds and input are proved here for both. A device reaches only that thread's tabs, under the routed checks read again on each change.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import { LegacyThreadBrowsers, THREAD_VIEW_WATCH } from '../../../../src/mms/bridge/remote/legacyBotBrowser'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { Channel } from '../../../../src/mms/netEngine/session/transport'
import type { EngineMessage } from '../../../../src/mms/netEngine/session/frame'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'
import { nativeHost } from './legacyFakes'

const THREAD = 'thread-1'

/** This computer: its threads' tabs on the native host, and the routed checks a device's caller passes or not. */
function computer() {
  const host = nativeHost()
  host.pages[0]!.threadId = THREAD
  host.pages[1]!.threadId = 'thread-2'
  const access = { view: true, shared: new Set([THREAD, 'thread-2']) }
  const listeners = new Set<() => void>()
  const views = new LegacyThreadBrowsers({
    source: () => host.source,
    admit: (_caller, threadId) => {
      if (!access.view) throw new NetError('forbidden')
      if (!access.shared.has(threadId)) throw new NetError('stream_unknown', 'This thread is gone.')
    },
    shared: (threadId) => access.shared.has(threadId),
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    computer: () => 'Desk',
    lingerMs: 50
  })
  const changed = (): void => {
    for (const listener of listeners) listener()
  }
  return { host, views, access, changed }
}

/** A device's link: its engine host hands a `mousse.rpc` stream whose first message is a watch to the layer. */
function device(views: LegacyThreadBrowsers) {
  const node = newId('node') as NodeId
  const caller = { node, user: 'owner', grant: '1' }
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: node, grant: '1', endpoint: 'e' })
  new EngineHost(link.inbound, {
    gate: () => undefined,
    level: () => 'full',
    caller: () => caller,
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Desk',
    rpc: { dispatch: async () => ({}), result: async () => null, cancel: async () => undefined },
    threadview: (engineCaller: { node: string }, channel: Channel) => views.attach({ node: engineCaller.node, caller: engineCaller }, channel)
  } as never)
  helloFirst(link.outbound)
  return { node, caller, link, as: { node, caller } }
}

/** A view as the phone's `ThreadViewStream` reads a thread's: whole pictures (acked), a refusal, the end. */
function threadView(link: ReturnType<typeof fakeLink>, viewId = 'v1') {
  const channel = new Channel(link.outbound.open('mousse.rpc'))
  const heard: Array<{ header: EngineMessage['header']; picture?: Buffer }> = []
  let assembling: { header: EngineMessage['header']; left: number; parts: Uint8Array[] } | undefined
  let ended: string | undefined
  channel.onMessage((message) => {
    const header = message.header
    if (header.t !== 'part') assembling = undefined
    if (header.t === 'update' && typeof header.pieces === 'number') assembling = { header, left: header.pieces, parts: [] }
    else if (header.t !== 'part') return void heard.push({ header })
    if (!assembling) return
    assembling.parts.push(message.parts[0]!)
    if (--assembling.left > 0) return
    heard.push({ header: assembling.header, picture: Buffer.concat(assembling.parts) })
    if (channel.isOpen()) channel.send({ t: 'ack', n: assembling.header.n })
    assembling = undefined
  })
  channel.onEnd((reason) => {
    ended = reason ?? 'fin'
  })
  const watch = (extra: Record<string, unknown> = {}): void =>
    channel.send({ t: THREAD_VIEW_WATCH, threadId: THREAD, watchId: 'w1', width: 1280, fps: 10, acks: 1, viewId, page: { width: 400, height: 300 }, ...extra })
  return {
    watch,
    pictures: () => heard.filter((entry) => entry.picture),
    errors: () => heard.filter((entry) => entry.header.t === 'error' || entry.header.t === 'end'),
    get ended() {
      return ended
    },
    close: () => channel.end()
  }
}

const open: Array<{ close(): void }> = []
afterEach(() => {
  for (const view of open.splice(0)) view.close()
})

describe("a thread's browser on its lane", () => {
  it('holds, taps on the picture the person saw once per number, checks focus and the page, shows only its tabs, and hands back', async () => {
    const { host, views } = computer()
    const { link, as } = device(views)
    const view = threadView(link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    const picture = view.pictures()[0]!.header.n as number
    const taken = await views.hold(as, THREAD, 'v1', { op: 'take' })
    expect(taken.browser).toMatchObject({ control: 'owner', holder: 'this-view' })
    expect(host.controls.get('tab-a')!.current.kind).toBe('human')
    const send = (inputs: Parameters<typeof views.send>[4]) => views.send(as, THREAD, 'v1', taken.hold!.id, inputs)
    expect(await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).toEqual({ acks: [{ seq: 1, status: 'applied', focus: { kind: 'none', generation: 7 } }], lastSeq: 1 })
    // A lost reply's input sent again is a duplicate, never applied twice.
    expect((await send([{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    // One that overtook the input before it waits its turn: applied now, the one before would count as sent and be lost.
    expect((await send([{ seq: 3, picture, input: { kind: 'click', x: 1, y: 1 } }])).acks[0]).toMatchObject({ status: 'refused', reason: 'gap' })
    expect(host.typed).toEqual([{ tabId: 'tab-a', version: 3, input: { kind: 'click', x: 0.25, y: 0.5 } }])
    // Typing for a field the keyboard left is refused; so is a tap on a page that is gone.
    host.pages[0]!.focus = { kind: 'password', generation: 8 }
    expect((await send([{ seq: 2, focus: 7, input: { kind: 'type', text: 'secret' } }])).acks[0]).toMatchObject({ status: 'refused', reason: 'focus-changed' })
    host.pages[0]!.documentVersion = 4
    expect((await send([{ seq: 3, picture, input: { kind: 'click', x: 10, y: 10 } }])).acks[0]).toMatchObject({ status: 'refused', reason: 'page-changed' })
    expect(host.typed).toHaveLength(1)
    // Another thread's tab is not this one's to show.
    await expect(views.tab(as, THREAD, 'v1', { op: 'show', tabId: 'tab-x' })).rejects.toMatchObject({ code: 'conflict' })
    await views.hold(as, THREAD, 'v1', { op: 'release', holdId: taken.hold!.id })
    expect(host.controls.get('tab-a')!.current.kind).toBe('idle')
    await expect(send([{ seq: 4, input: { kind: 'type', text: 'x' } }])).rejects.toMatchObject({ details: { reason: 'hold_ended' } })
  })

  it('keeps the hold for the same device and person across a restarted view; another person or device never carries it', async () => {
    const { host, views } = computer()
    const { link, as } = device(views)
    const first = threadView(link, 'v1')
    open.push(first)
    first.watch()
    await vi.waitFor(() => expect(first.pictures()).toHaveLength(1))
    const picture = first.pictures()[0]!.header.n as number
    const taken = await views.hold(as, THREAD, 'v1', { op: 'take' })
    expect((await views.send(as, THREAD, 'v1', taken.hold!.id, [{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks[0]).toMatchObject({ status: 'applied' })
    // The phone's keyboard opens: a new view watches and takes again, and the old one gives back as it closes.
    const second = threadView(link, 'v2')
    open.push(second)
    second.watch({ viewId: 'v2' })
    await vi.waitFor(() => expect(second.pictures().length).toBeGreaterThan(0))
    const again = await views.hold(as, THREAD, 'v2', { op: 'take' })
    expect(again.hold).toMatchObject({ id: taken.hold!.id, lastSeq: 1 })
    expect(again.browser).toMatchObject({ holder: 'this-view' })
    await views.hold(as, THREAD, 'v1', { op: 'release', holdId: taken.hold!.id })
    expect(host.controls.get('tab-a')!.current.kind).toBe('human')
    // The old view's input on its way applies once; the new view types on with the same hold.
    expect((await views.send(as, THREAD, 'v1', taken.hold!.id, [{ seq: 1, picture, input: { kind: 'click', x: 100, y: 150 } }])).acks).toEqual([{ seq: 1, status: 'duplicate' }])
    expect((await views.send(as, THREAD, 'v2', taken.hold!.id, [{ seq: 2, focus: 7, input: { kind: 'type', text: 'hi' } }])).acks[0]).toMatchObject({ status: 'applied' })
    expect(host.typed.map((entry) => entry.input)).toEqual([{ kind: 'click', x: 0.25, y: 0.5 }, { kind: 'text', text: 'hi' }])
    // Another person on the same device, or another device, with the hold's id: refused, nothing typed.
    const stranger = { node: as.node, caller: { ...as.caller, user: 'someone-else' } }
    await expect(views.send(stranger, THREAD, 'v2', taken.hold!.id, [{ seq: 3, input: { kind: 'type', text: 'x' } }])).rejects.toMatchObject({ details: { reason: 'hold_ended' } })
    const other = device(views)
    await expect(views.send(other.as, THREAD, 'v2', taken.hold!.id, [{ seq: 3, input: { kind: 'type', text: 'x' } }])).rejects.toMatchObject({ details: { reason: 'hold_ended' } })
    expect(host.typed).toHaveLength(2)
  })

  it('closes no tab of another thread, and none another device holds', async () => {
    const { host, views } = computer()
    const { as } = device(views)
    await expect(views.tab(as, THREAD, 'v1', { op: 'close', tabId: 'tab-x' })).rejects.toMatchObject({ details: { reason: 'browser_tab_not_ready' } })
    await views.hold(as, THREAD, 'v1', { op: 'take' })
    const other = device(views)
    await expect(views.tab(other.as, THREAD, 'v9', { op: 'close', tabId: 'tab-a' })).rejects.toMatchObject({ details: { reason: 'held_elsewhere' } })
    expect(host.done).toEqual([])
  })

  it('ends the hold and the view when the device may no longer watch or the thread is not shared', async () => {
    const c = computer()
    const { link, as } = device(c.views)
    const view = threadView(link)
    open.push(view)
    view.watch()
    await vi.waitFor(() => expect(view.pictures()).toHaveLength(1))
    await c.views.hold(as, THREAD, 'v1', { op: 'take' })
    c.access.shared.delete(THREAD)
    c.changed()
    expect(c.host.controls.get('tab-a')!.current.kind).toBe('idle')
    await vi.waitFor(() => expect(view.errors().some((entry) => entry.header.reason === 'stream_unknown')).toBe(true))
    // A new watch of it is refused as gone; one of another thread at a device that may not view, as forbidden.
    const again = threadView(link)
    open.push(again)
    again.watch()
    await vi.waitFor(() => expect(again.ended).toBeDefined())
    c.access.view = false
    const other = threadView(link)
    open.push(other)
    other.watch({ threadId: 'thread-2' })
    await vi.waitFor(() => expect(other.ended).toBe('forbidden'))
  })
})
