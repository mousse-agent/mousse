/**
 * The merged lists of the user's other computers, with views the test answers by hand: where rows sit, which changes
 * notify, what is kept while a computer is offline, how a search names a computer it could not ask.
 */
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MergedLists, type MergedListsOptions } from '../../../../src/mms/bridge/routed/mergedLists'
import { ProfileDatabase } from '../../../../src/mms/run/db/ProfileDatabase'
import { RunStore } from '../../../../src/mms/run/RunStore'
import { launchRecordBot, RemoteLaunchRecords } from '../../../../src/mms/run/delegation/remoteLaunches'
import { MmsEventBus } from '../../../../src/mms/events'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteRemoteLists } from '../../../../src/mms/net/store/remoteLists'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { listedThreadsFor, projectEventFor } from '../../../../src/mms/protocol/threadVisibility'
import { newId, type NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import { threadRowAction, type Project, type Thread } from '../../../../src/shared/types'
import { newGoal } from '../../../../src/shared/threadGoal'
import { ListsSource } from '../../../../src/mms/bridge/live/lists'
import { HIDDEN_BOT_NAME } from '../../../../src/shared/bots/personal/hiddenBot'
import { threadInFilter } from '../../../../src/renderer/lib/threadFilter'
import { scriptedViews } from '../live/scriptedViews'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

const T0 = 1_700_000_000_000
const iso = (n: number): string => new Date(T0 + n * 1000).toISOString()

interface Event {
  type: string
  data: any
  threadId?: string
}

/** The lists of a computer as it sends them whole, in its own ids. */
function snapshot(
  threads: Array<Record<string, unknown>>,
  extra: { projects?: Array<Record<string, unknown>>; status?: Record<string, unknown> } = {}
) {
  return {
    projects: extra.projects ?? [],
    threads: threads.map((thread) => ({
      name: String(thread.id),
      createdAt: iso(0),
      startedAt: iso(0),
      order: 0,
      ...thread,
      ...(extra.status?.[String(thread.id)] ? { status: extra.status[String(thread.id)] } : {})
    })),
  }
}

function harness(
  options: {
    computers?: Array<{ node: NodeId; name: string }>
    self?: NodeId
    enabled?: boolean
    deadline?: number
    saveMs?: number
    botOf?: MergedListsOptions['botOf']
    launchedBotOf?: MergedListsOptions['launchedBotOf']
    botRowsChanged?: MergedListsOptions['botRowsChanged']
    groupsMoved?: MergedListsOptions['groupsMoved']
    waiting?: MergedListsOptions['waiting']
  } = {}
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'merged-lists-')))
  let db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  cleanups.push(() => db.close())
  const now = { at: T0 + 10_000_000 }
  const clock = { now: () => now.at }
  const self = options.self ?? newId('node')
  const computers = options.computers ?? [{ node: newId('node'), name: 'Laptop' }]
  /** What the roster says now: a test changes it, or makes it unreadable (undefined). */
  const roster: { list: Array<{ node: NodeId; name: string }> | undefined } = { list: computers }
  const online = new Set<NodeId>(computers.map((computer) => computer.node))
  /** The computers cut off for their version now. */
  const cut = new Set<NodeId>()
  const alternate = new Set<NodeId>()
  /** This computer's own name for each computer it is paired with, by that computer's public id. */
  const pairings = new Map<string, NodeId>()
  const state = {
    threads: [] as Thread[],
    projects: [] as Project[],
    activity: {} as Record<string, string>,
    all: false,
    reads: 0,
    enabled: options.enabled ?? true
  }
  const events: Event[] = []
  const bus = new MmsEventBus()
  bus.on('protocol:event', ((event: Event) => events.push(event)) as (data: unknown) => void)
  const services = {
    events: bus,
    // Every read is a version of its own, as the store's is.
    threads: { listAllThreads: () => state.threads, listAllThreadsVersioned: () => ({ threads: state.threads, version: { epoch: 'e', seq: ++state.reads } }) },
    projects: { listProjects: () => state.projects },
    settings: { get: () => ({ notifications: { allRemoteThreads: state.all } }) },
    threadRuntimes: { getActivitySnapshot: () => state.activity },
    netEngine: { computers: () => ({ pairingOf: (computer: string) => pairings.get(computer) }) }
  }
  const views = scriptedViews((node) => online.has(node))
  const client = {
    follow: views.follow,
    call: vi.fn(
      async (
        _node: NodeId,
        _method: string,
        _params: unknown,
        _options?: { signal?: AbortSignal }
      ): Promise<unknown> => ({})
    )
  }
  let store = new SqliteRemoteLists(db, clock)
  const make = (): MergedLists =>
    new MergedLists({
      services: services as never,
      client: client as never,
      store,
      self: () => self,
      computers: () => roster.list,
      online: (node) => online.has(node),
      cutOff: (node) => cut.has(node),
      alternateRoutes: () => alternate,
      enabled: () => state.enabled,
      clock,
      fanOutDeadlineMs: options.deadline ?? 2_000,
      ...(options.saveMs ? { saveMs: options.saveMs } : {}),
      ...(options.botOf ? { botOf: options.botOf } : {}),
      ...(options.launchedBotOf ? { launchedBotOf: options.launchedBotOf } : {}),
      ...(options.botRowsChanged ? { botRowsChanged: options.botRowsChanged } : {}),
      ...(options.groupsMoved ? { groupsMoved: options.groupsMoved } : {}),
      ...(options.waiting ? { waiting: options.waiting } : {})
    } satisfies MergedListsOptions)
  let lists = make()
  cleanups.push(() => lists.close())
  const node = computers[0]!.node
  const turn = () => new Promise((resolve) => setImmediate(resolve))
  /** The view of the lists of a computer that is open now. */
  const view = (which: NodeId = node) => views.opened.findLast((each) => each.node === which && !each.closed)
  /** The lists of a computer are followed, and it sends them whole. */
  const feed = async (value: unknown, which: NodeId = node): Promise<void> => {
    lists.reconcile()
    await turn()
    view(which)!.full(value)
  }
  return {
    state,
    events,
    client,
    views,
    view,
    turn,
    online,
    cut,
    alternate,
    pairings,
    now,
    node,
    self,
    computers,
    roster,
    get store() {
      return store
    },
    get lists() {
      return lists
    },
    feed,
    /** The computers whose lists are on disk. */
    copies: () => computers.filter((computer) => store.copy(computer.node, 'lists')).map((computer) => computer.node),
    async offline(which: NodeId = node): Promise<void> {
      online.delete(which)
      views.statusChanged(which)
      await turn()
    },
    async back(which: NodeId = node): Promise<void> {
      online.add(which)
      views.statusChanged(which)
      await turn()
    },
    q: (id: string, of: NodeId = node) => qualifyId(of, id),
    /** This computer is restarted: a new object reads what the database kept. */
    restart() {
      lists.close()
      db.close()
      db = new NetDatabase({ profileDir: dir })
      store = new SqliteRemoteLists(db, clock)
      lists = make()
      cleanups.push(() => lists.close())
      return lists
    },
    ofType: (type: string, from = 0) => events.slice(from).filter((event) => event.type === type)
  }
}

