/**
 * The lists and a thread of a real computer, followed by two devices while anything happens there and to their
 * connections: each ends up with what a fresh read says, and is never sent a private thread or one of a bot's.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReaderView } from '../../../../src/mms/access/readerView'
import type { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import { ListsSource, type ListsServices } from '../../../../src/mms/bridge/live/lists'
import { LiveViews } from '../../../../src/mms/bridge/live/LiveViews'
import { readerSources } from '../../../../src/mms/bridge/live/reader'
import { ThreadSource } from '../../../../src/mms/bridge/live/thread'
import { MmsRemoteBackend } from '../../../../src/mms/bridge/remote/MmsBackend'
import type { PeerDirectory } from '../../../../src/mms/bridge/peers'
import type { MergedLists } from '../../../../src/mms/bridge/routed/mergedLists'
import type { OwnerRoutes } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import type { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import { RemoteThreadView } from '../../../../src/mms/bridge/routed/threadView'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import type { Person, ReaderLists, ReaderThreadState } from '../../../../src/shared/accessByPerson'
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

type OpenView = (caller: unknown, ...rest: any[]) => Promise<void>
/** As the owner's bridge opens a view for a device now: every device is Full. */
const asToday: OpenView = (caller, ...rest) =>
  (t.owner.bridge as unknown as { openView(...args: unknown[]): ReturnType<BridgeProfileService['openView']> }).openView(caller, ...rest)

