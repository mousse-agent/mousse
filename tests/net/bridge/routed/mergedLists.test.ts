/**
 * The merged lists of the user's other computers, with a fake hub and client so each snapshot and each
 * change is under the test's control: where rows sit, which changes notify, what is kept while a computer
 * is offline, how a search names a computer it could not ask.
 */
import { execFileSync } from 'node:child_process'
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
import {
  canonicalJson,
  MAX_DISPLAY_JSON_NODES,
  parseBoundedJsonDocument
} from '../../../../src/mms/net/sync/codec'
import {
  SqliteRemoteLists,
  REMOTE_LISTS_CACHE_MAX_BYTES
} from '../../../../src/mms/net/store/remoteLists'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { listedThreadsFor, projectEventFor } from '../../../../src/mms/protocol/threadVisibility'
import { newId, type NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import type { Project, Thread } from '../../../../src/shared/types'
import { newGoal } from '../../../../src/shared/threadGoal'
import { MmsListsSource } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { HIDDEN_BOT_NAME } from '../../../../src/shared/bots/personal/deviceAccess'
import { threadInFilter } from '../../../../src/renderer/lib/threadFilter'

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

/** What a computer sends: the snapshot of its private lists stream, in its own ids. */
function snapshot(
  threads: Array<Record<string, unknown>>,
  extra: { projects?: Array<Record<string, unknown>>; status?: Record<string, unknown> } = {}
) {
  return {
    kind: 'mousse.lists',
    version: 1,
    projects: extra.projects ?? [],
    threads: threads.map((thread) => ({
      name: String(thread.id),
      createdAt: iso(0),
      startedAt: iso(0),
      order: 0,
      ...thread
    })),
    status: extra.status ?? {}
  }
}

function harness(
  options: {
    computers?: Array<{ node: NodeId; name: string }>
    self?: NodeId
    enabled?: boolean
    deadline?: number
    cacheSettleMs?: number
    botOf?: MergedListsOptions['botOf']
    launchedBotOf?: MergedListsOptions['launchedBotOf']
    botRowsChanged?: MergedListsOptions['botRowsChanged']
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
  const state = {
    threads: [] as Thread[],
    projects: [] as Project[],
    activity: {} as Record<string, string>,
    all: false,
    enabled: options.enabled ?? true
  }
  const events: Event[] = []
  const bus = new MmsEventBus()
  bus.on('protocol:event', ((event: Event) => events.push(event)) as (data: unknown) => void)
  const services = {
    events: bus,
    threads: { listAllThreads: () => state.threads },
    projects: { listProjects: () => state.projects },
    settings: { get: () => ({ notifications: { allRemoteThreads: state.all } }) },
    threadRuntimes: { getActivitySnapshot: () => state.activity }
  }
  const attachments = new Map<
    NodeId,
    {
      update: (value: unknown) => void
      error: () => void
      close: ReturnType<typeof vi.fn>
      catchUp?: (caught: boolean) => void
    }
  >()
  const hub = {
    attach: vi.fn(
      async (
        ref: { nodeId: NodeId },
        update: (value: unknown) => void,
        error: () => void,
        _options?: unknown,
        _delta?: unknown,
        catchUp?: (caught: boolean) => void
      ) => {
        const close = vi.fn()
        attachments.set(ref.nodeId, { update, error, close, catchUp })
        return { close, descriptor: {} }
      }
    ),
    threads: vi.fn(async () => ({ threads: [] })),
    projects: vi.fn(async () => ({ projects: [] })),
    dropCopy: vi.fn(async () => true)
  }
  const client = {
    openStream: vi.fn(async () => ({ descriptor: {}, head: { epoch: 1, seq: 0 } })),
    closeStream: vi.fn(async () => undefined),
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
      hub: hub as never,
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
      cacheSettleMs: options.cacheSettleMs ?? 50,
      ...(options.botOf ? { botOf: options.botOf } : {}),
      ...(options.launchedBotOf ? { launchedBotOf: options.launchedBotOf } : {}),
      ...(options.botRowsChanged ? { botRowsChanged: options.botRowsChanged } : {})
    } satisfies MergedListsOptions)
  let lists = make()
  cleanups.push(() => lists.close())
  const node = computers[0]!.node
  /** Connects to the computer and gives it a snapshot, as its stream does. */
  const feed = async (value: unknown, which: NodeId = node): Promise<void> => {
    await lists.reconcile()
    attachments.get(which)!.update({ kind: 'snapshot', value })
  }
  return {
    state,
    events,
    hub,
    client,
    attachments,
    online,
    cut,
    alternate,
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
    /** How many computers' lists are on disk. */
    restartSnapshots: () => store.snapshots().length,
    q: (id: string, of: NodeId = node) => qualifyId(of, id),
    /** This computer is restarted: a new object reads what the database kept. */
    restart() {
      lists.close()
      db.close()
      db = new NetDatabase({ profileDir: dir })
      store = new SqliteRemoteLists(db, clock)
      attachments.clear()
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
    await vi.waitFor(() => expect(h.restartSnapshots()).toBe(1), { timeout: 5000 })
    h.alternate.add(h.node)
    await h.lists.reconcile()
    expect(h.lists.threads()).toEqual([])
    expect(h.lists.projects()).toEqual([])
    expect(h.restartSnapshots()).toBe(1)
    h.alternate.clear()
    expect(h.lists.threads().map(row => row.id)).toEqual([h.q('a')])
    expect(h.lists.projects()).toHaveLength(1)
  })

  it('hides its rows while it is cut off for its version, keeping its copy, and lists them again once it is not', async () => {
    const h = harness()
    await h.feed(
      snapshot([{ id: 'a', updatedAt: iso(20) }], { projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }] })
    )
    await vi.waitFor(() => expect(h.restartSnapshots()).toBe(1), { timeout: 5000 })
    expect(h.lists.row(h.q('a'))).toBeTruthy()
    // Cut off: the bridge sees it offline, and nothing of it is listed, even its copy.
    const before = h.events.length
    h.cut.add(h.node)
    h.online.delete(h.node)
    h.lists.nodeOffline(h.node)
    expect(h.lists.threads()).toEqual([])
    expect(h.lists.projects()).toEqual([])
    expect(h.lists.row(h.q('a'))).toBeUndefined()
    expect(h.ofType('threads.updated', before).length).toBeGreaterThan(0)
    await h.lists.reconcile()
    expect(h.lists.threads()).toEqual([])
    // Its copy stays for when it is back.
    expect(h.restartSnapshots()).toBe(1)
    // Updated: a connection agreed a version, and its rows come back from the copy at once.
    h.cut.delete(h.node)
    await h.lists.reconcile()
    expect(h.lists.threads().map((row) => row.id)).toEqual([h.q('a')])
  })

  it('is forgotten with its rows when it is removed from the user’s computers', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(20) }]))
    h.computers.splice(0)
    await h.lists.reconcile()
    expect(h.lists.threads()).toEqual([])
    expect(h.attachments.get(h.node)!.close).toHaveBeenCalled()
  })

  it('asks for an update when a computer cannot stream its lists', async () => {
    const h = harness()
    h.hub.attach.mockRejectedValueOnce(new DomainRpcError('computer_outdated', 'Update Mousse'))
    await h.lists.reconcile()
    expect(h.lists.projectLists()).toMatchObject([{ kind: 'failed', failure: 'update' }])
    expect(h.lists.threads()).toEqual([])
    expect(h.hub.threads).not.toHaveBeenCalled()
  })

  it('opens the lists stream when the computer reconnects after an update', async () => {
    const h = harness()
    h.hub.attach.mockRejectedValueOnce(new DomainRpcError('computer_outdated', 'Update Mousse'))
    await h.lists.reconcile()
    h.online.delete(h.node)
    h.lists.nodeOffline(h.node)
    h.online.add(h.node)
    h.lists.nodeOnline(h.node)
    await h.feed(snapshot([{ id: 'restored', updatedAt: iso(20) }]))
    expect(h.lists.threads().map((row) => row.id)).toEqual([h.q('restored')])
    expect(h.lists.state()[0]).toMatchObject({ live: true })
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
  it('is not written back for a computer that left the roster while its stream was being opened', async () => {
    const h = harness()
    let release!: () => void
    h.hub.attach.mockImplementationOnce(
      (ref: { nodeId: NodeId }, update: (value: unknown) => void, error: () => void) =>
        new Promise((resolve) => {
          const close = vi.fn()
          h.attachments.set(ref.nodeId, { update, error, close })
          release = () => resolve({ close, descriptor: {} })
        }) as never
    )
    const reading = h.lists.reconcile()
    await vi.waitFor(() => expect(h.hub.attach).toHaveBeenCalledTimes(1))
    // It is removed (revoked) before the stream is open.
    h.roster.list = []
    const second = h.lists.reconcile()
    release()
    await Promise.all([reading, second])
    const attachment = h.attachments.get(h.node)!
    expect(attachment.close).toHaveBeenCalled()
    expect(h.client.closeStream).toHaveBeenCalled()
    // A snapshot that still arrives is not made into rows, and nothing is written for the computer.
    attachment.update({ kind: 'snapshot', value: snapshot([{ id: 'late', updatedAt: iso(1) }]) })
    expect(h.lists.threads()).toEqual([])
    h.lists.close()
    expect(h.restartSnapshots()).toBe(0)
  })

  it('is cleared when routing goes off, and what is kept for a computer no longer listed goes first', async () => {
    const gone = { node: newId('node'), name: 'Old' }
    const h = harness({ computers: [{ node: newId('node'), name: 'Laptop' }, gone] })
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(1) }]))
    await h.feed(snapshot([{ id: 'z', updatedAt: iso(1) }]), gone.node)
    h.lists.close()
    expect(h.restartSnapshots()).toBe(2)
    // Restart with the other computer out of the roster: its copy and places are dropped at the first look.
    const lists = h.restart()
    h.roster.list = h.computers.slice(0, 1)
    await lists.reconcile()
    expect(h.store.snapshots().map((row) => row.node)).toEqual([h.node])
    expect(h.store.positions(gone.node).size).toBe(0)
    // Routing goes off: every copy goes, the rows go, and nothing is attached.
    h.state.enabled = false
    await lists.reconcile()
    expect(h.restartSnapshots()).toBe(0)
    expect(lists.threads()).toEqual([])
    // Places are only numbers and stay, so rows come back in order when routing is on again.
    expect(h.store.positions(h.node).size).toBeGreaterThan(0)
  })

  it('shows a computer that refuses this one as not shared, not offline, and keeps nothing of it on disk', async () => {
    const h = harness()
    await h.feed(
      snapshot([{ id: 'a', updatedAt: iso(1) }], {
        projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }]
      })
    )
    h.lists.close()
    expect(h.restartSnapshots()).toBe(1)
    const lists = h.restart()
    await lists.reconcile()
    // The other computer then refuses this one: the stream ends with `forbidden`.
    h.attachments.get(h.node)!.error('forbidden' as never)
    expect(lists.threads().map((row) => [row.offline, row.notShared])).toEqual([[undefined, true]])
    expect(lists.projects().map((row) => [row.offline, row.notShared])).toEqual([[undefined, true]])
    expect(lists.state()[0]).toMatchObject({ live: false })
    expect(h.restartSnapshots()).toBe(0)
    // A search says so rather than "offline", and does not ask.
    expect(await lists.search('w', 'x', 5)).toMatchObject({
      skipped: [{ name: 'Laptop', reason: 'refused' }]
    })
    expect(h.client.call).not.toHaveBeenCalled()
  })

  it('is a refusal too when the computer answers no to opening the stream', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(1) }]))
    h.lists.close()
    const lists = h.restart()
    h.hub.attach.mockRejectedValueOnce(new DomainRpcError('computer_forbidden', 'no'))
    await lists.reconcile()
    expect(lists.threads().map((row) => row.notShared)).toEqual([true])
    expect(h.restartSnapshots()).toBe(0)
  })

  it('is written when it changed and at most once while it settles; it holds no statuses', async () => {
    const h = harness({ cacheSettleMs: 40 })
    const save = vi.spyOn(h.store, 'saveSnapshot')
    const rows = [{ id: 'a', updatedAt: iso(1) }]
    await h.feed(
      snapshot(rows, {
        status: { a: { state: 'failed', error: 'Secret detail of a failed turn' } }
      })
    )
    for (let n = 0; n < 5; n++)
      await h.feed(snapshot(rows, { status: { a: { state: 'processing' } } }))
    expect(save).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    const cached = h.store.snapshots()[0]!.snapshot
    expect(cached).not.toContain('Secret detail')
    expect(JSON.parse(cached).status).toEqual({})
    // Nothing changed: the same copy is not written again.
    await h.feed(snapshot(rows, { status: { a: { state: 'completed' } } }))
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(save).toHaveBeenCalledTimes(1)
    // A change in the rows is.
    await h.feed(snapshot([{ id: 'a', name: 'Renamed', updatedAt: iso(1) }]))
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2))
  })
})