describe('rows of another computer', () => {
  it('reads the archive time from another computer', async () => {
    const h = harness()
    await h.feed(
      snapshot([
        { id: 'old', updatedAt: iso(20), archivedAt: iso(5) },
        { id: 'open', updatedAt: iso(10) }
      ])
    )
    const rows = h.lists.threads()
    const old = rows.find((row) => row.id === h.q('old'))!
    expect(old.archivedAt).toBe(iso(5))
    expect(old).not.toHaveProperty('settledAt')
    expect(rows.find((row) => row.id === h.q('open'))).not.toHaveProperty('archivedAt')
  })
})

describe('rows that change together', () => {
  const rows = (count: number, name: string) => Array.from({ length: count }, (_, n) => ({ id: `t${n}`, name: `${name} ${n}`, updatedAt: iso(n) }))
  const changed = (h: ReturnType<typeof harness>, count: number) =>
    h.view()!.changes(...rows(count, 'Renamed').map((row): [string, unknown] => ['lists.thread', { id: row.id, thread: row }]))

  it('each reach a window that leaves out a row no newer than the last it took', async () => {
    const h = harness()
    await h.feed(snapshot(rows(3, 'Thread')))
    const from = h.events.length
    changed(h, 3)
    const told = h.ofType('threads.row', from).map((event) => event.data as { thread: Thread; version: { epoch: string; seq: number } })
    expect(told.map(({ thread }) => thread.name).sort()).toEqual(['Renamed 0', 'Renamed 1', 'Renamed 2'])
    let held = { epoch: 'e', seq: 0 }
    for (const { version } of told) {
      expect(threadRowAction(version, held)).toBe('apply')
      held = version
    }
  })

  it('go as the whole list when there are many', async () => {
    const h = harness()
    await h.feed(snapshot(rows(200, 'Thread')))
    const from = h.events.length
    changed(h, 200)
    expect(h.ofType('threads.row', from)).toEqual([])
    expect(h.ofType('threads.updated', from)).toHaveLength(1)
  })

  it('take the saved copy of a thread along when it is archived or set to expire, open here or not', async () => {
    const h = harness()
    await h.feed(snapshot(rows(3, 'Thread')))
    for (const id of ['t0', 't1', 't2']) h.store.saveCopy(h.node, { thread: id }, '{}')
    const row = (n: number) => rows(3, 'Thread')[n]!
    h.view()!.changes(
      ['lists.thread', { id: 't0', thread: { ...row(0), archivedAt: iso(9) } }],
      ['lists.thread', { id: 't1', thread: { ...row(1), name: 'Renamed' } }],
      ['lists.thread', { id: 't2', thread: { ...row(2), expiresAt: iso(99) } }]
    )
    expect(h.store.copiedThreads(h.node)).toEqual(['t1'])
  })
})