/** A device's connection to the owner, as its engine serves one; `client` opens a new one after a drop. */
function connection(openView: OpenView) {
  let current: EngineClient | undefined
  const connect = async () => {
    const link = fakeLink({ ownerOnCaller: t.node, callerOnOwner: t.callerNode, grant: 'grant', endpoint: 'e' })
    new EngineHost(link.inbound, {
      gate: () => undefined,
      allowed: () => ({ level: 'full', isMe: true }),
      check: () => undefined,
      caller: () => ({ node: t.callerNode, grant: 'grant' }) as never,
      revoked: () => new AbortController().signal,
      name: () => 'owner',
      view: (_caller: unknown, ...rest: unknown[]) => openView(t.callerHere, ...rest)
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

function follow(subject: LiveSubject, apply: (batch: LiveBatch) => void, openView = asToday) {
  const link = connection(openView)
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
    // These revisions come from the daemon's own watchers, so one device's are held against the other's; everything
    // else is read again here.
    const fresh = () =>
      sorted({
        ...(readSource(new ListsSource(t.owner as unknown as ListsServices), t.callerNode) as ListsState),
        ...(shown[0]!.models ? { models: shown[0]!.models } : {}),
        ...(shown[0]!.devices ? { devices: shown[0]!.devices } : {}),
        ...(shown[0]!.voiceLearning ? { voiceLearning: shown[0]!.voiceLearning } : {})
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
      shownOf(readSource(new ThreadSource(t.owner, new MmsRemoteBackend(t.owner), thread.id), t.callerNode) as never)
    await agree(fresh, views.map((view) => () => shownOf(view.read())), devices.map((device) => device.reader))
    for (const device of devices) device.reader.close()
  }, 60_000)
})

describe.each([1, 2])('somebody who may read one of two projects (seed %i)', (seed) => {
  it('ends up with what a fresh read says, and is never sent anything of the other', async () => {
    const { threads, orchestrator, projects } = t.owner
    const next = random(seed)
    const folder = (name: string) => {
      const path = join(t.owner.getProfileHomeDir(), `${name}-${seed}`)
      mkdirSync(path)
      return projects.openProject(path)
    }
    const [mine, others] = [folder('ticked'), folder('Hidden project')]
    let person: Person = { id: 'sam', name: 'Sam', level: 'read', projects: [mine.id] }
    const views = new LiveViews({
      source: () => {
        throw new Error('A reader was given the owner’s view.')
      },
      readers: readerSources(t.owner, () => person)
    })
    const open: OpenView = (caller, channel, subject, after, current) => views.open(subject, (caller as { node: never }).node, channel, after, current)
    const view = new ReaderView(t.owner, () => person)
    const make = (name: string, project: typeof mine, below?: string) => {
      const { id } = threads.createThread(name, project.id, project.path, { started: true, worktreeEnabled: false })
      if (below) threads.updateThreadMeta(id, { lineage: { parentThreadId: below, rootThreadId: below, relationship: 'subagent' } })
      return id
    }
    const says = (id: string, content: string) =>
      threads.mutateThreadData(id, () => ({ messages: [{ id: `m-${id}`, role: 'user', content, timestamp: new Date().toISOString() }] as never }))
    const [followed, hidden] = [make('Followed', mine), make('Hidden thread', others)]
    says(followed, 'A pelican was seen')
    says(hidden, 'Hidden pelican')
    const helper = make('Helper', others, followed)
    make('Hidden helper', mine, hidden)

    let shown: ReaderLists | undefined
    let thread: ReaderThreadState | undefined
    const lists = follow({ kind: 'lists' }, (batch) => {
      shown = 'full' in batch ? (batch.full as ReaderLists) : (applyLists(shown as never, batch.changes) as never)
    }, open)
    const one = follow({ kind: 'thread', threadId: followed }, (batch) => {
      if ('full' in batch) thread = batch.full as ReaderThreadState
      else
        for (const { type, data } of batch.changes as Array<{ type: string; data: any }>) {
          if (type === 'thread.metadata') thread = { ...thread!, thread: data.thread }
          else thread = { ...thread!, messages: [...thread!.messages.filter((row) => row.id !== data.message.id), data.message] }
        }
    }, open)
    const ids = { mine: [followed], others: [hidden] }
    for (let step = 0; step < 100; step++) {
      const what = next(9)
      const own = next(2) === 0
      const list = own ? ids.mine : ids.others
      const id = list[next(list.length)]!
      const name = `${own ? 'Open' : 'Hidden'} ${seed}.${step}`
      if (what < 2) list.push(make(name, own ? mine : others))
      else if (what === 2) make(`${name} helper`, own ? others : mine, id)
      else if (what === 3) threads.setThreadArchived(id, next(2) === 0)
      else if (what === 4 && id !== followed && id !== hidden) says(id, `${name} pelican`)
      else if (what === 5) lists.drop()
      else if (what === 6) await one.move()
      else if (what === 7)
        orchestrator.emit('thread-message', {
          threadId: own ? followed : hidden,
          message: { id: `said-${step}`, role: 'assistant', content: name, timestamp: new Date().toISOString() }
        })
      else threads.updateThreadMeta(id, { name })
      if (next(3) === 0) await pause(next(30))
    }
    threads.setThreadArchived(followed, false)
    const sorted = (state: ReaderLists | undefined) => state && { ...state, threads: [...state.threads].sort((a, b) => (a.id < b.id ? -1 : 1)) }
    const fresh = () => sorted({ kind: 'reader', projects: view.projects(), threads: view.threads() })
    // The times that moved alone go with the next look around, so they are left out here.
    const untimed = (state: ReaderLists | undefined) => state && { ...state, threads: state.threads.map((row) => ({ ...row, updatedAt: '' })) }
    await agree(() => untimed(fresh()), [() => untimed(sorted(shown))], [lists.reader])
    await agree(() => view.thread(followed), [() => thread?.thread], [one.reader])
    expect(shown!.threads.length).toBeGreaterThan(3)
    expect(shown!.projects).toEqual([{ id: mine.id, name: mine.name, order: 0 }])
    expect(view.subagents(followed).map((row) => [row.id, row.projectId])).toContainEqual([helper, mine.id])

    const found = await view.search('pelican', 200)
    expect(found.map((hit) => hit.threadId)).toContain(followed)
    expect(await view.messages(followed, `m-${followed}`)).toEqual({ messages: [] })
    const received = lists.received() + one.received() + JSON.stringify(found)
    for (const secret of ['Hidden', others.id, ...ids.others]) expect(received).not.toContain(secret)

    // The project is unticked: both views end, and only the list is there again.
    person = { ...person, projects: [others.id] }
    views.recheck(true)
    await agree(() => untimed(fresh()), [() => untimed(sorted(shown))], [lists.reader])
    await vi.waitFor(() => {
      if (one.reader.state !== 'refused') one.reader.retry()
      expect(one.reader.state).toBe('refused')
    }, 5_000)
    for (const each of [lists, one]) each.reader.close()
    views.close()
  }, 60_000)
})

it('a page of a reply held for a device goes when a bot is made private, so it is read again with what they reach now', () => {
  const { pages } = (t.owner.bridge as unknown as { routes: OwnerRoutes }).routes
  const { id } = pages.hold(t.callerNode, { ok: true, result: 'names a bot'.repeat(10_000) })
  expect(pages.page(t.callerNode, id, 0)).toBeDefined()
  t.owner.botPrivacy.set('b1', true)
  expect(pages.page(t.callerNode, id, 0)).toBeUndefined()
  t.owner.botPrivacy.set('b1', false)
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
