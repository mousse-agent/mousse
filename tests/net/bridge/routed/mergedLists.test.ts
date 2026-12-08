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
import { fitSnapshot, isListedComputer } from '../../../../src/mms/bridge/routed/listRows'
import { MergedLists, type MergedListsOptions } from '../../../../src/mms/bridge/routed/mergedLists'
import { launchedHereAndThere } from '../../../../src/mms/bots/launchedThreads'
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
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import type { Project, Thread } from '../../../../src/shared/types'
import { newGoal } from '../../../../src/shared/threadGoal'
import { MmsListsSource } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { HIDDEN_BOT_NAME } from '../../../../src/shared/bots/personal/deviceAccess'
import { visibleThreads } from '../../../../src/shared/threadLineage'
import { threadInFilter } from '../../../../src/renderer/lib/threadFilter'
import { launchedThreadsOf } from '../../../../src/renderer/components/sideCard/lineageLogic'
import { originFingerprint, refreshProjectOrigins } from '../../../../src/mms/sourceControl/projectOrigin'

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
    status: extra.status ?? {},
    chats: []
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
      enabled: () => state.enabled,
      clock,
      fanOutDeadlineMs: options.deadline ?? 2_000,
      cacheSettleMs: options.cacheSettleMs ?? 50,
      ...(options.botOf ? { botOf: options.botOf } : {}),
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

const local = (
  id: string,
  order: number,
  updated: number,
  extra: Partial<Thread> = {}
): Thread => ({
  id,
  name: id,
  createdAt: iso(0),
  updatedAt: iso(updated),
  order,
  startedAt: iso(0),
  ...extra
})

describe('rows of another computer', () => {
  it('are named with qualified ids, carry their computer, and keep subagents under their parents', async () => {
    const h = harness()
    await h.feed(
      snapshot(
        [
          { id: 'p1', name: 'Parent', projectId: 'proj1', updatedAt: iso(20) },
          {
            id: 'c1',
            name: 'Child',
            projectId: 'proj1',
            updatedAt: iso(10),
            lineage: { parentThreadId: 'p1', rootThreadId: 'p1', relationship: 'subagent' }
          }
        ],
        {
          projects: [{ id: 'proj1', name: 'App', path: '/home/o/app', order: 0 }],
          status: { p1: { state: 'processing' } }
        }
      )
    )
    const rows = h.lists.threads()
    expect(rows.map((row) => row.id).sort()).toEqual([h.q('c1'), h.q('p1')])
    expect(rows.every((row) => row.node === h.node)).toBe(true)
    const child = rows.find((row) => row.id === h.q('c1'))!
    expect(child.lineage).toEqual({
      parentThreadId: h.q('p1'),
      rootThreadId: h.q('p1'),
      relationship: 'subagent'
    })
    expect(child.projectId).toBe(h.q('proj1'))
    expect(h.lists.projects()).toMatchObject([{ id: h.q('proj1'), name: 'App', node: h.node }])
    expect(h.lists.activity()).toEqual({ [h.q('p1')]: 'processing' })
    // No id of the computer is left plain anywhere in what a window is given.
    const json = JSON.stringify([rows, h.lists.projects(), h.lists.activity()])
    for (const plain of ['"p1"', '"c1"', '"proj1"']) expect(json).not.toContain(plain)
  })

  it('marks a project whose folder is gone on the computer that holds it, and clears the mark when it is back', async () => {
    const h = harness()
    const project = (over: Record<string, unknown> = {}) => ({ id: 'proj1', name: 'calur', path: '/Users/o/calur', order: 0, ...over })
    await h.feed(snapshot([], { projects: [project({ folderMissing: true })] }))
    expect(h.lists.projects()).toMatchObject([{ id: h.q('proj1'), folderMissing: true }])
    await h.feed(snapshot([], { projects: [project()] }))
    expect(h.lists.projects()[0]).not.toHaveProperty('folderMissing')
  })

  it('read as archived when a computer that runs an older Mousse names the archive time settledAt', async () => {
    const h = harness()
    await h.feed(
      snapshot([
        { id: 'old', updatedAt: iso(20), settledAt: iso(5) },
        { id: 'open', updatedAt: iso(10) }
      ])
    )
    const rows = h.lists.threads()
    const old = rows.find((row) => row.id === h.q('old'))!
    expect(old.archivedAt).toBe(iso(5))
    expect(old).not.toHaveProperty('settledAt')
    expect(rows.find((row) => row.id === h.q('open'))).not.toHaveProperty('archivedAt')
  })

  it('stay out of every list while routing is off, and nothing is attached', async () => {
    const h = harness({ enabled: false })
    await h.lists.reconcile()
    expect(h.hub.attach).not.toHaveBeenCalled()
    expect(h.lists.threads()).toEqual([])
    expect(h.lists.projects()).toEqual([])
    expect(h.lists.activity()).toEqual({})
    expect(h.events).toEqual([])
  })

  it('are added to every list a window gets, and not to the CLI’s', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'r1', updatedAt: iso(5) }]))
    h.state.threads = [local('l1', 0, 1)]
    const ctx = (clientType: 'gui' | 'cli') => ({
      connection: { clientType },
      mms: { remoteLists: h.lists }
    })
    expect(listedThreadsFor(ctx('gui'), h.state.threads).map((row) => row.id)).toEqual([
      'l1',
      h.q('r1')
    ])
    expect(listedThreadsFor(ctx('cli'), h.state.threads).map((row) => row.id)).toEqual(['l1'])
    // A project's list gets only the rows of that project.
    expect(listedThreadsFor(ctx('gui'), [], [], { projectId: 'nope' })).toEqual([])
    expect(listedThreadsFor(ctx('gui'), [], [], { projectId: null }).map((row) => row.id)).toEqual([
      h.q('r1')
    ])
    // Events of this computer's own lists get them when a window is given the event, and a local rename that
    // pushes a list of this computer's rows alone still shows the others.
    const event = projectEventFor(
      'gui',
      {
        type: 'threads.updated',
        data: { threads: h.state.threads },
        sequence: 1,
        timestamp: ''
      } as never,
      h.lists
    )
    expect((event.data as { threads: Thread[] }).threads.map((row) => row.id)).toEqual([
      'l1',
      h.q('r1')
    ])
    const cliEvent = projectEventFor(
      'cli',
      {
        type: 'threads.updated',
        data: { threads: h.state.threads },
        sequence: 1,
        timestamp: ''
      } as never,
      h.lists
    )
    expect((cliEvent.data as { threads: Thread[] }).threads.map((row) => row.id)).toEqual(['l1'])
    // Another event that names every thread's status keeps the other computers' statuses as well.
    h.state.activity = { l1: 'processing' }
    await h.feed(
      snapshot([{ id: 'r1', updatedAt: iso(5) }], { status: { r1: { state: 'awaiting_input' } } })
    )
    const status = projectEventFor(
      'gui',
      {
        type: 'activity',
        data: { threadId: 'l1', state: 'processing', activity: { l1: 'processing' } },
        sequence: 2,
        timestamp: ''
      } as never,
      h.lists
    )
    expect((status.data as { activity: object }).activity).toEqual({
      l1: 'processing',
      [h.q('r1')]: 'awaiting_input'
    })
  })
})