describe('a subagent there that runs on a further computer', () => {
  it('is named by this computer\'s own pairing with that computer, also when they are paired later or no more', async () => {
    const h = harness()
    const [theirs, ours, far] = [newId('node'), newId('node'), `cmp_${newId('node').slice(4)}`]
    const standIn = {
      id: 'standin', updatedAt: iso(1), lineage: { parentThreadId: 'parent', relationship: 'subagent' },
      runsOn: { node: theirs, computerName: 'Studio', computer: far, ref: qualifyId(theirs, 'far-1') }
    }
    await h.feed(snapshot([{ id: 'parent', updatedAt: iso(1) }, standIn]))
    const shown = () => h.lists.threads().find((row) => row.id === h.q('standin'))!.runsOn
    expect(shown()).toEqual({ node: theirs, computerName: 'Studio', unpaired: true })
    // Nothing comes from the computer that lists it: only the pairings here changed.
    const from = h.events.length
    h.pairings.set(far, ours)
    h.lists.reconcile()
    expect(shown()).toEqual({ node: ours, computerName: 'Studio', ref: qualifyId(ours, 'far-1') })
    expect(h.ofType('threads.row', from)).toHaveLength(1)
    h.lists.reconcile()
    expect(h.ofType('threads.row', from)).toHaveLength(1)
    h.pairings.delete(far)
    h.lists.reconcile()
    expect(shown()).toEqual({ node: theirs, computerName: 'Studio', unpaired: true })
  })
})

describe('rows a bot here started there', () => {
  it("keep naming the bot once their launcher is no longer the bot's, from this computer's launch record, and their changes reach that bot", async () => {
    let launcherIsBot = true
    const changed = vi.fn()
    const h = harness({
      botOf: (threadId) => (launcherIsBot && threadId === 'chat' ? { botId: 'b1', name: 'Alpha' } : undefined),
      // This computer's record of launching r1 there (`RemoteLaunchRecord.senderBot`).
      launchedBotOf: (node, threadId) => (threadId === 'r1' ? { botId: 'b1', name: 'Alpha' } : undefined),
      botRowsChanged: changed
    })
    const row = (name: string) => ({ id: 'r1', name, updatedAt: iso(1), startedFrom: { node: h.self, agent: { thread: 'chat', title: 'Alpha', mode: 'ask' } } })
    const bot = () => h.lists.threads().find((thread) => thread.id === h.q('r1'))?.startedByBot
    await h.feed(snapshot([row('Started')], { status: { r1: { state: 'processing' } } }))
    expect(bot()).toEqual({ botId: 'b1', name: 'Alpha', node: h.self })
    expect(changed).toHaveBeenLastCalledWith([{ launcherThreadId: 'chat', botId: 'b1' }])
    // The bot's chat is reset: its old chat thread is no longer the bot's. The row is rebuilt and its status changes.
    launcherIsBot = false
    changed.mockClear()
    await h.feed(snapshot([row('Renamed')], { status: { r1: { state: 'completed' } } }))
    expect(bot()).toEqual({ botId: 'b1', name: 'Alpha', node: h.self })
    expect(changed).toHaveBeenCalled()
    expect(changed.mock.calls.flat(2)).toEqual(expect.arrayContaining([{ launcherThreadId: 'chat', botId: 'b1' }]))
  })
})

