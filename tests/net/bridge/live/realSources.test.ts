/**
 * The lists and a thread of a real computer, followed by two devices while anything happens there and to their
 * connections: each ends up with what a fresh read says, and is never sent a private thread or one of a bot's.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import { ListsSource, type ListsServices } from '../../../../src/mms/bridge/live/lists'
import { ThreadSource } from '../../../../src/mms/bridge/live/thread'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import type { PeerDirectory } from '../../../../src/mms/bridge/peers'
import type { MergedLists } from '../../../../src/mms/bridge/routed/mergedLists'
import type { OwnerRoutes } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import type { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import { RemoteThreadView } from '../../../../src/mms/bridge/routed/threadView'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import type { LiveBatch, LiveChange, LiveSubject } from '../../../../src/shared/bridge/live'
import { applyLists, type ListsState } from '../../../../src/shared/bridge/liveLists'
import { LiveReader } from '../../../../src/shared/bridge/liveReader'
import { newId } from '../../../../src/shared/net'
import { PROJECT_SHELL_AGENT_ID } from '../../../../src/shared/types'
import { fakeLink, sayHello } from '../../../netEngine/fakeLink'
import { cleanupAll, cleanups, linked } from '../routed/routerFixture'
import { fakeShells } from '../routed/terminalFixture'
import { readSource } from './readSource'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

/** A device's connection to the owner, as its engine serves one; `client` opens a new one after a drop. */
function connection() {
  let current: EngineClient | undefined
  const connect = async () => {
    const link = fakeLink({ ownerOnCaller: t.node, callerOnOwner: t.callerNode, grant: 'grant', endpoint: 'e' })
    new EngineHost(link.inbound, {
      gate: () => undefined,
      check: () => undefined,
      caller: () => ({ node: t.callerNode, grant: 'grant' }) as never,
      revoked: () => new AbortController().signal,
      name: () => 'owner',
      view: (_caller: unknown, ...rest: unknown[]) =>
        (t.owner.bridge as unknown as { openView(...args: unknown[]): ReturnType<BridgeProfileService['openView']> }).openView(
          t.callerHere,
          ...rest
        )
    } as never)
    await sayHello(link.outbound)
    return link.outbound
  }
  return {
    client: async () => (current?.state() === 'open' ? current : (current = new EngineClient(await connect(), {} as never))),
    drop: () => current?.connection.close('link_lost'),
    move: async () => {
      if (current?.state() !== 'open') return
      const old = await current.switchTo(await connect(), 5_000).catch(() => undefined)
      old?.close('moved')
    }
  }
}

function follow(subject: LiveSubject, apply: (batch: LiveBatch) => void) {
  const link = connection()
  let received = ''
  let fulls = 0
  const reader = new LiveReader({
    online: () => true,
    open: async (handlers) => (await link.client()).view(subject, handlers),
    apply: (batch) => {
      received += JSON.stringify(batch)
      if ('full' in batch) fulls++
      apply(batch)
    },
    notice: (change: LiveChange) => void (received += JSON.stringify(change)),
    changed: () => undefined
  })
  reader.start()
  return { ...link, reader, received: () => received, fulls: () => fulls }
}

/** A small fixed generator, so a failing seed can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff
    return Math.floor((state / 0x80000000) * below)
  }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits until each reader shows what a fresh read says. */
async function agree(fresh: () => unknown, shown: Array<() => unknown>, readers: LiveReader[]): Promise<void> {
  const until = Date.now() + 15_000
  const same = () => {
    const now = JSON.stringify(fresh())
    return shown.every((read) => JSON.stringify(read()) === now)
  }
  while (!same() && Date.now() < until) {
    for (const reader of readers) reader.retry()
    await pause(25)
  }
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
  for (const read of shown) expect(plain(read())).toEqual(plain(fresh()))
}

it('gives a terminal back soon after a device stopped showing it, also when a size of that device arrives late', async () => {
  await t.policy({ terminal: true })
  const { ptyManager, threads } = t.owner
  const shells = fakeShells(ptyManager, cleanups)
  const thread = threads.createThread('A terminal', undefined, undefined, { started: true })
  const ptyId = ptyManager.create(`${PROJECT_SHELL_AGENT_ID}:tab-1`, process.cwd(), { threadId: thread.id })
  ptyManager.resize(ptyId, 120, 30)
  const device = follow({ kind: 'terminal', threadId: thread.id, ptyId }, () => undefined)
  await vi.waitFor(() => expect(device.fulls()).toBe(1))
  ptyManager.resize(ptyId, 55, 40, t.callerNode, true)
  device.reader.close()
  await pause(50)
  ptyManager.resize(ptyId, 55, 20, t.callerNode)
  await vi.waitFor(() => expect(shells[0]!.pty.resizes).toEqual([[55, 40], [55, 20], [120, 30]]), 3_000)
})