describe('where a row sits', () => {
  it('takes the position its update time gives among the rows of its group, and keeps it', async () => {
    const h = harness()
    h.state.threads = [local('l1', 0, 50), local('l2', 1, 10)]
    await h.feed(
      snapshot([
        { id: 'mid', updatedAt: iso(30) },
        { id: 'newest', updatedAt: iso(99) },
        { id: 'oldest', updatedAt: iso(1) }
      ])
    )
    const order = () =>
      [...h.state.threads, ...h.lists.threads()]
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
        .map((row) => row.id)
    expect(order()).toEqual([h.q('newest'), 'l1', h.q('mid'), 'l2', h.q('oldest')])
    const before = Object.fromEntries(h.lists.threads().map((row) => [row.id, row.order]))
    // A local create goes to the front of this computer's rows; the others do not move.
    h.state.threads = [local('l3', -1, 200), ...h.state.threads]
    await h.feed(
      snapshot([
        { id: 'mid', updatedAt: iso(30), name: 'renamed on its computer' },
        { id: 'newest', updatedAt: iso(99) },
        { id: 'oldest', updatedAt: iso(1) }
      ])
    )
    for (const row of h.lists.threads()) expect(row.order).toBe(before[row.id])
    expect(order()[0]).toBe('l3')
  })

  it('does not move when its status changes, and an unchanged row keeps its object', async () => {
    const h = harness()
    await h.feed(
      snapshot([
        { id: 'a', updatedAt: iso(20) },
        { id: 'b', updatedAt: iso(10) }
      ])
    )
    const before = new Map(h.lists.threads().map((row) => [row.id, row]))
    await h.feed(
      snapshot(
        [
          { id: 'a', updatedAt: iso(20) },
          { id: 'b', updatedAt: iso(10) }
        ],
        { status: { a: { state: 'processing' } } }
      )
    )
    await h.feed(
      snapshot(
        [
          { id: 'a', updatedAt: iso(20) },
          { id: 'b', updatedAt: iso(10), name: 'Renamed' }
        ],
        {
          status: { a: { state: 'completed' } }
        }
      )
    )
    const now = new Map(h.lists.threads().map((row) => [row.id, row]))
    // A did not change as a row (its status is not part of it); B changed its name only.
    expect(now.get(h.q('a'))).toBe(before.get(h.q('a')))
    expect(now.get(h.q('b'))).not.toBe(before.get(h.q('b')))
    expect(now.get(h.q('b'))).toMatchObject({ name: 'Renamed', order: before.get(h.q('b'))!.order })
    // Nothing about the order moved.
    expect([...now.values()].sort((x, y) => x.order - y.order).map((row) => row.id)).toEqual([
      h.q('a'),
      h.q('b')
    ])
  })

  it('takes a change of its own row from a thread in view at once, keeping its place', async () => {
    const h = harness()
    await h.feed(
      snapshot(
        [
          { id: 'a', updatedAt: iso(20) },
          { id: 'b', updatedAt: iso(10) }
        ],
        { projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }] }
      )
    )
    const rows = new Map(h.lists.threads().map((row) => [row.id, row]))
    const from = h.events.length
    const renamed = {
      id: 'a',
      name: 'Renamed',
      projectId: 'p',
      createdAt: iso(0),
      updatedAt: iso(25),
      // The order the owner gives it is not a place here.
      order: 99,
      pinnedAt: iso(30),
      startedFrom: { node: h.self, projectId: 'mine' }
    }
    h.lists.applyMetadata(h.node, renamed)
    const now = new Map(h.lists.threads().map((row) => [row.id, row]))
    expect(now.get(h.q('a'))).toMatchObject({
      name: 'Renamed',
      projectId: h.q('p'),
      pinnedAt: iso(30),
      order: rows.get(h.q('a'))!.order,
      // This computer's own project is named as it is; the other computer's is qualified.
      startedFrom: { node: h.self, projectId: 'mine' }
    })
    expect(now.get(h.q('b'))).toBe(rows.get(h.q('b')))
    expect(h.ofType('threads.updated', from)).toHaveLength(1)
    // The same row again says nothing, a thread not listed yet waits for the lists, and another computer's is not ours.
    h.lists.applyMetadata(h.node, renamed)
    h.lists.applyMetadata(h.node, {
      id: 'unknown',
      name: 'x',
      createdAt: iso(0),
      updatedAt: iso(0),
      order: 0
    })
    h.lists.applyMetadata(newId('node'), renamed)
    expect(h.ofType('threads.updated', from)).toHaveLength(1)
  })

  it('moves to the front of its group on a send from here, and keeps that after a restart', async () => {
    const h = harness()
    h.state.threads = [local('l1', 0, 50)]
    await h.feed(
      snapshot([
        { id: 'a', updatedAt: iso(20) },
        { id: 'b', updatedAt: iso(10) }
      ])
    )
    const before = h.lists.threads().find((row) => row.id === h.q('b'))!.order
    h.lists.noteSent(h.q('b'))
    const sent = h.lists.threads().find((row) => row.id === h.q('b'))!.order
    expect(sent).toBeLessThan(
      Math.min(
        0,
        ...h.lists
          .threads()
          .filter((row) => row.id !== h.q('b'))
          .map((row) => row.order)
      )
    )
    expect(sent).toBeLessThan(before)
    expect(h.ofType('threads.updated').length).toBeGreaterThan(0)
    const lists = h.restart()
    await h.lists.reconcile()
    expect(lists.threads().find((row) => row.id === h.q('b'))!.order).toBe(sent)
  })

  it('moves to the front when its computer moves it to its own front, and not for any other change', async () => {
    const h = harness()
    await h.feed(
      snapshot([
        { id: 'a', order: 0, updatedAt: iso(20) },
        { id: 'b', order: 1, updatedAt: iso(10) },
        { id: 'c', order: 2, updatedAt: iso(5) }
      ])
    )
    const order = () =>
      h.lists
        .threads()
        .sort((x, y) => x.order - y.order)
        .map((row) => row.id)
    expect(order()).toEqual([h.q('a'), h.q('b'), h.q('c')])
    // The computer moves C back and B forward without taking it to the front.
    await h.feed(
      snapshot([
        { id: 'a', order: 0, updatedAt: iso(20) },
        { id: 'b', order: 5, updatedAt: iso(10) },
        { id: 'c', order: 1, updatedAt: iso(5) }
      ])
    )
    expect(order()).toEqual([h.q('a'), h.q('b'), h.q('c')])
    // A person sends in C on the computer itself: it is at its front now.
    await h.feed(
      snapshot([
        { id: 'a', order: 0, updatedAt: iso(20) },
        { id: 'b', order: 5, updatedAt: iso(10) },
        { id: 'c', order: -1, updatedAt: iso(30) }
      ])
    )
    expect(order()).toEqual([h.q('c'), h.q('a'), h.q('b')])
  })

  it('takes the places a drag gives it among the rows of this computer', async () => {
    const h = harness()
    h.state.threads = [local('l1', 0, 50), local('l2', 1, 10)]
    await h.feed(snapshot([{ id: 'r', updatedAt: iso(99) }]))
    // The person drags the group into: l2, r, l1. This computer's rows are reordered first.
    h.state.threads = [local('l2', 0, 10), local('l1', 1, 50)]
    h.lists.reorder(['l2', h.q('r'), 'l1'])
    const all = [...h.state.threads, ...h.lists.threads()].sort((a, b) => a.order - b.order)
    expect(all.map((row) => row.id)).toEqual(['l2', h.q('r'), 'l1'])
    // The place is kept across a restart.
    const lists = h.restart()
    await h.lists.reconcile()
    expect(lists.threads()[0]!.order).toBe(all[1]!.order)
  })
})