describe('rows a bot here started there, from a launch with no bot in its record', () => {
  // A computer whose `orchestrator.send` is older than a bot sender (version 8) takes the launch, so its record keeps no
  // `senderBot`: the bot is the one whose turn ran the launch (`launchRecordBot`).
  it("keep naming the bot once their launcher is no longer the bot's", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'merged-lists-launch-')))
    const profile = new ProfileDatabase({ profileHome: home })
    cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    cleanups.push(() => profile.close())
    const records = new RemoteLaunchRecords(new RunStore(profile))
    let launcherIsBot = true
    const changed = vi.fn()
    const h = harness({
      botOf: (threadId) => (launcherIsBot && threadId === 'chat' ? { botId: 'b1', name: 'Alpha' } : undefined),
      launchedBotOf: (node, threadId) => launchRecordBot(records.getByRemoteThread(node, threadId), (runId) => (runId === 'run:launch' ? { botId: 'b1', name: 'Alpha' } : undefined)),
      botRowsChanged: changed
    })
    records.create({
      creationKey: 'thread_create:chat:c1', launcherThreadId: 'chat', launcherRunId: 'run:launch', node: h.node, computerName: 'Laptop', title: 'Started',
      remoteProjectId: null, worktree: false, hidden: true, instanceId: null, model: null, permissionMode: 'full', firstMessage: { content: 'Go.' },
      mark: { thread: 'chat', run: 'run:launch', title: 'Alpha', hops: 1, mode: 'full', webhookRooted: false }
    })
    records.update('thread_create:chat:c1', { remoteThreadId: 'r1', state: 'launched' })
    expect(records.getByRemoteThread(h.node, 'r1')?.senderBot).toBeUndefined()
    const row = (name: string) => ({ id: 'r1', name, updatedAt: iso(1), startedFrom: { node: h.self, agent: { thread: 'chat', title: 'Alpha', mode: 'full' } } })
    const bot = () => h.lists.threads().find((thread) => thread.id === h.q('r1'))?.startedByBot
    await h.feed(snapshot([row('Started')], { status: { r1: { state: 'processing' } } }))
    expect(bot()).toEqual({ botId: 'b1', name: 'Alpha', node: h.self })
    launcherIsBot = false
    changed.mockClear()
    await h.feed(snapshot([row('Renamed')], { status: { r1: { state: 'completed' } } }))
    expect(bot()).toEqual({ botId: 'b1', name: 'Alpha', node: h.self })
    expect(changed.mock.calls.flat(2)).toEqual(expect.arrayContaining([{ launcherThreadId: 'chat', botId: 'b1' }]))
  })
})

describe('a computer that is out of reach', () => {
  it('keeps alternate route copies across reconciliation while hiding duplicate threads and projects', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(20) }], { projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }] }))
    h.restart()
    h.alternate.add(h.node)
    h.lists.reconcile()
    expect(h.lists.threads()).toEqual([])
    expect(h.lists.projects()).toEqual([])
    expect(h.copies()).toEqual([h.node])
    h.alternate.clear()
    expect(h.lists.threads().map(row => row.id)).toEqual([h.q('a')])
    expect(h.lists.projects()).toHaveLength(1)
  })

  it('hides its rows while it is cut off for its version, keeping its copy, and lists them again once it is not', async () => {
    const h = harness()
    await h.feed(
      snapshot([{ id: 'a', updatedAt: iso(20) }], { projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }] })
    )
    expect(h.lists.row(h.q('a'))).toBeTruthy()
    // Cut off: it is offline, and nothing of it is listed, even its copy.
    const before = h.events.length
    h.cut.add(h.node)
    await h.offline()
    expect(h.lists.threads()).toEqual([])
    expect(h.lists.projects()).toEqual([])
    expect(h.lists.row(h.q('a'))).toBeUndefined()
    expect(h.ofType('threads.updated', before).length).toBeGreaterThan(0)
    h.lists.reconcile()
    expect(h.lists.threads()).toEqual([])
    // Its copy stays for when it is back.
    expect(h.copies()).toEqual([h.node])
    // Updated: a connection agreed a version, and its rows come back from the copy at once.
    h.cut.delete(h.node)
    h.lists.reconcile()
    expect(h.lists.threads().map((row) => row.id)).toEqual([h.q('a')])
  })

  it('is forgotten with its rows when it is removed from the user’s computers', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(20) }]))
    const view = h.view()!
    h.roster.list = []
    h.lists.reconcile()
    expect(h.lists.threads()).toEqual([])
    expect(view.closed).toBe(true)
  })

  it('asks for an update when a computer cannot send its lists, and reads them once it was updated', async () => {
    const h = harness()
    h.views.refusals.push(new DomainRpcError('computer_outdated', 'Update Mousse'))
    h.lists.reconcile()
    await h.turn()
    expect(h.lists.projectLists()).toMatchObject([{ kind: 'failed', failure: 'update' }])
    expect(h.lists.threads()).toEqual([])
    await h.offline()
    await h.back()
    h.view()!.full(snapshot([{ id: 'restored', updatedAt: iso(20) }]))
    expect(h.lists.threads().map((row) => row.id)).toEqual([h.q('restored')])
    expect(h.lists.state()[0]).toMatchObject({ live: true })
  })
})