it('says its Devices page changed when a bot is made, renamed or given to a device there, not when a bot does something', async () => {
  const bots = t.owner.personalBots!
  vi.spyOn(bots, 'enqueueChat').mockResolvedValue(undefined as never)
  let state: ListsState | undefined
  const said: Array<string | undefined> = []
  const device = follow({ kind: 'lists' }, (batch) => {
    state = 'full' in batch ? (batch.full as ListsState) : applyLists(state!, batch.changes)
    if (state.devices !== said.at(-1)) said.push(state.devices)
  })
  /** Waits until the revision is still, after it moved past `count`. */
  const moved = async (count: number) => {
    await vi.waitFor(() => expect(said.length).toBeGreaterThan(count), 5_000)
    await pause(150)
    return said.length
  }
  let at = await moved(0)
  const { id } = (await bots.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Ada', description: 'Ada', clientRequestId: 'devices-ada', access: { mode: 'this_computer' } })).bot
  at = await moved(at)
  await bots.service.update(id, { name: 'Eve' })
  at = await moved(at)
  t.owner.botDeviceAccess.set(id, { mode: 'chosen', nodes: [t.callerNode] })
  at = await moved(at)
  for (let i = 0; i < 5; i++) bots.events.emit('changed', { botId: id })
  await pause(300)
  expect(said.length).toBe(at)
  device.reader.close()
})

describe.each([1, 2, 3])('anything happening there (seed %i)', (seed) => {
  it('leaves the lists as a fresh read says, without a private thread or one of a bot', async () => {
    const { threads, orchestrator } = t.owner
    const next = random(seed)
    const shown: Array<ListsState | undefined> = [undefined, undefined]
    const devices = shown.map((_, at) =>
      follow({ kind: 'lists' }, (batch) => {
        shown[at] = 'full' in batch ? (batch.full as ListsState) : applyLists(shown[at]!, batch.changes)
      })
    )
    const ids: string[] = []
    const pick = () => ids[next(ids.length)]!
    for (let step = 0; step < 150; step++) {
      const what = next(12)
      if (what < 2 || !ids.length) ids.push(threads.createThread(`Thread ${seed}.${step}`, undefined, undefined, { started: true }).id)
      else if (what === 2) threads.createThread(`Kept here ${step}`, undefined, undefined, { started: true, localOnly: true })
      else if (what === 3) threads.ensureExecutionThread(`bot:${seed}.${step}`, `Of a bot ${step}`, undefined, undefined, { botOwned: true })
      else if (what === 4) threads.setThreadArchived(pick(), next(2) === 0)
      else if (what === 5) threads.setThreadPinned(pick(), next(2) === 0)
      else if (what === 6) {
        const at = next(ids.length)
        const id = ids.splice(at, 1)[0]!
        // Below a private thread from now on: it leaves the other devices.
        const top = threads.createThread(`Kept here top ${step}`, undefined, undefined, { started: true, localOnly: true })
        threads.updateThreadMeta(id, {
          name: `Kept here now ${step}`,
          lineage: { parentThreadId: top.id, rootThreadId: top.id, relationship: 'subagent' } as never
        })
      } else if (what === 7) orchestrator.emit(next(2) ? 'turn-started' : 'turn-completed', { threadId: pick() })
      else if (what === 8) devices[next(2)]!.drop()
      else if (what === 9) await devices[next(2)]!.move()
      else threads.updateThreadMeta(pick(), { name: `Renamed ${seed}.${step}` })
      if (next(3) === 0) await pause(next(30))
    }
    const sorted = (state: ListsState | undefined) =>
      state && { ...state, threads: [...state.threads].sort((a, b) => (a.id < b.id ? -1 : 1)) }
    // The two revisions come from the daemon's own watchers, so one device's are held against the other's; everything
    // else is read again here.
    const fresh = () =>
      sorted({
        ...(readSource(new ListsSource(t.owner as unknown as ListsServices), t.callerNode) as ListsState),
        ...(shown[0]!.models ? { models: shown[0]!.models } : {}),
        ...(shown[0]!.devices ? { devices: shown[0]!.devices } : {})
      })
    await agree(fresh, shown.map((_, at) => () => sorted(shown[at])), devices.map((device) => device.reader))
    expect(fresh()!.threads.length).toBeGreaterThan(5)
    for (const device of devices) {
      expect(device.received()).not.toContain('Kept here')
      expect(device.received()).not.toContain('Of a bot')
      device.reader.close()
    }
  }, 60_000)

  it('leaves a thread as a fresh read says', async () => {
    const { threads, orchestrator } = t.owner
    const next = random(seed)
    const thread = threads.createThread(`Followed ${seed}`, undefined, undefined, { started: true })
    const views = [new RemoteThreadView(), new RemoteThreadView()]
    const devices = views.map((view) =>
      follow({ kind: 'thread', threadId: thread.id }, (batch) => {
        if ('full' in batch) view.install(batch.full)
        else for (const { type, data } of batch.changes) view.apply(type, data)
      })
    )
    const session = orchestrator.getOrCreateSession(thread.id)
    const messages = session.messages as unknown as Array<{ id: string; role: string; content: string; timestamp: string; streaming?: boolean }>
    const say = (event: string, message: object) => orchestrator.emit(event, { threadId: thread.id, message: { ...message } })
    for (let step = 0; step < 200; step++) {
      const what = next(12)
      const last = messages.at(-1)
      if (what < 3 || !last) {
        const message = {
          id: `m${step}`,
          role: next(2) ? 'user' : 'assistant',
          content: 'x'.repeat(next(3) ? 20 : 60_000),
          timestamp: new Date(1_790_000_000_000 + step * 1000).toISOString(),
          streaming: true
        }
        messages.push(message)
        say('thread-message', message)
      } else if (what < 8) {
        last.content += ` more ${step}`
        last.streaming = next(4) > 0
        say('thread-message-updated', last)
      } else if (what === 8) {
        // An undo: the newest messages go.
        messages.splice(-1 - next(2))
        orchestrator.emit('thread-messages', { threadId: thread.id, messages: messages.map((message) => ({ ...message })) })
      } else if (what === 9) threads.updateThreadMeta(thread.id, { name: `Renamed ${step}` })
      else if (what === 10) devices[next(2)]!.drop()
      else await devices[next(2)]!.move()
      if (next(3) === 0) await pause(next(20))
    }
    const shownOf = (state: { thread: unknown; messages: unknown; queue: unknown; pendingQuestions: unknown } | undefined) =>
      state && { thread: state.thread, messages: state.messages, queue: state.queue, pendingQuestions: state.pendingQuestions }
    const fresh = () =>
      shownOf(readSource(new ThreadSource(t.owner, new MmsRemoteBackend(t.owner), thread.id, { of: () => 'full', onChange: () => () => undefined }), t.callerNode) as never)
    await agree(fresh, views.map((view) => () => shownOf(view.read())), devices.map((device) => device.reader))
    for (const device of devices) device.reader.close()
  }, 60_000)
})

it('a page of a reply held for a device goes when the bots devices reach change, so it is read again with what they reach now', () => {
  const { pages } = (t.owner.bridge as unknown as { routes: OwnerRoutes }).routes
  const { id } = pages.hold(t.callerNode, { ok: true, result: 'names a bot'.repeat(10_000) })
  expect(pages.page(t.callerNode, id, 0)).toBeDefined()
  t.owner.botDeviceAccess.set('b1', { mode: 'chosen', nodes: [t.callerNode] })
  expect(pages.page(t.callerNode, id, 0)).toBeUndefined()
})

it('a computer that is added is listed as soon as it connects, not at the next look around', () => {
  const { bridge } = t.caller
  const { router, lists, peers } = bridge as unknown as { router: ThreadRouter; lists: MergedLists; peers: PeerDirectory }
  const listed = router.pairedComputers()!
  const added = { ...listed[0]!, node: newId('node'), name: 'The new one' }
  const paired = vi.spyOn(router, 'pairedComputers').mockReturnValue([...listed, added])
  const followed = vi.spyOn(router.client, 'follow')
  peers.changed()
  expect(followed).toHaveBeenCalledWith(added.node, { kind: 'lists' }, expect.anything())
  paired.mockRestore()
  followed.mockRestore()
  lists.reconcile()
})