describe('notifications', () => {
  const quiet = (h: ReturnType<typeof harness>, id: string) =>
    h.ofType('activity').filter((event) => event.threadId === h.q(id))

  it('come as activity events only for a thread this computer started or sent in, or opened in the last week', async () => {
    const h = harness()
    const rows = [
      { id: 'started', updatedAt: iso(3), startedFrom: { node: h.self } },
      { id: 'sent', updatedAt: iso(2), sentFrom: { node: h.self } },
      { id: 'opened', updatedAt: iso(1) },
      { id: 'stale', updatedAt: iso(0) },
      { id: 'never', updatedAt: iso(-1), startedFrom: { node: newId('node') } }
    ]
    const status = (state: string) => Object.fromEntries(rows.map((row) => [row.id, { state }]))
    await h.feed(snapshot(rows, { status: status('processing') }))
    h.lists.noteOpened(h.q('opened'))
    h.lists.noteOpened(h.q('stale'))
    // An opening eight days old no longer counts.
    h.now.at += 8 * 24 * 3600_000
    h.lists.noteOpened(h.q('opened'))
    const from = h.events.length
    await h.feed(snapshot(rows, { status: status('completed') }))
    const told = h.events.slice(from).filter((event) => event.type === 'activity')
    expect(told.map((event) => event.threadId).sort()).toEqual(
      [h.q('opened'), h.q('sent'), h.q('started')].sort()
    )
    expect(told.every((event) => event.data.state === 'completed')).toBe(true)
    // The ones that did not notify are still in the snapshot every window gets.
    const snapshots = h.events.slice(from).filter((event) => event.type === 'activity.snapshot')
    expect(snapshots).toHaveLength(1)
    expect(h.lists.activity()[h.q('never')]).toBe('completed')
    expect(quiet(h, 'never')).toHaveLength(0)
    expect(quiet(h, 'stale')).toHaveLength(0)
  })

  it('tell once for a thread that completes, not again for the same status', async () => {
    const h = harness()
    const row = { id: 't', updatedAt: iso(1), startedFrom: { node: h.self } }
    await h.feed(snapshot([row], { status: { t: { state: 'processing' } } }))
    await h.feed(snapshot([row], { status: { t: { state: 'completed' } } }))
    await h.feed(
      snapshot([row], {
        status: { t: { state: 'completed' } },
        projects: [{ id: 'x', name: 'x', path: '/x', order: 0 }]
      })
    )
    expect(quiet(h, 't').map((event) => event.data.state)).toEqual(['completed'])
  })

  it('come for every thread of the other computers when the person asks for all', async () => {
    const h = harness()
    h.state.all = true
    const row = { id: 'any', updatedAt: iso(1) }
    await h.feed(snapshot([row], { status: { any: { state: 'processing' } } }))
    await h.feed(snapshot([row], { status: { any: { state: 'awaiting_input' } } }))
    expect(quiet(h, 'any').map((event) => event.data.state)).toEqual(['awaiting_input'])
  })

  it('are never raised by a first look at a computer or by a reconnect', async () => {
    const h = harness()
    const row = { id: 't', updatedAt: iso(1), startedFrom: { node: h.self } }
    // The first snapshot on a link already says the thread is working or done: no event, only the snapshot.
    await h.feed(snapshot([row], { status: { t: { state: 'processing' } } }))
    expect(quiet(h, 't')).toHaveLength(0)
    expect(h.ofType('activity.snapshot').length).toBeGreaterThan(0)
    // The link is lost; what the thread was doing is not known until the computer is back.
    h.online.delete(h.node)
    h.lists.nodeOffline(h.node)
    expect(h.lists.activity()).toEqual({})
    expect(h.lists.threads().every((entry) => entry.offline === true)).toBe(true)
    // It comes back and says the thread completed while it was away: that is not a notification.
    h.online.add(h.node)
    h.lists.nodeOnline(h.node)
    // The hub keeps the stream attached across a reconnect, so the same attachment delivers the new snapshot.
    expect(h.hub.attach).toHaveBeenCalledTimes(1)
    h.attachments.get(h.node)!.update({
      kind: 'snapshot',
      value: snapshot([row], { status: { t: { state: 'completed' } } })
    })
    expect(quiet(h, 't')).toHaveLength(0)
    expect(h.lists.activity()[h.q('t')]).toBe('completed')
    // A change on that same live link after it does notify.
    h.attachments.get(h.node)!.update({
      kind: 'snapshot',
      value: snapshot([row], { status: { t: { state: 'processing' } } })
    })
    h.attachments.get(h.node)!.update({
      kind: 'snapshot',
      value: snapshot([row], { status: { t: { state: 'completed' } } })
    })
    expect(quiet(h, 't').map((event) => event.data.state)).toEqual(['processing', 'completed'])
  })
})

describe('lists that cannot be read while the session with the computer is open', () => {
  // How reading the lists fails, whether the session is open, and what follows: the rows stay as they were unless the
  // computer is out of reach, and a copy on disk that cannot be read is dropped to read the lists fresh.
  const cases: Array<{
    name: string
    fail: (h: ReturnType<typeof harness>) => Promise<void>
    session: 'open' | 'closed'
    offline: boolean
    dropped: boolean
    error: string
  }> = [
    {
      name: 'the stream ends on a timeout',
      fail: async (h) => h.attachments.get(h.node)!.error('deadline_exceeded' as never),
      session: 'open',
      offline: false,
      dropped: false,
      error: 'deadline_exceeded'
    },
    {
      name: 'the stream ends on a copy that holds another stream',
      fail: async (h) => h.attachments.get(h.node)!.error('conflict' as never),
      session: 'open',
      offline: false,
      dropped: true,
      error: 'conflict'
    },
    {
      name: 'the stream ends with the session gone',
      fail: async (h) => h.attachments.get(h.node)!.error('peer_offline' as never),
      session: 'closed',
      offline: true,
      dropped: false,
      error: 'peer_offline'
    },
    ...(
      [
        [new NetError('conflict'), false, true],
        [new NetError('snapshot_required'), false, true],
        [new DomainRpcError('deadline_exceeded', 'slow'), false, false],
        // Its status says it is online: the words of one failed call do not mark its rows offline.
        [new DomainRpcError('computer_offline', 'gone'), false, false]
      ] as const
    ).map(([error, offline, dropped]) => ({
      name: `opening it again fails with ${error.code}`,
      fail: async (h: ReturnType<typeof harness>) => {
        h.attachments.get(h.node)!.error('cancelled' as never)
        h.hub.attach.mockRejectedValueOnce(error)
        h.now.at += 10 * 60_000
        await h.lists.reconcile()
      },
      session: 'open' as const,
      offline,
      dropped,
      error: error.code
    })),
    {
      name: 'opening it again fails while its status says offline',
      fail: async (h: ReturnType<typeof harness>) => {
        h.attachments.get(h.node)!.error('cancelled' as never)
        h.hub.attach.mockRejectedValueOnce(new DomainRpcError('computer_offline', 'gone'))
        h.online.delete(h.node)
        h.now.at += 10 * 60_000
        await h.lists.reconcile()
      },
      session: 'open' as const,
      offline: true,
      dropped: false,
      error: 'cancelled'
    }
  ]
  it.each(cases)('$name (session $session)', async ({ fail, session, offline, dropped, error }) => {
    const h = harness()
    await h.feed(
      snapshot([{ id: 'a', updatedAt: iso(1) }], {
        projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }],
        status: { a: { state: 'processing' } }
      })
    )
    expect(h.lists.activity()).toEqual({ [h.q('a')]: 'processing' })
    if (session === 'closed') h.online.delete(h.node)
    await fail(h)
    // Online or not, what its threads do is not known while their lists cannot be read.
    expect(h.lists.activity()).toEqual({})
    expect(h.lists.threads().map((row) => row.offline)).toEqual([offline || undefined])
    expect(h.lists.projects().map((row) => row.offline)).toEqual([offline || undefined])
    expect(h.hub.dropCopy).toHaveBeenCalledTimes(dropped ? 1 : 0)
    expect(h.lists.lastError(h.node)).toBe(error)
  })

  it('drops the copy once per run of failures, then waits longer each time, and says the failure once', async () => {
    const h = harness()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    cleanups.push(() => warn.mockRestore())
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(1) }]))
    // The stream ends on a record of the copy that does not check, before it caught up.
    h.attachments.get(h.node)!.error('bad_signature' as never)
    await vi.waitFor(() => expect(h.hub.dropCopy).toHaveBeenCalledTimes(1))
    expect(h.hub.dropCopy.mock.calls[0]![0]).toEqual({ nodeId: h.node, entityId: 'mousse:lists' })
    // A drop is followed by a wait, not by an attach at once.
    await h.lists.reconcile()
    expect(h.hub.attach).toHaveBeenCalledTimes(1)
    h.now.at += 5_000
    await h.lists.reconcile()
    expect(h.hub.attach).toHaveBeenCalledTimes(2)
    // Attached again, it fails the same way before catching up: no second drop, and a longer wait.
    h.attachments.get(h.node)!.error('bad_signature' as never)
    expect(h.hub.dropCopy).toHaveBeenCalledTimes(1)
    h.now.at += 5_000
    await h.lists.reconcile()
    expect(h.hub.attach).toHaveBeenCalledTimes(2)
    h.now.at += 5_000
    await h.lists.reconcile()
    expect(h.hub.attach).toHaveBeenCalledTimes(3)
    // Caught up but ended again soon after: still the same run of failures.
    h.attachments.get(h.node)!.catchUp!(true)
    h.now.at += 1_000
    h.attachments.get(h.node)!.error('bad_signature' as never)
    expect(h.hub.dropCopy).toHaveBeenCalledTimes(1)
    const said = (code: string) =>
      warn.mock.calls.filter(
        ([message, details]) =>
          message === '[lists] cannot read the lists of a computer' &&
          (details as { node?: string; code?: string }).node === h.node &&
          (details as { code?: string }).code === code
      ).length
    // Once for the failures before it caught up, once for the one after.
    expect(said('bad_signature')).toBe(2)
    // Once it stayed up a while after catching up, a failure starts a new run: the copy may go again.
    h.now.at += 10 * 60_000
    await h.lists.reconcile()
    expect(h.hub.attach).toHaveBeenCalledTimes(4)
    h.attachments.get(h.node)!.catchUp!(true)
    expect(h.lists.lastError(h.node)).toBeUndefined()
    expect(h.lists.threads().map((row) => row.offline)).toEqual([undefined])
    h.now.at += 2 * 60_000
    h.attachments.get(h.node)!.error('bad_signature' as never)
    await vi.waitFor(() => expect(h.hub.dropCopy).toHaveBeenCalledTimes(2))
  })
})