// #2004: computer A started these threads (an agent's or a bot's) and runs them; computer C reads A's private lists, and
// a phone reads A's shared lists. C must list, filter, nest and link them as A does. A's snapshot comes from the real
// `MmsListsSource`, and C's rows from the real `MergedLists`.
describe('threads A started, read on another computer C', () => {
  const thread = (id: string, extra: Partial<Thread> = {}): Thread => ({
    id, name: id, projectId: 'p', createdAt: iso(0), updatedAt: iso(1), order: 0, startedAt: iso(0), ...extra
  })
  /** A's lists: its private stream for `reader` (another computer), or its shared stream for phones. */
  const listsOfA = (threads: Thread[], options: { private?: boolean; reader?: string } = {}, hiddenBot?: string) =>
    new MmsListsSource({
      projects: { listProjects: () => [] },
      threads: { listAllThreads: () => threads },
      orchestrator: { getTurnSnapshot: () => ({}) },
      threadRuntimes: { getActivitySnapshot: () => ({}) },
      // The reader may not see `hiddenBot` (its Devices leave it out).
      botReach: { hiddenFor: () => (botId: string) => botId === hiddenBot }
    } as never, undefined, options).snapshot()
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
    ], { private: true, reader: h.self }, 'b2'))
    const row = (id: string) => h.lists.threads().find((entry) => entry.id === h.q(id))
    expect(['bot-shown', 'bot-hidden', 'secret-bot', 'mine'].filter((id) => shows(row(id), 'bots'))).toEqual(['bot-shown', 'bot-hidden', 'secret-bot'])
    expect(row('bot-shown')).toMatchObject({ startedByBot: { botId: 'b1', name: 'Alpha' }, createdByThreadId: h.q('alpha-chat') })
    expect(row('secret-bot')!.startedByBot).toEqual({ botId: '', name: HIDDEN_BOT_NAME })
    expect(row('secret-bot')).not.toHaveProperty('createdByThreadId')
  })

  it('lists a thread kept out of the sidebar under All, not My threads, on C, an agent\'s or a bot\'s; a phone leaves it out', async () => {
    const threads = [
      thread('launcher'),
      thread('agent-hidden', { createdByThreadId: 'launcher', hidden: true }),
      thread('bot-hidden', { startedByBot: { botId: 'b1', name: 'Alpha' }, createdByThreadId: 'alpha-chat', hidden: true }),
      thread('below', { lineage: { parentThreadId: 'bot-hidden', rootThreadId: 'bot-hidden', relationship: 'subagent' } } as Partial<Thread>)
    ]
    const h = harness()
    await h.feed(listsOfA(threads, { private: true, reader: h.self }))
    const row = (id: string) => h.lists.threads().find((entry) => entry.id === h.q(id))
    for (const id of ['agent-hidden', 'bot-hidden']) {
      expect(row(id)?.hidden, id).toBe(true)
      expect(shows(row(id), 'all'), id).toBe(true)
      expect(shows(row(id), 'mine'), id).toBe(false)
    }
    // The subagent below the hidden thread sits under it there as on A.
    expect(row('below')?.lineage?.parentThreadId).toBe(h.q('bot-hidden'))
    // A phone may not read the mark, so its list leaves them out, with the subagent below.
    expect(listsOfA(threads).threads.map((entry) => entry.id)).toEqual(['launcher'])
  })

  it('carries why a thread\'s message did not start to C, until a message starts', async () => {
    const setupFailure = { reason: "The folder /disk/app isn't answering.", at: iso(1), retryable: true }
    const h = harness()
    await h.feed(listsOfA([thread('failed', { setupFailure })], { private: true, reader: h.self }))
    const row = () => h.lists.threads().find((entry) => entry.id === h.q('failed'))
    expect(row()!.setupFailure).toEqual(setupFailure)
    await h.feed(listsOfA([thread('failed')], { private: true, reader: h.self }))
    expect(row()).not.toHaveProperty('setupFailure')
  })

  it('carries a thread\'s goal to C from its lists and from its stream, and leaves out one in a state C does not know', async () => {
    const goal = newGoal('Ship it', 20, iso(1), 'epoch-1')
    const h = harness()
    await h.feed(listsOfA([thread('with-goal', { goal }), thread('plain')], { private: true, reader: h.self }))
    const row = (id: string) => h.lists.threads().find((entry) => entry.id === h.q(id))
    expect(row('with-goal')!.goal).toEqual(goal)
    expect(row('plain')).not.toHaveProperty('goal')
    // The thread in view says its goal moved on before the lists do.
    const stuck = { ...goal, state: 'stuck' as const, turns: 2, updatedAt: iso(2) }
    h.lists.applyMetadata(h.node, { ...thread('with-goal'), goal: stuck })
    expect(row('with-goal')!.goal).toEqual(stuck)
    // A state a newer computer added is not shown as one this computer knows.
    h.lists.applyMetadata(h.node, { ...thread('with-goal'), goal: { ...goal, state: 'resting' } })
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
    await h.lists.reconcile()
    h.attachments.get(h.node)!.update({ kind: 'snapshot', value: { ...snapshot([], { projects }), devices: 'd1' } } as never)
    await vi.waitFor(() => expect(stateOf(h)).toMatchObject({ kind: 'ready', devices: 'd1' }))
    ;(h.attachments.get(h.node)!.error as unknown as (code: string) => void)('forbidden')
    expect(stateOf(h)).toMatchObject({ kind: 'failed', failure: 'denied' })
    expect(stateOf(h)!.devices).toBeUndefined()
  })
})