describe('Groups changed on another computer', () => {
  it('is told once, also when that happened while it was away, and never from the copy on disk', async () => {
    let known = true
    const groupsMoved = vi.fn(() => known)
    const h = harness({ groupsMoved })
    await h.feed({ ...snapshot([]), groups: 'm1' })
    expect(groupsMoved.mock.calls).toEqual([[h.node]])
    await h.offline()
    await h.back()
    h.view()!.full({ ...snapshot([]), groups: 'm1' })
    expect(groupsMoved).toHaveBeenCalledTimes(1)
    await h.offline()
    await h.back()
    h.view()!.full({ ...snapshot([]), groups: 'm2' })
    expect(groupsMoved).toHaveBeenCalledTimes(2)
    // Said before this computer knew that the other is on its Mousse ID: heard once it does, without a new change.
    known = false
    h.view()!.full({ ...snapshot([]), groups: 'm3' })
    known = true
    groupsMoved.mockClear()
    h.lists.reconcile()
    h.lists.reconcile()
    expect(groupsMoved).toHaveBeenCalledTimes(1)
    groupsMoved.mockClear()
    await h.offline()
    h.restart()
    h.lists.reconcile()
    await h.turn()
    expect(groupsMoved).not.toHaveBeenCalled()
  })
})

describe('messages that wait on another computer', () => {
  it('are heard for a thread past the rows it lists, again whole after it was away, and no more once it is forgotten', async () => {
    const waiting = vi.fn()
    const h = harness({ waiting })
    const lists = { ...snapshot(Array.from({ length: 5_001 }, (_, n) => ({ id: `t${n}`, updatedAt: iso(1) }))), waiting: [{ threadId: 't5000', messageId: 'm1' }] }
    await h.feed(lists)
    expect(h.lists.threads().some((thread) => thread.id === h.q('t5000'))).toBe(false)
    expect(waiting.mock.calls).toEqual([[h.node, lists.waiting]])
    await h.offline()
    await h.back()
    h.view()!.full(lists)
    expect(waiting.mock.calls).toEqual([[h.node, lists.waiting], [h.node, lists.waiting]])
    h.roster.list = []
    h.lists.reconcile()
    expect(waiting).toHaveBeenLastCalledWith(h.node, [])
  })
})

describe('a change on another computer', () => {
  const row = (id: string, more: Record<string, unknown> = {}) => ({ ...snapshot([{ id, updatedAt: iso(1) }]).threads[0]!, ...more })

  it('reaches the windows as the one row it is, and every other row stays the same object', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(1) }, { id: 'b', updatedAt: iso(1) }]))
    const other = h.lists.row(h.q('b'))
    const from = h.events.length
    h.view()!.changes(['lists.thread', { id: 'a', thread: row('a', { name: 'Renamed' }) }])
    expect(h.lists.row(h.q('a'))!.name).toBe('Renamed')
    expect(h.lists.row(h.q('b'))).toBe(other)
    expect(h.events.slice(from).map((event) => [event.type, event.data.thread?.id])).toEqual([['threads.row', h.q('a')]])
    h.view()!.changes(['lists.thread', { id: 'a' }])
    expect(h.lists.threads().map((each) => each.id)).toEqual([h.q('b')])
    expect(h.events.at(-1)).toMatchObject({ type: 'threads.row', data: { removed: h.q('a') } })
  })

  it('announces what a thread just did, and never what it did while this computer was away', async () => {
    const h = harness()
    h.state.all = true
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(1) }]))
    const status = (state: string) => h.view()!.changes(['lists.thread', { id: 'a', thread: row('a', { status: { state } }) }])
    status('processing')
    status('completed')
    expect(h.ofType('activity').map((event) => event.data.state)).toEqual(['processing', 'completed'])
    // Finished and seen there at once: idle, and said to have finished.
    status('processing')
    h.view()!.changes(['lists.thread', { id: 'a', thread: row('a', { marks: { finished: true } }) }])
    expect(h.ofType('activity').at(-1)!.data).toEqual({ threadId: h.q('a'), state: 'idle', finished: true })
    await h.offline()
    await h.back()
    const from = h.events.length
    status('processing')
    expect(h.ofType('activity', from)).toEqual([])
    expect(h.ofType('activity.snapshot', from)).toHaveLength(1)
    expect(h.lists.activity()).toEqual({ [h.q('a')]: 'processing' })
  })
})