describe('a computer that is out of reach', () => {
  it('keeps its rows in place with an offline mark, and shows them again after a restart', async () => {
    const h = harness()
    h.state.threads = [local('l1', 0, 50)]
    await h.feed(
      snapshot(
        [
          { id: 'a', updatedAt: iso(20) },
          { id: 'b', updatedAt: iso(10) }
        ],
        { projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }] }
      )
    )
    const order = Object.fromEntries(h.lists.threads().map((row) => [row.id, row.order]))
    h.online.delete(h.node)
    h.lists.nodeOffline(h.node)
    expect(h.lists.threads().map((row) => [row.id, row.order, row.offline])).toEqual(
      expect.arrayContaining([
        [h.q('a'), order[h.q('a')], true],
        [h.q('b'), order[h.q('b')], true]
      ])
    )
    expect(h.lists.projects()[0]).toMatchObject({ offline: true })
    // The last lists were written to disk once they settled.
    await vi.waitFor(() => expect(h.restartSnapshots()).toBe(1), { timeout: 5000 })
  })

  // A plain thread link: which computer lists its id. Rows: two computers with the same id, one offline, one refusing.
  it('a thread found by its id there: one offline still names it from its last list, one that refuses this one does not', async () => {
    const desk = { node: newId('node'), name: 'Desktop' }
    const h = harness({ computers: [{ node: newId('node'), name: 'Laptop' }, desk] })
    await h.feed(snapshot([{ id: 'same', updatedAt: iso(2) }]))
    await h.feed(snapshot([{ id: 'same', updatedAt: iso(1) }]), desk.node)
    const both = [h.q('same'), h.q('same', desk.node)].sort()
    expect(h.lists.locate('same').sort()).toEqual(both)
    h.online.delete(h.node)
    h.lists.nodeOffline(h.node)
    expect(h.lists.locate('same').sort()).toEqual(both)
    // The desktop refuses this one: its row stays, shown as not shared, and no longer names the thread.
    h.attachments.get(desk.node)!.error('forbidden' as never)
    expect(h.lists.threads().find((row) => row.id === h.q('same', desk.node))).toMatchObject({ notShared: true })
    expect(h.lists.locate('same')).toEqual([h.q('same')])
    // A qualified id names its computer already, and a thread nobody lists names none.
    expect(h.lists.locate(h.q('same'))).toEqual([])
    expect(h.lists.locate('nobody')).toEqual([])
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

  it('is read from disk at start, so its threads are listed before it connects', async () => {
    const h = harness()
    await h.feed(
      snapshot([
        { id: 'a', updatedAt: iso(20) },
        { id: 'b', updatedAt: iso(10) }
      ])
    )
    await vi.waitFor(() => expect(h.restartSnapshots()).toBe(1), { timeout: 5000 })
    h.online.delete(h.node)
    const lists = h.restart()
    await lists.reconcile()
    expect(
      lists
        .threads()
        .map((row) => row.id)
        .sort()
    ).toEqual([h.q('a'), h.q('b')])
    expect(lists.threads().every((row) => row.offline === true)).toBe(true)
    // A computer that was never reached says nothing about what its threads are doing.
    expect(lists.activity()).toEqual({})
    expect(h.hub.attach).toHaveBeenCalledTimes(1)
  })

  it('keeps the places of a long list and a copy larger than a transaction may hold, within 2 MiB', async () => {
    const h = harness()
    const long = 'x'.repeat(1_000)
    const many = Array.from({ length: 1_300 }, (_, n) => ({
      id: `t${n}`,
      name: `${long}${n}`,
      // Older threads are archived; the others are updated a second apart.
      updatedAt: iso(n),
      ...(n >= 1_000 ? { archivedAt: iso(n - 2_000) } : {})
    }))
    await h.feed(snapshot(many))
    expect(h.lists.threads()).toHaveLength(1_300)
    const before = Object.fromEntries(h.lists.threads().map((row) => [row.id, row.order]))
    const lists = h.restart()
    // The places of all of them were written (a transaction takes 500 rows), and the copy, over 1 MiB, was too.
    expect(h.restartSnapshots()).toBe(1)
    await lists.reconcile()
    expect(lists.threads()).toHaveLength(1_300)
    for (const row of lists.threads()) expect(row.order).toBe(before[row.id])
  }, 30_000)

  it('cuts the copy to the size kept: archived threads go first, then the oldest, with their subagents', () => {
    const row = (n: number, extra: Record<string, unknown> = {}) => ({
      id: `t${n}`,
      updatedAt: iso(n),
      name: 'n'.repeat(200),
      ...extra
    })
    const snapshot = {
      kind: 'mousse.lists',
      threads: [
        row(1, { archivedAt: iso(-50) }),
        // As a computer that runs an older Mousse names the archive time.
        row(2, { settledAt: iso(-10) }),
        row(3),
        row(4),
        row(5),
        row(6, { lineage: { parentThreadId: 't1' } }),
        row(7, { lineage: { parentThreadId: 't5' } })
      ],
      status: { t1: { state: 'completed' }, t5: { state: 'processing' } }
    }
    expect(fitSnapshot(snapshot, 1_000_000)).toBe(snapshot)
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    const cut = fitSnapshot(snapshot, size(snapshot) - 1)
    // The oldest archived thread and its subagent are the first to go.
    expect(cut.threads.map((thread) => thread.id)).toEqual(['t2', 't3', 't4', 't5', 't7'])
    expect(Object.keys(cut.status)).toEqual(['t5'])
    const tight = fitSnapshot(snapshot, size(snapshot) * 0.55)
    expect(size(tight)).toBeLessThanOrEqual(size(snapshot) * 0.55)
    const ids = tight.threads.map((thread) => thread.id)
    // Unarchived threads outlast archived ones, and the newest outlast the oldest.
    expect(ids).not.toContain('t1')
    expect(ids).not.toContain('t2')
    expect(ids).toContain('t5')
    // A subagent never outlives its parent.
    for (const thread of tight.threads)
      if (thread.lineage) expect(ids).toContain(thread.lineage.parentThreadId)
  })

  it('is forgotten with its rows when it is removed from the user’s computers', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(20) }]))
    h.computers.splice(0)
    await h.lists.reconcile()
    expect(h.lists.threads()).toEqual([])
    expect(h.attachments.get(h.node)!.close).toHaveBeenCalled()
  })

  it('reads an older computer through the API a phone uses', async () => {
    const h = harness()
    h.client.openStream.mockRejectedValueOnce(
      new DomainRpcError('computer_outdated', 'Update Mousse')
    )
    h.hub.threads.mockResolvedValueOnce({
      threads: [{ id: 'old1', name: 'Old', createdAt: iso(0), updatedAt: iso(4), order: 0 }]
    } as never)
    h.hub.attach.mockRejectedValueOnce(new DomainRpcError('computer_outdated', 'Update Mousse'))
    await h.lists.reconcile()
    await vi.waitFor(() => expect(h.lists.threads().map((row) => row.id)).toEqual([h.q('old1')]))
    expect(h.lists.state()[0]).toMatchObject({ mode: 'read', live: true })
  })

  it('streams its lists again once it reconnects after an upgrade', async () => {
    const h = harness()
    h.hub.attach.mockRejectedValueOnce(new DomainRpcError('computer_outdated', 'Update Mousse'))
    await h.lists.reconcile()
    await vi.waitFor(() => expect(h.lists.state()[0]).toMatchObject({ mode: 'read' }))
    // It goes away, is upgraded, and comes back: the stream opens now.
    h.online.delete(h.node)
    h.lists.nodeOffline(h.node)
    h.online.add(h.node)
    h.lists.nodeOnline(h.node)
    await vi.waitFor(() => expect(h.lists.state()[0]).toMatchObject({ mode: 'stream' }))
    expect(h.hub.attach).toHaveBeenCalledTimes(2)
  })

  it('stays on reads when it reconnects still outdated', async () => {
    const h = harness()
    h.hub.attach.mockRejectedValue(new DomainRpcError('computer_outdated', 'Update Mousse'))
    await h.lists.reconcile()
    await vi.waitFor(() => expect(h.lists.state()[0]).toMatchObject({ mode: 'read' }))
    h.lists.nodeOnline(h.node)
    await vi.waitFor(() => expect(h.hub.attach).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(h.lists.state()[0]).toMatchObject({ mode: 'read' }))
  })
})

