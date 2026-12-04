/**
 * The shared view stream (`mousse.view`, #2706): a computer opens one only once both apps said `view-stream` in the
 * hello of the connection in use, which each says only while its own helper carries the label (mousse-net
 * `view-stream`) and something there serves views. Every other case is refused before a byte is sent, with a version
 * refusal that names which computer needs the update; a pairing of the older transport is named as such. Nothing else
 * on the connection changes: calls keep answering on it, with every view place taken too (the places themselves, per
 * connection, are `appChannel.test.ts`'s).
 *
 * The rows, each a viewer calling an owner:
 *   owner helper     owner serves   viewer helper    viewer serves   ->  outcome
 *   view-stream      yes            view-stream      yes                 opens, bulk, served with the caller's id
 *   none             yes            view-stream      yes                 refused, update there
 *   view-stream      no (older app) view-stream      yes                 refused, update there
 *   view-stream      yes            none             yes                 refused, update here
 *   view-stream      yes            view-stream      no                  refused, update here
 * and on the owner, whatever a caller opens: a view from a caller whose hello did not say it, or after the owner stopped
 * serving, is reset unread. A helper changed under a computer is learned again from the next connection's hello.
 *
 * With `MOUSSE_NET_HELPER` set every computer runs that one real helper: the rows that need two helpers are skipped,
 * and the first row checks the real helper's own answer (it opens with a helper that lists `view-stream`, and is
 * refused here with one that does not).
 */
import { afterAll, describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net/errors'
import { newId, type NodeId } from '../../src/shared/net'
import { PeerDirectory, type EngineDirectoryPort } from '../../src/mms/bridge/peers'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { Channel, type EngineStream } from '../../src/mms/netEngine/session/transport'
import type { EngineMessage } from '../../src/mms/netEngine/session/frame'
import { Fabric, REAL_HELPER, eventually, type Computer } from './checks/harness'

const BASE = ['grant-roles']
const identityOf = (name: string) => Buffer.from(`endpoint-${name}`).toString('hex')

let made = 0
/** A computer on `helper`'s features (unless the run uses a real helper), serving views unless `serves` is false. */
async function computer(
  fabric: Fabric,
  role: string,
  options: { helper?: 'new' | 'old'; serves?: boolean } = {}
): Promise<Computer & { served: Array<{ caller: NodeId; stream: EngineStream; channel: Channel }>; serve(): void }> {
  const name = `view-${role}-${++made}`
  const identity = identityOf(name)
  fabric.network.routes.set(identity, [`tcp://192.168.64.${made}:47100`])
  fabric.network.ports.set(identity, 47100)
  if (options.helper === 'old') fabric.network.featuresOf.set(identity, [...BASE])
  const on = await fabric.computer(name)
  const served: Array<{ caller: NodeId; stream: EngineStream; channel: Channel }> = []
  // An echo owner: each message comes back with the caller it was served to, and its half ends when the viewer's does.
  const serve = () =>
    void on.mms.netEngine.serveViews((caller, stream) => {
      const channel = new Channel(stream)
      served.push({ caller, stream, channel })
      channel.onMessage((message) => channel.send({ ...message.header, t: 'echo', caller }))
      channel.onEnd(() => channel.end())
    })
  if (options.serves !== false) serve()
  return Object.assign(on, { served, serve })
}

/** `viewer` pairs with `owner` and connects: the owner's id on the viewer and the viewer's on the owner. */
async function paired(fabric: Fabric, owner: Computer, viewer: Computer) {
  const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, viewer)
  await fabric.connect(viewer, ownerOnCaller)
  return { node: ownerOnCaller, viewerOnOwner: callerOnOwner }
}

/** A call on the connection in use answers (the calls a refused view must leave alone). */
async function callAnswers(viewer: Computer, node: NodeId): Promise<void> {
  const answer = await viewer.mms.netEngine
    .client(node)
    .rpc('bridge.access.mine', {}, { id: newId('rpc'), deadlineMs: 10_000 })
  expect(answer).toBeDefined()
}

/** The first message back on `stream`, or the reason it ended. */
function firstAnswer(stream: EngineStream, send?: EngineMessage['header']): Promise<{ header?: EngineMessage['header']; end?: string }> {
  const channel = new Channel(stream)
  const answer = new Promise<{ header?: EngineMessage['header']; end?: string }>((resolve) => {
    channel.onMessage((message) => resolve({ header: message.header }))
    channel.onEnd((reason) => resolve({ end: reason ?? 'fin' }))
  })
  if (send) channel.send(send)
  return answer
}

function refusal(open: () => unknown): { code?: string; reason?: unknown; where?: unknown } {
  try {
    open()
  } catch (error) {
    if (!(error instanceof NetError)) throw error
    const details = error.details as { reason?: unknown; where?: unknown } | undefined
    return { code: error.code, reason: details?.reason, where: details?.where }
  }
  throw new Error('opened')
}