describe('projects that are the same repository', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8'
    }).trim()
  const folder = (): string => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), 'merged-same-')))
    cleanups.push(() =>
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    )
    return path
  }
  const repository = (): { path: string; root: string } => {
    const path = folder()
    git(path, 'init', '-q')
    git(path, 'commit', '-q', '--allow-empty', '-m', `root ${Math.random()}`)
    return { path, root: git(path, 'rev-list', '--max-parents=0', 'HEAD') }
  }

  it('is named by sameAs on the other computer’s project, for a subfolder and for a linked folder', async () => {
    const h = harness()
    const sub = repository(),
      linked = repository()
    mkdirSync(join(sub.path, 'packages', 'ui'), { recursive: true })
    const link = join(folder(), 'shortcut')
    let linkOk = true
    try {
      symlinkSync(linked.path, link, 'junction')
    } catch {
      linkOk = false
    }
    h.state.projects = [
      {
        id: 'local-sub',
        name: 'ui',
        path: join(sub.path, 'packages', 'ui'),
        createdAt: iso(0),
        order: 0
      },
      ...(linkOk
        ? [{ id: 'local-link', name: 'linked', path: link, createdAt: iso(0), order: 1 }]
        : [])
    ]
    // The other computer answers with its project for a repository, by the root commits asked about.
    const mine: Record<string, string> = {
      [sub.root]: 'remote-sub',
      [linked.root]: 'remote-linked'
    }
    h.client.call.mockImplementation(async (_node: NodeId, method: string, params: unknown) => {
      if (method !== 'projects.match') return {}
      const roots = (params as { roots: string[] }).roots
      const projectId = roots.map((root) => mine[root]).find(Boolean)
      return projectId ? { projectId } : {}
    })
    await h.feed(
      snapshot([], {
        projects: [
          { id: 'remote-sub', name: 'lib', path: '/srv/lib', order: 0 },
          { id: 'remote-linked', name: 'tool', path: '/srv/tool', order: 1 },
          { id: 'remote-other', name: 'other', path: '/srv/other', order: 2 }
        ]
      })
    )
    await vi.waitFor(
      () => {
        const by = Object.fromEntries(
          h.lists.projects().map((project) => [project.id, project.sameAs])
        )
        expect(by[h.q('remote-sub')]).toBe('local-sub')
        if (linkOk) expect(by[h.q('remote-linked')]).toBe('local-link')
        expect(by[h.q('remote-other')]).toBeUndefined()
      },
      { timeout: 20_000 }
    )
    // The other computer was asked about each local repository once, and no path was sent.
    const asked = h.client.call.mock.calls.filter((call) => call[1] === 'projects.match')
    expect(asked).toHaveLength(linkOk ? 2 : 1)
    expect(JSON.stringify(asked.map((call) => call[2]))).not.toContain(sub.path)
    // Rows of the other computer then sort with this computer's project: its group is the local project.
    h.client.call.mockClear()
    await h.feed(
      snapshot([{ id: 'x', projectId: 'remote-sub', updatedAt: iso(9) }], {
        projects: [{ id: 'remote-sub', name: 'lib', path: '/srv/lib', order: 0 }]
      })
    )
    expect(
      listedThreadsFor(
        { connection: { clientType: 'gui' }, mms: { remoteLists: h.lists } },
        [],
        [],
        { projectId: 'local-sub' }
      ).map((row) => row.id)
    ).toEqual([h.q('x')])
  }, 30_000)
})