describe('search across computers', () => {
  const second = (): { node: NodeId; name: string } => ({ node: newId('node'), name: 'Desktop' })

  it('name a computer that was not searched, and keep the matches of the others', async () => {
    const offline = second(),
      slow = second(),
      broken = second()
    const h = harness({
      computers: [{ node: newId('node'), name: 'Laptop' }, offline, slow, broken],
      deadline: 80
    })
    h.online.delete(offline.node)
    h.client.call.mockImplementation(async (node: NodeId) => {
      if (node === slow.node) return new Promise(() => undefined)
      if (node === broken.node) throw new DomainRpcError('computer_outdated', 'Update Mousse')
      return {
        results: [{ threadId: 'r1', threadName: 'Found', projectId: 'pr1', matchType: 'thread' }]
      }
    })
    await h.lists.reconcile()
    const found = await h.lists.search('window-1', 'found', 20)
    expect(found.results).toEqual([
      {
        threadId: h.q('r1'),
        threadName: 'Found',
        projectId: h.q('pr1'),
        matchType: 'thread',
        node: h.node
      }
    ])
    expect(found.skipped.map((row) => [row.name, row.reason]).sort()).toEqual([
      ['Desktop', 'offline'],
      ['Desktop', 'slow'],
      ['Desktop', 'unavailable']
    ])
  })

  it('end the older search of a window when it starts a newer one', async () => {
    const h = harness()
    h.client.call.mockImplementation(
      (_node: NodeId, _method: string, params: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const query = (params as { query: string }).query
          if (query === 'second')
            return resolve({
              results: [{ threadId: 'r2', threadName: 'Second', matchType: 'thread' }]
            })
          options?.signal?.addEventListener('abort', () =>
            reject(new DomainRpcError('cancelled', 'cancelled'))
          )
        })
    )
    await h.lists.reconcile()
    const first = h.lists.search('window-1', 'first', 10)
    const newer = await h.lists.search('window-1', 'second', 10)
    expect(await first).toEqual({
      results: [],
      skipped: [{ node: h.node, name: 'Laptop', reason: 'replaced' }]
    })
    expect(newer.results.map((row) => row.threadName)).toEqual(['Second'])
    // Another window's search is its own.
    expect(h.client.call).toHaveBeenCalledTimes(2)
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

  it('keeps the match across a restart while the other computer is out of reach, for the projects this computer still has', async () => {
    const h = harness({ cacheSettleMs: 20 })
    const repo = repository()
    h.state.projects = [{ id: 'mine', name: 'mine', path: repo.path, createdAt: iso(0), order: 0 }]
    h.client.call.mockImplementation(async (_node: NodeId, method: string) =>
      method === 'projects.match' ? { projectId: 'rp' } : {}
    )
    await h.feed(
      snapshot([{ id: 't', projectId: 'rp', updatedAt: iso(1) }], {
        projects: [{ id: 'rp', name: 'rp', path: '/x', order: 0 }]
      })
    )
    await vi.waitFor(() => expect(h.lists.projects()[0]?.sameAs).toBe('mine'), { timeout: 20_000 })
    // The match is written with the copy of the lists; it holds project ids only.
    await vi.waitFor(
      () => {
        const [copy] = h.store.snapshots()
        expect(copy && JSON.parse(copy.snapshot).matches).toEqual({
          sameAs: [[h.q('rp'), 'mine']],
          similar: []
        })
      },
      { timeout: 5000 }
    )
    h.online.delete(h.node)
    h.client.call.mockClear()
    const lists = h.restart()
    await lists.reconcile()
    // Without the other computer: its project is still this computer's project's group, and its row is in it.
    expect(lists.projects()).toMatchObject([{ id: h.q('rp'), sameAs: 'mine', offline: true }])
    expect(
      listedThreadsFor({ connection: { clientType: 'gui' }, mms: { remoteLists: lists } }, [], [], {
        projectId: 'mine'
      }).map((row) => row.id)
    ).toEqual([h.q('t')])
    expect(h.client.call).not.toHaveBeenCalled()

    // A project that was removed here since is not matched from the copy.
    h.state.projects = []
    const again = h.restart()
    await again.reconcile()
    expect(again.projects()[0]).not.toHaveProperty('sameAs')
    expect(again.threads()).toHaveLength(1)
  }, 30_000)

  it('asks the other computer again only after a while, and not for a folder that is not a repository', async () => {
    const h = harness()
    const repo = repository()
    h.state.projects = [
      { id: 'a', name: 'a', path: repo.path, createdAt: iso(0), order: 0 },
      { id: 'plain', name: 'plain', path: folder(), createdAt: iso(0), order: 1 }
    ]
    h.client.call.mockResolvedValue({})
    const rows = snapshot([], { projects: [{ id: 'rp', name: 'rp', path: '/x', order: 0 }] })
    await h.feed(rows)
    await vi.waitFor(() => expect(h.client.call).toHaveBeenCalledTimes(1), { timeout: 20_000 })
    await h.feed(rows)
    await h.feed(
      snapshot([{ id: 't', updatedAt: iso(1) }], {
        projects: [{ id: 'rp', name: 'rp', path: '/x', order: 0 }]
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(h.client.call).toHaveBeenCalledTimes(1)
  }, 30_000)
})

describe('a replaced search on one window', () => {
  it('names the computers a replaced search did not cover', async () => {
    const quiet = { node: newId('node'), name: 'Desktop' }
    const h = harness({ computers: [{ node: newId('node'), name: 'Laptop' }, quiet] })
    h.online.delete(quiet.node)
    h.client.call.mockImplementation(
      (_node: NodeId, _method: string, params: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          if ((params as { query?: string }).query === 'newer') return resolve({ results: [] })
          options?.signal?.addEventListener('abort', () =>
            reject(new DomainRpcError('cancelled', 'x'))
          )
        })
    )
    await h.lists.reconcile()
    const older = h.lists.search('w', 'older', 5)
    await h.lists.search('w', 'newer', 5)
    expect((await older).skipped.map((row) => [row.name, row.reason]).sort()).toEqual([
      ['Desktop', 'replaced'],
      ['Laptop', 'replaced']
    ])
  })
})

describe('which devices are computers', () => {
  it('lists a device whose kind is computer, or whose delegation holds Works on threads; never a phone', () => {
    expect(isListedComputer('computer', [])).toBe(true)
    expect(isListedComputer(undefined, ['read', 'chat', 'write', 'settings'])).toBe(true)
    expect(isListedComputer(undefined, ['read', 'chat', 'write'])).toBe(false)
    expect(isListedComputer('phone', ['read', 'chat', 'write', 'settings'])).toBe(false)
    expect(isListedComputer('phone', [])).toBe(false)
  })

  it('forgets no computer when the roster cannot be read', async () => {
    const h = harness()
    await h.feed(snapshot([{ id: 'a', updatedAt: iso(1) }]))
    h.roster.list = undefined
    await h.lists.reconcile()
    expect(h.lists.threads()).toHaveLength(1)
    expect(h.attachments.get(h.node)!.close).not.toHaveBeenCalled()
  })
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

describe('a subagent and the notification rule', () => {
  it('notifies for a question under the default rule when the thread it works for qualifies', async () => {
    const h = harness()
    const child = (id: string, parent: string) => ({
      id,
      updatedAt: iso(1),
      lineage: { parentThreadId: parent, rootThreadId: parent, relationship: 'subagent' }
    })
    const rows = [
      { id: 'mine', updatedAt: iso(5), startedFrom: { node: h.self } },
      child('mine-child', 'mine'),
      { id: 'theirs', updatedAt: iso(4) },
      child('theirs-child', 'theirs')
    ]
    const say = (state: string) => ({ 'mine-child': { state }, 'theirs-child': { state } })
    await h.feed(snapshot(rows, { status: say('processing') }))
    const from = h.events.length
    await h.feed(snapshot(rows, { status: say('awaiting_input') }))
    const told = h.ofType('activity', from).map((event) => event.threadId)
    expect(told).toEqual([h.q('mine-child')])
  })
})

describe('where this computer’s own threads go in a group that holds rows of others', () => {
  it('knows the first row of the group, among every computer’s rows of its project', async () => {
    const h = harness()
    await h.feed(
      snapshot(
        [
          { id: 'a', updatedAt: iso(9) },
          { id: 'b', updatedAt: iso(3), projectId: 'p' }
        ],
        { projects: [{ id: 'p', name: 'P', path: '/p', order: 0 }] }
      )
    )
    const first = Math.min(
      ...h.lists
        .threads()
        .filter((row) => !row.projectId)
        .map((row) => row.order)
    )
    expect(h.lists.frontFloor(undefined)).toBe(first)
    expect(h.lists.frontFloor(h.q('p'))).toBe(
      h.lists.threads().find((row) => row.id === h.q('b'))!.order
    )
    expect(h.lists.frontFloor('nothing')).toBeUndefined()
    h.state.enabled = false
    expect(h.lists.frontFloor(undefined)).toBeUndefined()
  })
})

describe('how projects are matched', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8'
    }).trim()
  const folder = (): string => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), 'merged-match-')))
    cleanups.push(() =>
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    )
    return path
  }
  const repository = (remote?: string): { path: string; root: string } => {
    const path = folder()
    git(path, 'init', '-q')
    git(path, 'commit', '-q', '--allow-empty', '-m', `root ${Math.random()}`)
    if (remote) git(path, 'remote', 'add', 'origin', remote)
    return { path, root: git(path, 'rev-list', '--max-parents=0', 'HEAD') }
  }
  const remoteProject = [{ id: 'rp', name: 'R', path: '/r', order: 0 }]

  it('places threads of each same-origin checkout together from their first list, with their own project ids', async () => {
    const h = harness()
    const origin = 'https://github.com/acme/app.git'
    const repositoryOrigin = originFingerprint(origin)!
    const first = repository(origin)
    const second = repository('git@github.com:ACME/App.git')
    h.state.projects = [
      { id: 'one', name: 'one', path: first.path, createdAt: iso(0), order: 0 },
      { id: 'two', name: 'two', path: second.path, createdAt: iso(0), order: 1 }
    ]
    await refreshProjectOrigins(h.state.projects)
    h.state.threads = [local('newer', 0, 50, { projectId: 'one' }), local('older', 1, 10, { projectId: 'two' })]
    const projects = [
      { id: 'r1', path: '/r1', repositoryOrigin },
      { id: 'r2', path: '/r2', repositoryOrigin },
      { id: 'fork', path: '/fork', repositoryOrigin: originFingerprint('https://github.com/fork/app.git')! }
    ]
    await h.feed(snapshot([
      { id: 't1', projectId: 'r1', updatedAt: iso(40) },
      { id: 't2', projectId: 'r2', updatedAt: iso(20) },
      { id: 'ft', projectId: 'fork', updatedAt: iso(19) }
    ], { projects }))
    expect(h.lists.projectLists()).toMatchObject([{ node: h.node, kind: 'ready' }])
    expect(h.client.call.mock.calls.filter(([, method]) => method === 'projects.match')).toHaveLength(0)
    const rows = h.lists.threads({ projectId: 'one' })
    expect(rows.map(({ projectId }) => projectId)).toEqual([h.q('r1'), h.q('r2')])
    expect(rows[0]!.order).toBeGreaterThan(0)
    expect(rows[1]!.order).toBeGreaterThan(rows[0]!.order)
    expect(rows[1]!.order).toBeLessThan(1)
    expect(h.lists.threads({ projectId: h.q('r2') }).map(({ id }) => id)).toEqual([h.q('t2')])
  }, 30_000)

  it('rechecks a cached legacy miss when a checkout arrives, even before the cache expires', async () => {
    const h = harness()
    const repo = repository('https://github.com/acme/app.git')
    h.state.projects = [{ id: 'mine', name: 'mine', path: repo.path, createdAt: iso(0), order: 0 }]
    await refreshProjectOrigins(h.state.projects)
    await h.feed(snapshot([], { projects: remoteProject }))
    await vi.waitFor(() => expect(h.lists.projectLists()[0]?.kind).toBe('ready'), { timeout: 20_000 })
    expect(h.client.call).toHaveBeenCalledTimes(1)
    await h.feed(snapshot([], { projects: [{ ...remoteProject[0]!, name: 'rename only' }] }))
    h.client.call.mockResolvedValue({ projectId: 'new' })
    await h.feed(snapshot([], { projects: [...remoteProject, { id: 'new', path: '/checkout' }] }))
    await vi.waitFor(() => expect(h.lists.projects().find(({ id }) => id === h.q('new'))?.sameAs).toBe('mine'), { timeout: 20_000 })
    expect(h.client.call).toHaveBeenCalledTimes(2)
  }, 30_000)

  it('keeps a weak match (the root commit alone) apart from sameAs', async () => {
    const h = harness()
    const repo = repository()
    h.state.projects = [{ id: 'mine', name: 'm', path: repo.path, createdAt: iso(0), order: 0 }]
    h.client.call.mockResolvedValue({ projectId: 'rp', weak: true })
    await h.feed(snapshot([], { projects: remoteProject }))
    await vi.waitFor(() => expect(h.lists.projects()[0]?.similarTo).toBe('mine'), {
      timeout: 20_000
    })
    expect(h.lists.projects()[0]).not.toHaveProperty('sameAs')
    // Rows of a project that is only similar do not sort with this computer's project.
    await h.feed(
      snapshot([{ id: 't', projectId: 'rp', updatedAt: iso(1) }], { projects: remoteProject })
    )
    expect(h.lists.threads({ projectId: 'mine' })).toEqual([])
  }, 30_000)

  it('asks again only for a repository it has not asked about, and a minute after a failure', async () => {
    const h = harness()
    const one = repository(),
      two = repository()
    h.state.projects = [{ id: 'a', name: 'a', path: one.path, createdAt: iso(0), order: 0 }]
    h.client.call.mockRejectedValueOnce(new DomainRpcError('deadline_exceeded', 'slow'))
    const rows = snapshot([], { projects: remoteProject })
    await h.feed(rows)
    await vi.waitFor(() => expect(h.client.call).toHaveBeenCalledTimes(1), { timeout: 20_000 })
    // The failure is not retried by every snapshot that follows.
    for (let n = 0; n < 3; n++)
      await h.feed(snapshot([{ id: `t${n}`, updatedAt: iso(n) }], { projects: remoteProject }))
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(h.client.call).toHaveBeenCalledTimes(1)
    h.now.at += 61_000
    h.client.call.mockResolvedValue({ projectId: 'rp' })
    await h.feed(snapshot([{ id: 'late', updatedAt: iso(9) }], { projects: remoteProject }))
    await vi.waitFor(() => expect(h.lists.projects()[0]?.sameAs).toBe('a'), { timeout: 20_000 })
    const calls = h.client.call.mock.calls.length
    // A rename or a pin of a project changes no repository: nothing is asked.
    h.state.projects = [{ ...h.state.projects[0]!, name: 'renamed', pinnedAt: iso(1) }]
    ;(h.lists as unknown as { localProjectsChanged(): void }).localProjectsChanged()
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    expect(h.client.call).toHaveBeenCalledTimes(calls)
    // A project of a repository not asked about before is asked about, and only that one.
    h.state.projects = [
      ...h.state.projects,
      { id: 'b', name: 'b', path: two.path, createdAt: iso(0), order: 1 }
    ]
    ;(h.lists as unknown as { localProjectsChanged(): void }).localProjectsChanged()
    await vi.waitFor(() => expect(h.client.call).toHaveBeenCalledTimes(calls + 1), {
      timeout: 20_000
    })
  }, 60_000)

  it('keeps the matches it got when another one fails, asks again for the failed one, and keeps them out of reach', async () => {
    const h = harness({ cacheSettleMs: 20 })
    const one = repository(),
      two = repository()
    h.state.projects = [
      { id: 'a', name: 'a', path: one.path, createdAt: iso(0), order: 0 },
      { id: 'b', name: 'b', path: two.path, createdAt: iso(0), order: 1 }
    ]
    const answers: Record<string, string> = { [one.root]: 'ra', [two.root]: 'rb' }
    let twoFails = true
    h.client.call.mockImplementation(async (_node: NodeId, method: string, params: unknown) => {
      if (method !== 'projects.match') return {}
      const roots = (params as { roots: string[] }).roots
      if (twoFails && roots.includes(two.root)) throw new DomainRpcError('deadline_exceeded', 'slow')
      const projectId = roots.map((root) => answers[root]).find(Boolean)
      return projectId ? { projectId } : {}
    })
    const projects = [
      { id: 'ra', name: 'a', path: '/a', order: 0 },
      { id: 'rb', name: 'b', path: '/b', order: 1 }
    ]
    const sameAs = (lists = h.lists) =>
      Object.fromEntries(lists.projects().map((project) => [project.id, project.sameAs]))
    await h.feed(snapshot([{ id: 't', projectId: 'ra', updatedAt: iso(1) }], { projects }))
    // The answer that came is used, and written with the copy on disk, though the other call failed.
    await vi.waitFor(() => expect(sameAs()[h.q('ra')]).toBe('a'), { timeout: 20_000 })
    expect(sameAs()[h.q('rb')]).toBeUndefined()
    await vi.waitFor(
      () => {
        const [copy] = h.store.snapshots()
        expect(copy && JSON.parse(copy.snapshot).matches.sameAs).toEqual([[h.q('ra'), 'a']])
      },
      { timeout: 5000 }
    )
    // A minute later the failed one is asked again, and only that one.
    twoFails = false
    h.client.call.mockClear()
    h.now.at += 61_000
    await h.feed(snapshot([{ id: 't', projectId: 'ra', updatedAt: iso(2) }], { projects }))
    await vi.waitFor(() => expect(sameAs()[h.q('rb')]).toBe('b'), { timeout: 20_000 })
    expect(sameAs()[h.q('ra')]).toBe('a')
    const asked = h.client.call.mock.calls.filter((call) => call[1] === 'projects.match')
    expect(asked.map((call) => (call[2] as { roots: string[] }).roots)).toEqual([[two.root]])
    // Out of reach after a restart, both projects stay in this computer's groups.
    await vi.waitFor(
      () => {
        const [copy] = h.store.snapshots()
        expect(copy && JSON.parse(copy.snapshot).matches.sameAs).toHaveLength(2)
      },
      { timeout: 5000 }
    )
    h.online.delete(h.node)
    const lists = h.restart()
    await lists.reconcile()
    expect(sameAs(lists)).toEqual({ [h.q('ra')]: 'a', [h.q('rb')]: 'b' })
    expect(lists.projects().every((project) => project.offline)).toBe(true)
  }, 60_000)

  it('sorts rows with this computer’s project once its match is known, unless a person moved them', async () => {
    const h = harness()
    const repo = repository()
    h.state.projects = [{ id: 'mine', name: 'm', path: repo.path, createdAt: iso(0), order: 0 }]
    h.state.threads = [
      local('l1', 0, 50, { projectId: 'mine' }),
      local('l2', 1, 10, { projectId: 'mine' })
    ]
    // The match takes a moment: the rows are placed before it arrives.
    let answer!: () => void
    h.client.call.mockImplementation(
      () => new Promise((resolve) => (answer = () => resolve({ projectId: 'rp' })))
    )
    await h.feed(
      snapshot(
        [
          { id: 'seeded', projectId: 'rp', updatedAt: iso(30) },
          { id: 'moved', projectId: 'rp', updatedAt: iso(31) }
        ],
        { projects: remoteProject }
      )
    )
    // A person sends in "moved" before the match is known: it goes to the front of its group and stays.
    h.lists.noteSent(h.q('moved'))
    const movedAt = h.lists.threads().find((row) => row.id === h.q('moved'))!.order
    await vi.waitFor(() => expect(typeof answer).toBe('function'), { timeout: 20_000 })
    answer()
    await vi.waitFor(() => expect(h.lists.projects()[0]?.sameAs).toBe('mine'), { timeout: 20_000 })
    const order = (id: string) => h.lists.threads().find((row) => row.id === h.q(id))!.order
    // "seeded" was re-placed among the local rows by its update time: between l1 (50) and l2 (10).
    expect(order('seeded')).toBeGreaterThan(0)
    expect(order('seeded')).toBeLessThan(1)
    expect(order('moved')).toBe(movedAt)
    // The places were kept.
    expect(h.store.positions(h.node).get('seeded')).toBe(order('seeded'))
  }, 30_000)
})