/** The `mousse.view` opens `on`'s app asked its fake helper for. */
const viewOpens = (on: Computer) =>
  (on.fake?.requests ?? []).filter((request) => request.op === 'stream.open' && request.label === 'mousse.view')

/** The viewer's directory, as the Bridge reads it: the route a later viewer takes to `openView`. */
const directoryOf = (viewer: Computer) =>
  new PeerDirectory({ net: {} as never, engine: () => viewer.mms.netEngine as unknown as EngineDirectoryPort })

describe('a shared view stream, opened only when both computers carry it', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...BASE, 'view-stream']
  afterAll(() => fabric.close(), 60_000)

  it('crosses as bulk between two computers that both say view-stream, served with the caller\'s id, beside calls', async () => {
    const owner = await computer(fabric, 'owner'),
      viewer = await computer(fabric, 'viewer')
    const { node, viewerOnOwner } = await paired(fabric, owner, viewer)
    const peers = directoryOf(viewer)

    if (REAL_HELPER && !viewer.engine.has('view-stream')) {
      // An older real helper: the view is refused here, before anything is opened, and calls go on.
      expect(refusal(() => peers.openView(node))).toEqual({ code: 'incompatible_peer', reason: 'needs_update', where: 'here' })
      await callAnswers(viewer, node)
      return
    }
    const answer = await firstAnswer(peers.openView(node), { t: 'look', n: 1 })
    expect(answer.header).toMatchObject({ t: 'echo', n: 1, caller: viewerOnOwner })
    expect(owner.served.map((view) => view.caller)).toEqual([viewerOnOwner])
    if (!REAL_HELPER) expect(viewOpens(viewer).map((request) => request.class)).toEqual(['bulk'])
    await callAnswers(viewer, node)
  })

  it.skipIf(REAL_HELPER).each([
    { row: "the owner's helper does not carry it", owner: { helper: 'old' }, viewer: {}, where: 'there' },
    { row: 'the owner serves no views (as an older app, which never says it)', owner: { serves: false }, viewer: {}, where: 'there' },
    { row: "the viewer's helper does not carry it", owner: {}, viewer: { helper: 'old' }, where: 'here' },
    { row: 'the viewer serves no views', owner: {}, viewer: { serves: false }, where: 'here' }
  ] as const)('is refused before anything is opened when $row, and calls go on', async ({ owner: ownerAs, viewer: viewerAs, where }) => {
    const owner = await computer(fabric, 'owner', ownerAs),
      viewer = await computer(fabric, 'viewer', viewerAs)
    const { node } = await paired(fabric, owner, viewer)
    const connection = viewer.mms.netEngine.client(node).connection

    expect(refusal(() => directoryOf(viewer).openView(node))).toEqual({ code: 'incompatible_peer', reason: 'needs_update', where })
    expect(viewOpens(viewer)).toEqual([])
    expect(owner.served).toEqual([])
    await callAnswers(viewer, node)
    // The same connection: a refused view never costs the pairing its connection.
    expect(viewer.mms.netEngine.client(node).connection).toBe(connection)
  })

  it('resets, unread, a view from a caller whose hello did not say it, or once the owner stops serving', async () => {
    const owner = await computer(fabric, 'owner')
    const quiet = await computer(fabric, 'quiet', { serves: false })
    const { node: toOwner } = await paired(fabric, owner, quiet)
    if (REAL_HELPER && !quiet.engine.has('view-stream')) return
    // Opened past the check, as an app that did not say `view-stream` could.
    const unsaid = await firstAnswer(quiet.mms.netEngine.client(toOwner).connection.open('mousse.view'), { t: 'look' })
    // Reset (the helpers carry only a fixed code for why), with nothing read or answered.
    expect(unsaid.header).toBeUndefined()
    expect(unsaid.end).toBeDefined()
    expect(owner.served).toEqual([])
    await callAnswers(quiet, toOwner)

    const viewer = await computer(fabric, 'viewer')
    const { node } = await paired(fabric, owner, viewer)
    owner.mms.netEngine.serveViews(() => {
      throw new Error('a replaced owner serves nothing')
    })()
    // The hello said it, so the view is opened; the owner, which serves views no more, resets it.
    const stopped = await firstAnswer(viewer.mms.netEngine.openView(node), { t: 'look' })
    expect(stopped.header).toBeUndefined()
    expect(stopped.end).toBeDefined()
    expect(owner.served).toEqual([])
    await callAnswers(viewer, node)
  })

  it.skipIf(REAL_HELPER)('learns again from each connection when the owner\'s helper changes, and calls go on', async () => {
    const owner = await computer(fabric, 'owner'),
      viewer = await computer(fabric, 'viewer')
    const { node } = await paired(fabric, owner, viewer)
    expect((await firstAnswer(viewer.mms.netEngine.openView(node), { t: 'look' })).header).toMatchObject({ t: 'echo' })

    // The owner's helper is replaced by one without `view-stream`: its new connection's hello no longer says it.
    fabric.network.featuresOf.set(owner.endpoint, [...BASE])
    const before = viewer.mms.netEngine.client(node).connection
    await fabric.restartHelper(owner)
    await eventually(() => {
      expect(viewer.mms.netEngine.online(node) && viewer.mms.netEngine.client(node).connection !== before).toBe(true)
    })
    expect(refusal(() => viewer.mms.netEngine.openView(node))).toMatchObject({ code: 'incompatible_peer', where: 'there' })
    await callAnswers(viewer, node)

    // And back: the next connection says it again.
    fabric.network.featuresOf.delete(owner.endpoint)
    const old = viewer.mms.netEngine.client(node).connection
    await fabric.restartHelper(owner)
    await eventually(() => {
      expect(viewer.mms.netEngine.online(node) && viewer.mms.netEngine.client(node).connection !== old).toBe(true)
    })
    expect((await firstAnswer(viewer.mms.netEngine.openView(node), { t: 'look' })).header).toMatchObject({ t: 'echo' })
  })

  it('counts only the hello of the connection in use: one said before a computer served views never stands in', async () => {
    // The viewer starts serving after its hello. Its pairing's last hello answered `view-stream` and it serves now, but
    // on this connection it never said so: refused before anything is opened, and the owner resets one opened anyway.
    const owner = await computer(fabric, 'owner'),
      viewer = await computer(fabric, 'viewer', { serves: false })
    const { node } = await paired(fabric, owner, viewer)
    if (REAL_HELPER && !viewer.engine.has('view-stream')) return
    viewer.serve()
    expect(refusal(() => viewer.mms.netEngine.openView(node))).toMatchObject({ code: 'incompatible_peer', where: 'here' })
    const unsaid = await firstAnswer(viewer.mms.netEngine.client(node).connection.open('mousse.view'), { t: 'look' })
    expect(unsaid.header).toBeUndefined()
    expect(owner.served).toEqual([])
    // Its next connection says it, and that one's hello is the one that counts.
    const before = viewer.mms.netEngine.client(node).connection
    await fabric.restartHelper(viewer)
    await eventually(() => {
      expect(viewer.mms.netEngine.online(node) && viewer.mms.netEngine.client(node).connection !== before).toBe(true)
    })
    expect((await firstAnswer(viewer.mms.netEngine.openView(node), { t: 'look' })).header).toMatchObject({ t: 'echo' })

    // The owner starts serving after it answered the hello: the caller said `view-stream` on this connection and the
    // owner serves now, but its answer here did not say so, so a view opened on it anyway is reset unread.
    const late = await computer(fabric, 'late', { serves: false })
    const other = await computer(fabric, 'viewer')
    const { node: toLate } = await paired(fabric, late, other)
    late.serve()
    expect(refusal(() => other.mms.netEngine.openView(toLate))).toMatchObject({ code: 'incompatible_peer', where: 'there' })
    const unanswered = await firstAnswer(other.mms.netEngine.client(toLate).connection.open('mousse.view'), { t: 'look' })
    expect(unanswered.header).toBeUndefined()
    expect(late.served).toEqual([])
    await callAnswers(other, toLate)
  })

  it('keeps calls answering with every view place of the connection taken', async () => {
    const owner = await computer(fabric, 'owner'),
      viewer = await computer(fabric, 'viewer')
    const { node } = await paired(fabric, owner, viewer)
    if (REAL_HELPER && !viewer.engine.has('view-stream')) return
    const places = engineLimits().viewStreamsPerConnection
    const views = Array.from({ length: places }, () => viewer.mms.netEngine.openView(node))
    for (const view of views) new Channel(view).send({ t: 'look' })
    await eventually(() => expect(owner.served).toHaveLength(places))
    await callAnswers(viewer, node)
    for (const view of views) view.end()
  })

  it('names a pairing of the older transport as such, and offline stays for no connection', () => {
    const legacy = new PeerDirectory({
      net: {} as never,
      engine: () => ({ isEngine: () => false, on: () => true }) as unknown as EngineDirectoryPort
    })
    expect(refusal(() => legacy.openView(newId('node') as NodeId))).toMatchObject({ code: 'incompatible_peer', reason: 'legacy_pairing' })
    const off = new PeerDirectory({
      net: {} as never,
      engine: () => ({ isEngine: () => true, on: () => false, openView: () => undefined }) as unknown as EngineDirectoryPort
    })
    expect(refusal(() => off.openView(newId('node') as NodeId))).toMatchObject({ code: 'peer_offline' })
  })
})