describe('the copy of a computer’s lists on disk', () => {
  it('is not written for a computer that left the roster while its lists were on their way', async () => {
    const h = harness()
    h.lists.reconcile()
    await h.turn()
    const view = h.view()!
    // It is removed (revoked) before they arrive.
    h.roster.list = []
    h.lists.reconcile()
    expect(view.closed).toBe(true)
    view.full(snapshot([{ id: 'late', updatedAt: iso(1) }]))
    expect(h.lists.threads()).toEqual([])
    h.lists.close()
    expect(h.copies()).toEqual([])
  })

  it('is cleared when routing goes off, and what is kept for a computer no longer listed goes first', async () => {
    const gone = { node: newId('node'), name: 'Old' }
    const h = harness({ computers: [{ node: newId('node'), name: 'Laptop' }, gone] })
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(1) }]))
    await h.feed(snapshot([{ id: 'z', updatedAt: iso(1) }]), gone.node)
    // Restart with the other computer out of the roster: its copy and places are dropped at the first look.
    const lists = h.restart()
    expect(h.copies()).toEqual([h.node, gone.node])
    h.roster.list = h.computers.slice(0, 1)
    lists.reconcile()
    expect(h.copies()).toEqual([h.node])
    expect(h.store.positions(gone.node).size).toBe(0)
    // Routing goes off: every copy goes, the rows go, and nothing is followed.
    h.state.enabled = false
    lists.reconcile()
    expect(h.copies()).toEqual([])
    expect(lists.threads()).toEqual([])
    // Places are only numbers and stay, so rows come back in order when routing is on again.
    expect(h.store.positions(h.node).size).toBeGreaterThan(0)
  })

  it.each([
    ['says no to a list it was sending', (h: ReturnType<typeof harness>) => h.view()!.end('forbidden')],
    ['answers no when it is asked', undefined]
  ])('goes when the computer %s: its rows are not shared, which is not offline', async (_name, refuse) => {
    const h = harness()
    await h.feed(
      snapshot([{ id: 'a', updatedAt: iso(1) }], {
        projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }]
      })
    )
    const lists = h.restart()
    expect(h.copies()).toEqual([h.node])
    if (!refuse) h.views.refusals.push(new DomainRpcError('computer_forbidden', 'no'))
    lists.reconcile()
    await h.turn()
    refuse?.(h)
    expect(lists.threads().map((row) => [row.offline, row.notShared])).toEqual([[undefined, true]])
    expect(lists.projects().map((row) => [row.offline, row.notShared])).toEqual([[undefined, true]])
    expect(lists.state()[0]).toMatchObject({ live: false })
    expect(h.copies()).toEqual([])
    // A search says so rather than "offline", and does not ask.
    expect(await lists.search('w', 'x', 5)).toMatchObject({
      skipped: [{ name: 'Laptop', reason: 'refused' }]
    })
    expect(h.client.call).not.toHaveBeenCalled()
  })

  it('is written at most once in a while and only when it changed, without statuses or threads that expire', async () => {
    const h = harness({ saveMs: 60 })
    const save = vi.spyOn(h.store, 'saveCopy')
    const rows = [{ id: 'a', updatedAt: iso(1) }, { id: 'soon gone', updatedAt: iso(1), expiresAt: iso(500) }]
    await h.feed(snapshot(rows, { status: { a: { state: 'failed', error: 'Secret detail of a failed turn' } } }))
    for (let n = 0; n < 5; n++) await h.feed(snapshot(rows, { status: { a: { state: 'processing' } } }))
    expect(save).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    const { data } = h.store.copy(h.node, 'lists')!
    expect(data).not.toContain('Secret detail')
    expect(JSON.parse(data).threads.map((thread: Thread) => thread.id)).toEqual(['a'])
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(save).toHaveBeenCalledTimes(1)
  })
})