// A bot here that starts a thread on another computer (`thread_create` with `computer`): the row names the bot, so its
// "See all" and the Bots filter count it, and each change of its status there makes the bot read its threads again.
describe('a thread a bot here started there', () => {
  const bots = (h: { self: NodeId }) => ({
    agent: (thread: string, more: Record<string, unknown> = {}) => ({ node: h.self, agent: { thread, title: 'Mousseroni', mode: 'auto', ...more } })
  })

  it('names the bot only on a row a bot thread of this computer started, never on its subagent or another computer\'s', async () => {
    const changed: string[][] = []
    const self = newId('node')
    const h = harness({
      self,
      botOf: (thread) => (thread === 'bot-chat' ? { botId: 'b1', name: 'Mousseroni' } : undefined),
      botRowsChanged: (launchers) => changed.push([...launchers])
    })
    const from = bots(h)
    await h.feed(snapshot([
      { id: 'bots', updatedAt: iso(4), startedFrom: from.agent('bot-chat') },
      { id: 'agents', updatedAt: iso(3), startedFrom: from.agent('plain-thread') },
      { id: 'subagent', updatedAt: iso(2), startedFrom: from.agent('bot-chat', { subagent: true }) },
      { id: 'elsewhere', updatedAt: iso(1), startedFrom: { node: newId('node'), agent: { thread: 'bot-chat', title: 'x', mode: 'auto' } } }
    ], { status: { bots: { state: 'processing' } } }))
    const named = Object.fromEntries(h.lists.threads().map((row) => [row.id, row.startedByBot?.botId]))
    expect(named).toEqual({ [h.q('bots')]: 'b1', [h.q('agents')]: undefined, [h.q('subagent')]: undefined, [h.q('elsewhere')]: undefined })
    // The row names this computer as the bot's: a row of another computer that names none names that computer's bot.
    expect(h.lists.threads().find((row) => row.id === h.q('bots'))!.startedByBot!.node).toBe(self)
    expect(changed.flat()).toContain('bot-chat')
    // The bot's list shows it, working there, beside its threads here; only its own row, never the plain agent's.
    expect(launchedHereAndThere([], h.lists, new Set(['bot-chat']))).toMatchObject([{ threadId: h.q('bots'), status: 'running', project: 'on Laptop' }])

    // Its status there changes: the bot hears of it; another row's change does not reach it.
    changed.length = 0
    await h.feed(snapshot([
      { id: 'bots', updatedAt: iso(4), startedFrom: from.agent('bot-chat') },
      { id: 'agents', updatedAt: iso(3), startedFrom: from.agent('plain-thread') }
    ], { status: { bots: { state: 'completed' }, agents: { state: 'processing' } } }))
    expect(changed).toEqual([['bot-chat']])

    // The computer goes offline: what its rows do is no longer known, and the bot hears of that too.
    changed.length = 0
    h.online.delete(h.node)
    h.lists.nodeOffline(h.node)
    expect(changed).toEqual([['bot-chat']])
    expect(launchedHereAndThere([], h.lists, new Set(['bot-chat']))).toMatchObject([{ threadId: h.q('bots'), status: 'idle' }])

    // Renamed in view (its stream says so before the lists do): the bot hears of it at once.
    changed.length = 0
    h.lists.applyMetadata(h.node, { id: 'bots', name: 'Renamed', createdAt: iso(0), updatedAt: iso(5), startedFrom: from.agent('bot-chat') })
    expect(changed).toEqual([['bot-chat']])
    expect(launchedHereAndThere([], h.lists, new Set(['bot-chat']))[0]?.title).toBe('Renamed')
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
      platform: { chats: { snapshot: () => ({ chats: [] }), onChange: () => () => undefined } },
      // The reader may not see `hiddenBot` (its Devices leave it out).
      botReach: { hiddenFor: () => (botId: string) => botId === hiddenBot }
    } as never, undefined, options).snapshot()
  const filterContext = { groupOf: (id: string) => id, projectName: () => undefined, botName: () => undefined }
  const shows = (row: Thread | undefined, show: 'mine' | 'bots' | 'all') =>
    Boolean(row) && threadInFilter(row!, { query: '', show, projectId: null, botId: null, computerIds: [], archived: false }, filterContext)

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

  it('lists in the launcher\'s Started threads what its agent started, on A itself and on a third computer B', async () => {
    const a = newId('node'), b = newId('node')
    const h = harness({ computers: [{ node: a, name: 'A' }, { node: b, name: 'B' }] })
    await h.feed(listsOfA([
      thread('launcher'),
      thread('here', { createdByThreadId: 'launcher', hidden: true, updatedAt: iso(3) }),
      thread('other')
    ], { private: true, reader: h.self }), a)
    // B runs a thread A's agent started there: B names the agent's thread by A's id for it.
    await h.feed(snapshot([
      { id: 'there', updatedAt: iso(2), hidden: true, startedFrom: { node: a, agent: { thread: 'launcher', title: 'launcher', mode: 'auto' } } },
      { id: 'not-from-a', updatedAt: iso(1), startedFrom: { node: newId('node'), agent: { thread: 'launcher', title: 'x', mode: 'auto' } } }
    ]), b)
    expect(launchedThreadsOf(h.lists.threads(), h.q('launcher', a)).map((entry) => entry.id)).toEqual([h.q('here', a), h.q('there', b)])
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

  it('keeps what a stand-in, a helper\'s mirror and the Automation manager are, and opens a stand-in\'s thread on the computer that runs it', async () => {
    const b = newId('node')
    const native = { runtime: 'claude', instanceId: 'i', sessionEpoch: 'e', agentId: 'ag', hostRunId: 'r', state: 'running' }
    const threads = [
      thread('parent'),
      thread('stand-in', { lineage: { parentThreadId: 'parent', rootThreadId: 'parent', relationship: 'subagent' }, runsOn: { node: b, computerName: 'Desk', ref: qualifyId(b, 'real') } } as Partial<Thread>),
      thread('helper', { lineage: { parentThreadId: 'parent', rootThreadId: 'parent', relationship: 'native' }, native } as Partial<Thread>),
      thread('manager', { automationManager: true })
    ]
    const c = harness()
    await c.feed(listsOfA(threads, { private: true, reader: c.self }))
    const rowOn = (h: typeof c, id: string) => h.lists.threads().find((entry) => entry.id === h.q(id))
    expect(rowOn(c, 'stand-in')!.runsOn).toEqual({ node: b, computerName: 'Desk', ref: qualifyId(b, 'real') })
    expect(rowOn(c, 'helper')!.native).toEqual(native)
    expect(visibleThreads(c.lists.threads()).map((entry) => entry.id)).toEqual([c.q('parent')])
    // On B, which runs the subagent, its thread is B's own.
    const onB = harness({ self: b })
    await onB.feed(listsOfA(threads, { private: true, reader: b }))
    expect(rowOn(onB, 'stand-in')!.runsOn).toEqual({ node: b, computerName: 'Desk', ref: 'real' })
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

  it('is loading until the computer answers and its projects are matched, then ready; each change reaches the windows with the rows', async () => {
    const h = harness()
    await h.lists.reconcile()
    expect(stateOf(h)).toMatchObject({ kind: 'loading' })
    const before = stateOf(h)!.revision
    await h.feed(snapshot([], { projects }))
    await vi.waitFor(() => expect(stateOf(h)).toMatchObject({ kind: 'ready', live: true }))
    expect(stateOf(h)!.revision).toBeGreaterThan(before)
    const window = pushed(h)
    expect(window.projects.map((project) => project.id)).toEqual([h.q('rp')])
    expect(window.computers).toEqual([expect.objectContaining({ node: h.node, kind: 'ready' })])
  })

  it('a computer that answers with no projects is ready, not loading', async () => {
    const h = harness()
    await h.feed(snapshot([]))
    expect(stateOf(h)).toMatchObject({ kind: 'ready', live: true })
  })

  it('a read that fails with nothing held is failed with its code; Retry reads again at once, not after the wait between tries', async () => {
    const h = harness()
    h.hub.attach.mockRejectedValueOnce(new NetError('deadline_exceeded'))
    await h.lists.reconcile()
    expect(stateOf(h)).toMatchObject({ kind: 'failed', failure: 'error', code: 'deadline_exceeded' })
    expect(pushed(h).computers).toEqual([expect.objectContaining({ kind: 'failed', code: 'deadline_exceeded' })])
    // The wait between tries has not run out: a reconcile does not read again, Retry does.
    await h.lists.reconcile()
    expect(h.hub.attach).toHaveBeenCalledTimes(1)
    expect(await h.lists.retry(h.node)).toMatchObject({ kind: 'loading' })
    expect(h.hub.attach).toHaveBeenCalledTimes(2)
    h.attachments.get(h.node)!.update({ kind: 'snapshot', value: snapshot([], { projects }) })
    await vi.waitFor(() => expect(stateOf(h)).toMatchObject({ kind: 'ready', live: true }))
  })

  it('the copy kept from an earlier answer is ready but not live while the computer is out of reach', async () => {
    const h = harness({ cacheSettleMs: 20 })
    await h.feed(snapshot([], { projects }))
    await vi.waitFor(() => expect(h.store.snapshots()).toHaveLength(1), { timeout: 5000 })
    h.online.delete(h.node)
    const lists = h.restart()
    await lists.reconcile()
    expect(lists.projectLists()).toEqual([expect.objectContaining({ node: h.node, kind: 'ready', live: false })])
  })

  it('a computer that refuses this one is failed as denied, and one cut off for its version as update', async () => {
    const h = harness()
    await h.feed(snapshot([], { projects }))
    ;(h.attachments.get(h.node)!.error as unknown as (code: string) => void)('forbidden')
    expect(stateOf(h)).toMatchObject({ kind: 'failed', failure: 'denied' })
    h.cut.add(h.node)
    await h.lists.reconcile()
    expect(stateOf(h)).toMatchObject({ kind: 'failed', failure: 'update' })
  })

  it('a refusal drops the Devices revision a computer sent, so a window showing its Devices page clears it', async () => {
    const h = harness()
    await h.lists.reconcile()
    h.attachments.get(h.node)!.update({ kind: 'snapshot', value: { ...snapshot([], { projects }), devices: 'd1' } } as never)
    await vi.waitFor(() => expect(stateOf(h)).toMatchObject({ kind: 'ready', devices: 'd1' }))
    ;(h.attachments.get(h.node)!.error as unknown as (code: string) => void)('forbidden')
    expect(stateOf(h)).toMatchObject({ kind: 'failed', failure: 'denied' })
    expect(stateOf(h)!.devices).toBeUndefined()
  })

  it('lists none while routing is off', async () => {
    const h = harness()
    await h.feed(snapshot([], { projects }))
    h.state.enabled = false
    await h.lists.reconcile()
    expect(h.lists.projectLists()).toEqual([])
  })
})

describe("each computer's model-list revision (stage 8 of #2287)", () => {
  const projects = [{ id: 'rp', name: 'rp', path: '/home/o/rp', order: 0 }]
  const stateOf = (h: ReturnType<typeof harness>) => h.lists.projectLists().find((entry) => entry.node === h.node)
  const send = (h: ReturnType<typeof harness>, models?: string) =>
    h.attachments.get(h.node)!.update({ kind: 'snapshot', value: { ...snapshot([], { projects }), ...(models ? { models } : {}) } })
  const pushed = (h: ReturnType<typeof harness>) => {
    const event = h.ofType('projects.updated').at(-1)!
    return (projectEventFor('gui', event as never, h.lists).data as { computers: Array<{ node: string; models?: string; revision: number }> }).computers
  }

  it('reaches the windows with the project list state, and a new one alone pushes it with a newer revision', async () => {
    const h = harness()
    await h.lists.reconcile()
    send(h, 'r1')
    await vi.waitFor(() => expect(stateOf(h)).toMatchObject({ kind: 'ready', models: 'r1' }))
    const before = stateOf(h)!.revision
    const pushes = h.ofType('projects.updated').length
    // Only the models changed there: the projects are the same.
    send(h, 'r2')
    expect(stateOf(h)).toMatchObject({ models: 'r2' })
    expect(stateOf(h)!.revision).toBeGreaterThan(before)
    expect(h.ofType('projects.updated').length).toBe(pushes + 1)
    expect(pushed(h)).toEqual([expect.objectContaining({ node: h.node, models: 'r2' })])
    // The same snapshot again pushes nothing.
    send(h, 'r2')
    expect(h.ofType('projects.updated').length).toBe(pushes + 1)
  })

  it('is absent for a computer that sends none, and not taken from the copy kept on disk', async () => {
    const h = harness({ cacheSettleMs: 20 })
    await h.lists.reconcile()
    send(h)
    await vi.waitFor(() => expect(stateOf(h)).toMatchObject({ kind: 'ready' }))
    expect(stateOf(h)).not.toHaveProperty('models')
    send(h, 'r1')
    await vi.waitFor(() => expect(h.store.snapshots()).toHaveLength(1), { timeout: 5000 })
    h.online.delete(h.node)
    const lists = h.restart()
    await lists.reconcile()
    expect(lists.projectLists()).toEqual([expect.objectContaining({ node: h.node, kind: 'ready', live: false })])
    expect(lists.projectLists()[0]).not.toHaveProperty('models')
  })
})