// #2004: computer A started these threads (an agent's or a bot's) and runs them; computer C must list, filter, nest and
// link them as A does. What A sends comes from the real `ListsSource`, and C's rows from the real `MergedLists`.
describe('threads A started, read on another computer C', () => {
  const thread = (id: string, extra: Partial<Thread> = {}): Thread => ({
    id, name: id, projectId: 'p', createdAt: iso(0), updatedAt: iso(1), order: 0, startedAt: iso(0), ...extra
  })
  /** A's lists as it sends them to C, which may not see `hiddenBot` (its Devices leave it out). */
  const listsOfA = (threads: Thread[], hiddenBot?: string) => {
    const emits = <T extends object>(port: T) => Object.assign(new EventEmitter(), port)
    const source = new ListsSource({
      projects: { listProjects: () => [] },
      threads: emits({ listAllThreads: () => threads, getThread: (id: string) => threads.find((each) => each.id === id) }),
      orchestrator: emits({ getTurnState: () => undefined }),
      threadRuntimes: emits({ knownActivity: () => undefined }),
      questions: emits({}),
      events: emits({}),
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } },
      botReach: { hiddenFor: () => (botId: string) => botId === hiddenBot, onChange: () => () => undefined }
    } as never)
    const stop = source.watch({ change: () => undefined, notice: () => undefined, restart: () => undefined } as never)
    const full = source.full(newId('node'))
    stop()
    return full
  }
  const filterContext = { groupOf: (id: string) => id, projectName: () => undefined, botName: () => undefined }
  const shows = (row: Thread | undefined, show: 'mine' | 'bots' | 'all') =>
    Boolean(row) && threadInFilter(row!, { query: '', show, projectIds: null, botIds: [], computerIds: [], archived: false }, filterContext)

  it('lists a bot\'s threads under Bot threads, shown or hidden, and names a bot C may not see as "a bot"', async () => {
    const h = harness()
    await h.feed(listsOfA([
      thread('bot-shown', { startedByBot: { botId: 'b1', name: 'Alpha' }, createdByThreadId: 'alpha-chat' }),
      thread('bot-hidden', { startedByBot: { botId: 'b1', name: 'Alpha' }, createdByThreadId: 'alpha-chat', hidden: true }),
      thread('secret-bot', { startedByBot: { botId: 'b2', name: 'Beta' }, createdByThreadId: 'beta-chat' }),
      thread('mine')
    ], 'b2'))
    const row = (id: string) => h.lists.threads().find((entry) => entry.id === h.q(id))
    expect(['bot-shown', 'bot-hidden', 'secret-bot', 'mine'].filter((id) => shows(row(id), 'bots'))).toEqual(['bot-shown', 'bot-hidden', 'secret-bot'])
    expect(row('bot-shown')).toMatchObject({ startedByBot: { botId: 'b1', name: 'Alpha' }, createdByThreadId: h.q('alpha-chat') })
    expect(row('secret-bot')!.startedByBot).toEqual({ botId: '', name: HIDDEN_BOT_NAME })
    expect(row('secret-bot')).not.toHaveProperty('createdByThreadId')
  })

  it('lists a thread kept out of the sidebar under All, not My threads, on C, an agent\'s or a bot\'s', async () => {
    const threads = [
      thread('launcher'),
      thread('agent-hidden', { createdByThreadId: 'launcher', hidden: true }),
      thread('bot-hidden', { startedByBot: { botId: 'b1', name: 'Alpha' }, createdByThreadId: 'alpha-chat', hidden: true }),
      thread('below', { lineage: { parentThreadId: 'bot-hidden', rootThreadId: 'bot-hidden', relationship: 'subagent' } } as Partial<Thread>)
    ]
    const h = harness()
    await h.feed(listsOfA(threads))
    const row = (id: string) => h.lists.threads().find((entry) => entry.id === h.q(id))
    for (const id of ['agent-hidden', 'bot-hidden']) {
      expect(row(id)?.hidden, id).toBe(true)
      expect(shows(row(id), 'all'), id).toBe(true)
      expect(shows(row(id), 'mine'), id).toBe(false)
    }
    // The subagent below the hidden thread sits under it there as on A.
    expect(row('below')?.lineage?.parentThreadId).toBe(h.q('bot-hidden'))
  })

  it('carries why a thread\'s message did not start to C, until a message starts', async () => {
    const setupFailure = { reason: "The folder /disk/app isn't answering.", at: iso(1), retryable: true }
    const h = harness()
    await h.feed(listsOfA([thread('failed', { setupFailure })]))
    const row = () => h.lists.threads().find((entry) => entry.id === h.q('failed'))
    expect(row()!.setupFailure).toEqual(setupFailure)
    await h.feed(listsOfA([thread('failed')]))
    expect(row()).not.toHaveProperty('setupFailure')
  })

  it('carries a thread\'s goal to C, and leaves out one in a state C does not know', async () => {
    const goal = newGoal('Ship it', 20, iso(1), 'epoch-1')
    const h = harness()
    await h.feed(listsOfA([thread('with-goal', { goal }), thread('plain')]))
    const row = (id: string) => h.lists.threads().find((entry) => entry.id === h.q(id))
    expect(row('with-goal')!.goal).toEqual(goal)
    expect(row('plain')).not.toHaveProperty('goal')
    const said = (goal: unknown) =>
      h.view()!.changes(['lists.thread', { id: 'with-goal', thread: { ...thread('with-goal'), goal } }])
    const stuck = { ...goal, state: 'stuck' as const, turns: 2, updatedAt: iso(2) }
    said(stuck)
    expect(row('with-goal')!.goal).toEqual(stuck)
    // A state a newer computer added is not shown as one this computer knows.
    said({ ...goal, state: 'resting' })
    expect(row('with-goal')).not.toHaveProperty('goal')
  })
})

describe('each computer\'s project list state (stage 4 of #2287)', () => {
  const projects = [{ id: 'rp', name: 'rp', path: '/home/o/rp', order: 0 }]
  const stateOf = (h: ReturnType<typeof harness>) => h.lists.projectLists().find((entry) => entry.node === h.node)
  /** What a window gets with the last `projects.updated`: the rows, and each computer's state. */
  const pushed = (h: ReturnType<typeof harness>) => {
    const event = h.ofType('projects.updated').at(-1)!
    return projectEventFor('gui', event as never, h.lists).data as { projects: Project[]; computers: Array<{ node: string; kind: string }> }
  }

  it('a refusal drops the Devices revision a computer sent, so a window showing its Devices page clears it', async () => {
    const h = harness()
    await h.feed({ ...snapshot([], { projects }), devices: 'd1' })
    await vi.waitFor(() => expect(stateOf(h)).toMatchObject({ kind: 'ready', devices: 'd1' }))
    h.view()!.end('forbidden')
    expect(stateOf(h)).toMatchObject({ kind: 'failed', failure: 'denied' })
    expect(stateOf(h)!.devices).toBeUndefined()
  })
})
