import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { usageParts, type StorageUsageEntry, type StorageUsagePart, type StorageUsageSnapshot } from '../src/shared/storage'
import { parseUsageSnapshot } from '../src/shared/storageReply'
import type { WorktreeOwner, WorktreeRecord } from '../src/mms/worktree/WorktreeList'
import { measureTree } from '../src/mms/lifecycle/diskMeasure'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { clipName, fitUsage, StorageUsageService, USAGE_SNAPSHOT_MAX_BYTES, type StorageUsageDeps } from '../src/mms/lifecycle/StorageUsageService'
import { canonicalJson } from '../src/mms/net/sync/codec'
import type { Project, Thread } from '../src/shared/types'

const KB = 1024
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
const temp = (): string => { const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-usage-'))); dirs.push(dir); return dir }
const at = '2026-10-21T10:00:00.000Z'

function file(path: string, kib: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, Buffer.alloc(kib * KB, 7))
}
const thread = (id: string, name: string, extra: Partial<Thread> = {}): Thread => ({ id, name, createdAt: at, updatedAt: at, order: 0, ...extra })

interface World {
  root: string
  outside: string
  /** Electron's user-data folder, with the browser's partitions. */
  userData: string
  store: ResourceLifecycleStore
  threads: Thread[]
  projects: Project[]
  /** The installation's worktree list the scan reads. */
  worktrees: WorktreeRecord[]
  service(overrides?: Partial<StorageUsageDeps>): StorageUsageService
  location(id: string): string
}

/** A profile under `<root>/profile` in an installation at `<root>`, with data the scan has to attribute. */
function world(options: { link?: boolean; sameHome?: boolean; minimal?: boolean } = {}): World {
  const root = temp()
  const outside = temp()
  const userData = temp()
  const worktrees: WorktreeRecord[] = []
  const listed = (path: string, owner: WorktreeOwner, state: WorktreeRecord['state'] = { kind: 'live' }): void => {
    worktrees.push({ schemaVersion: 1, id: `record-${worktrees.length}`, path, repositoryId: 'r1', branch: 'b', owner, lastUsedAt: at, keepReady: false, state })
  }
  const profile = options.sameHome ? root : join(root, 'profile')
  const store = new ResourceLifecycleStore({ profileId: 'test', profileHome: profile })
  const location = (id: string): string => join(profile, 'thread-data', id)
  const register = (id: string, parentTaskId?: string): void => {
    mkdirSync(location(id), { recursive: true })
    writeFileSync(join(location(id), 'meta.json'), JSON.stringify({ id }))
    store.registerTask({ taskId: id, location: location(id), ...(parentTaskId ? { parentTaskId } : {}) })
  }
  register('t1'); register('t2'); register('t3', 't1'); register('t4')
  file(join(location('t1'), 'messages.json'), 64)
  file(join(location('t2'), 'messages.json'), 128)
  file(join(location('t3'), 'messages.json'), 192)
  file(join(location('t4'), 'messages.json'), 96)
  if (!options.minimal) {
    // On the worktree list: t1's worktree, a subagent's (t3) that rolls up to t1, and a deleted thread's.
    const worktrees = join(root, 'repositories', 'r1', 'worktrees')
    file(join(worktrees, 'threads', 't1', 'src.bin'), 256)
    listed(join(worktrees, 'threads', 't1'), { kind: 'thread', profileId: 'test', threadId: 't1' })
    file(join(worktrees, 'threads', 't3', 'work.bin'), 80)
    listed(join(worktrees, 'threads', 't3'), { kind: 'subagent', profileId: 'test', threadId: 't3', parentThreadId: 't1' })
    file(join(worktrees, 'threads', 'gone', 'kept.bin'), 112)
    listed(join(worktrees, 'threads', 'gone'), { kind: 'deleted-thread', profileId: 'test', threadId: 'gone', name: 'Gone', previous: { kind: 'thread', profileId: 'test', threadId: 'gone' } })
    // Saved: no folder to measure.
    listed(join(worktrees, 'threads', 'saved'), { kind: 'thread', profileId: 'test', threadId: 't2' }, { kind: 'saved', at, save: { ref: 'refs/mousse/saved/x', commit: 'a'.repeat(40), branch: 'b' }, commonDir: join(root, 'repo.git') })
    // Another profile's worktree in the same folder: none of this profile's data.
    file(join(worktrees, 'threads', 'elsewhere', 'theirs.bin'), 160)
    listed(join(worktrees, 'threads', 'elsewhere'), { kind: 'thread', profileId: 'other-profile', threadId: 'x1' })
    // A checkout no record names: still counted, under worktrees.
    file(join(worktrees, 'threads', 'orphan', 'x.bin'), 320)
    // A record that names a folder outside Mousse's data: never measured.
    file(join(outside, 'wt', 'big.bin'), 1024)
    listed(join(outside, 'wt'), { kind: 'thread', profileId: 'test', threadId: 't2' })
    // A link out of a thread folder: never followed.
    file(join(outside, 'linked', 'big.bin'), 1024)
    symlinkSync(join(outside, 'linked'), join(location('t2'), 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    // The native browser's partitions: each one's cache apart from its site data and sign-ins.
    const partition = (name: string) => join(userData, 'Partitions', name)
    file(join(partition('browser-a'), 'Cache', 'Cache_Data', 'data_1'), 300)
    file(join(partition('browser-a'), 'Code Cache', 'js', 'index'), 60)
    file(join(partition('browser-a'), 'Service Worker', 'CacheStorage', 'c1', 'blob'), 40)
    file(join(partition('browser-a'), 'Service Worker', 'ScriptCache', 'script'), 20)
    file(join(partition('browser-a'), 'Cookies'), 16)
    file(join(partition('browser-a'), 'Local Storage', 'leveldb', '000003.log'), 50)
    file(join(partition('browser-b'), 'GPUCache', 'data_0'), 24)
    file(join(partition('browser-b'), 'DawnWebGPUCache', 'data_0'), 8)
    file(join(partition('browser-b'), 'IndexedDB', 'site', 'db'), 90)
    // Another profile's session: neither its cache nor its site data is this profile's.
    file(join(partition('browser-theirs'), 'Cache', 'Cache_Data', 'data_1'), 500)
    file(join(partition('browser-theirs'), 'Cookies'), 30)
    // Old browser worker folders, which nothing writes now: part of the rest.
    file(join(profile, 'browser', 'user-data', 'profile.bin'), 576)
    file(join(root, 'logs', 'daemon.log'), 640)
    file(join(profile, 'misc', 'other.bin'), 704)
  }
  if (options.link) {
    file(join(location('t1'), 'shared.bin'), 256)
    linkSync(join(location('t1'), 'shared.bin'), join(location('t2'), 'shared.bin'))
  }
  const threads = [
    thread('t1', 'First', { projectId: 'p1' }),
    thread('t2', 'Second', { projectId: 'p2' }),
    thread('t3', 'Helper', { projectId: 'p1', lineage: { parentThreadId: 't1', rootThreadId: 't1', relationship: 'subagent' } })
    // t4 is not listed: its record exists but the profile does not show it.
  ]
  const projects: Project[] = [
    { id: 'p1', name: 'Alpha', path: join(outside, 'alpha'), createdAt: at, order: 0 },
    { id: 'p2', name: 'Beta', path: join(outside, 'beta'), createdAt: at, order: 1 }
  ]
  let tick = 0
  return {
    root, outside, userData, store, threads, projects, location, worktrees,
    service: (overrides = {}) => new StorageUsageService({
      store, threads: { listAllThreads: () => threads }, projects: { listProjects: () => projects },
      installationHome: root, worktreeList: { list: async () => worktrees }, electronUserData: userData,
      browserPartitions: () => ['persist:browser-a', 'persist:browser-b'], now: () => (tick += 1), autoContinue: false, ...overrides
    })
  }
}

const only = (snapshot: StorageUsageSnapshot, kind: StorageUsageEntry['kind'], threadId?: string, part?: StorageUsagePart): StorageUsageEntry | undefined =>
  snapshot.entries.find((entry) => entry.kind === kind && entry.threadId === threadId && entry.part === part)
/** Payload size plus a little for the small files beside it. */
const about = (entry: StorageUsageEntry | undefined, kib: number, slackKib = 48): void => {
  expect(entry, `expected an entry of about ${kib} KiB`).toBeDefined()
  expect(entry!.bytes).toBeGreaterThanOrEqual(kib * KB)
  expect(entry!.bytes).toBeLessThan((kib + slackKib) * KB)
}

// `du` is the outside opinion: what it says of the folder around the tree, before and after the tree is deleted.
describe.skipIf(process.platform === 'win32')('what measureTree says deleting a tree frees', () => {
  const usedKib = (path: string): number => Number(execFileSync('du', ['-sk', path], { encoding: 'utf8' }).split('\t')[0])
  it.each<[string, (tree: string, outside: string) => void]>([
    ['files of its own', (tree) => { file(join(tree, 'a.bin'), 40); file(join(tree, 'deep', 'er', 'b.bin'), 100); file(join(tree, 'empty'), 0) }],
    ['files linked from outside, which stay', (tree, outside) => { file(join(outside, 'store.bin'), 200); file(join(tree, 'own.bin'), 8); linkSync(join(outside, 'store.bin'), join(tree, 'store.bin')) }],
    ['a file whose three names are all in it', (tree) => { file(join(tree, 'x', 'one'), 60); mkdirSync(join(tree, 'y')); linkSync(join(tree, 'x', 'one'), join(tree, 'y', 'two')); linkSync(join(tree, 'x', 'one'), join(tree, 'three')) }],
    ['a file with two names in it and one outside', (tree, outside) => { file(join(tree, 'one'), 60); linkSync(join(tree, 'one'), join(tree, 'two')); linkSync(join(tree, 'one'), join(outside, 'three')) }],
    ['folders larger than one block, and links with long targets', (tree) => {
      for (let index = 0; index < 300; index++) mkdirSync(join(tree, `a-folder-with-a-name-that-fills-the-listing-${index}`), { recursive: true })
      symlinkSync(join(tree, 'nowhere', 'x'.repeat(120)), join(tree, 'long-link'))
    }],
    ['a sparse file', (tree) => { mkdirSync(tree, { recursive: true }); writeFileSync(join(tree, 'sparse'), ''); truncateSync(join(tree, 'sparse'), 1024 * KB) }]
  ])('%s', async (_what, fill) => {
    const around = temp()
    const tree = join(around, 'tree')
    mkdirSync(join(around, 'outside'))
    fill(tree, join(around, 'outside'))
    const said = await measureTree(tree, { mode: 'reclaim', budgetMs: 10_000 })
    const usage = await measureTree(tree, { mode: 'usage', budgetMs: 10_000 })
    expect(usage.bytes).toBe(usedKib(tree) * KB)
    const before = usedKib(around)
    rmSync(tree, { recursive: true })
    expect(said.bytes).toBe((before - usedKib(around)) * KB)
    expect(said.partial).toBe(false)
  })
})

describe('StorageUsageService', () => {
  it('attributes bytes to the right kind, project and thread, rolling subagents up to their root thread', async () => {
    const w = world()
    const snapshot = await w.service().measure({ refresh: true })
    about(only(snapshot, 'threads', 't1'), 64 + 192) // t3 is a subagent of t1
    about(only(snapshot, 'threads', 't2'), 128)
    about(only(snapshot, 'threads', undefined), 96) // t4 is not a listed thread
    about(only(snapshot, 'worktrees', 't1'), 256 + 80) // its own checkout and its subagent's, from the list
    about(only(snapshot, 'worktrees', undefined), 112 + 320) // a deleted thread's, and the checkout nothing names
    about(only(snapshot, 'browser', undefined, 'cache'), 300 + 60 + 40 + 24 + 8)
    about(only(snapshot, 'browser', undefined, 'site-data'), 20 + 16 + 50 + 90)
    about(only(snapshot, 'logs', undefined), 640)
    about(only(snapshot, 'other', undefined), 576 + 704, 400) // the old browser worker's folder is part of the rest
    expect(only(snapshot, 'threads', 't1')).toMatchObject({ projectId: 'p1' })
    expect(only(snapshot, 'logs', undefined)).not.toHaveProperty('projectId')
    // Nothing a link or a record pointed outside Mousse's data at, and nothing of another profile, is in the total.
    const total = snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)
    expect(total).toBeGreaterThanOrEqual(3776 * KB)
    expect(total).toBeLessThan(3776 * KB + 400 * KB)
    expect(snapshot.partial).toBe(false)
    expect(snapshot.names).toEqual({ projects: { p1: 'Alpha', p2: 'Beta' }, threads: { t1: 'First', t2: 'Second' } })
  })

  it('counts the files kept with threads apart from the rest of them, a subagent\'s with its thread, and each byte once', async () => {
    const w = world({ minimal: true })
    const before = await w.service().measure({ refresh: true })
    file(join(w.location('t1'), 'sent-files', 'mousse-attachments', 't1', '0a1b2c3d-plan.pdf'), 300)
    file(join(w.location('t3'), 'shown-files', '0a1b2c3d', 'report.pdf'), 200)
    const after = await w.service().measure({ refresh: true })
    expect(after.entries.filter((entry) => entry.part)).toEqual([expect.objectContaining({ kind: 'threads', part: 'thread-files', threadId: 't1', projectId: 'p1', files: 2 })])
    about(only(after, 'threads', 't1', 'thread-files'), 500)
    const total = (snapshot: StorageUsageSnapshot) => snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)
    expect(total(after) - total(before)).toBeGreaterThanOrEqual(500 * KB)
    expect(total(after) - total(before)).toBeLessThan(501 * KB + 64 * KB)
  })

  it('reads worktrees from the worktree list, and finds none in the thread\'s own records', async () => {
    const w = world({ minimal: true })
    const folder = join(w.root, 'repositories', 'r1', 'worktrees', 'threads', 'named')
    file(join(folder, 'work.bin'), 200)
    // Named only by the thread's workspace record, as an older version found worktrees: no longer attributed.
    writeFileSync(join(w.location('t2'), 'workspace.json'), JSON.stringify({ worktreePath: folder }))
    const before = await w.service().measure({ refresh: true })
    expect(only(before, 'worktrees', 't2')).toBeUndefined()
    about(only(before, 'worktrees', undefined), 200)
    // On the list, it is the thread's.
    w.worktrees.push({ schemaVersion: 1, id: 'named', path: folder, repositoryId: 'r1', branch: 'b', owner: { kind: 'thread', profileId: 'test', threadId: 't2' }, lastUsedAt: at, keepReady: false, state: { kind: 'trimmed', at } })
    const after = await w.service().measure({ refresh: true })
    about(only(after, 'worktrees', 't2'), 200)
    // What is left is the folders it was in.
    expect(only(after, 'worktrees', undefined)?.files ?? 0).toBe(0)
  })

  it('counts spare worktrees once, apart from the threads\' own', async () => {
    const w = world({ minimal: true })
    const id = 'ab'.repeat(16)
    const base = join(w.root, 'repositories', id, 'worktrees')
    file(join(base, 'threads', 't1', 'src.bin'), 256)
    w.worktrees.push({ schemaVersion: 1, id: 'one', path: join(base, 'threads', 't1'), repositoryId: id, branch: 'b', owner: { kind: 'thread', profileId: 'test', threadId: 't1' }, lastUsedAt: at, keepReady: false, state: { kind: 'live' } })
    file(join(base, 'threads', 'orphan', 'x.bin'), 100)
    file(join(base, 'spare', 'ready', 'files', 'a.bin'), 512)
    file(join(w.root, 'repositories', 'cd'.repeat(16), 'worktrees', 'spare', 'ready', 'files', 'b.bin'), 300)
    const snapshot = await w.service().measure({ refresh: true })
    about(only(snapshot, 'worktrees', undefined, 'spare'), 512 + 300)
    about(only(snapshot, 'worktrees', 't1'), 256)
    about(only(snapshot, 'worktrees'), 100)
    const parts = usageParts(snapshot.entries.map((entry) => ({ ...entry, machineId: 'local' })) as never, 'worktrees')
    expect(parts.map(({ label }) => label)).toEqual(['Spare worktrees', 'Other worktrees'])
    const folders = [base, join(w.root, 'repositories', 'cd'.repeat(16), 'worktrees')]
    const disk = await Promise.all(folders.map((folder) => measureTree(folder, { mode: 'usage', budgetMs: 10_000 })))
    expect(parts.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(disk.reduce((sum, { bytes }) => sum + bytes, 0))
  })

  it('splits Other into its parts, which with the rest add up to what the profile holds', async () => {
    const w = world({ minimal: true })
    const profile = join(w.root, 'profile')
    file(join(profile, 'harness', 'claude', 'session.bin'), 100)
    file(join(profile, 'providers', 'codex', 'home.bin'), 50)
    file(join(w.root, 'providers', 'antigravity', 'runtime.bin'), 70)
    file(join(profile, 'bots', 'files', 'b1', 'photo.jpg'), 130)
    file(join(profile, 'bots', 'bots.db'), 30)
    file(join(profile, 'run', 'run.db'), 150)
    file(join(profile, 'thread-index.db'), 110)
    file(join(profile, 'thread-index.db-wal'), 20)
    file(join(profile, 'misc', 'other.bin'), 40)
    const disk = await measureTree(w.root, { mode: 'usage', budgetMs: 10_000 })
    const snapshot = await w.service().measure({ refresh: true })
    about(only(snapshot, 'other', undefined, 'tools'), 100 + 50 + 70)
    about(only(snapshot, 'other', undefined, 'bot-files'), 130)
    about(only(snapshot, 'other', undefined, 'run-database'), 150)
    about(only(snapshot, 'other', undefined, 'search-index'), 110 + 20, 8)
    about(only(snapshot, 'other', undefined), 30 + 40, 400) // bots.db and the rest
    // Measured once each: the parts and the rest add up to every file under the installation.
    const other = snapshot.entries.filter((entry) => entry.kind === 'other').reduce((sum, entry) => sum + entry.bytes, 0)
    const threads = snapshot.entries.filter((entry) => entry.kind === 'threads').reduce((sum, entry) => sum + entry.bytes, 0)
    expect(other + threads).toBe(disk.bytes)
  })

  it('keeps its cache small: one row per thread, its subagents in it, written without indentation', async () => {
    const w = world()
    // A cache an older version wrote is not read: a new pass measures again.
    writeFileSync(join(w.store.root, 'storage-usage.json'), JSON.stringify({ schemaVersion: 1, generation: 4, complete: true, durationMs: 5, results: [{ id: '0'.repeat(16), kind: 'other', bytes: 1, files: 1, measuredAt: 1, generation: 4 }] }))
    const calls: string[] = []
    await w.service({ measure: (path, options) => { calls.push(path); return measureTree(path, options) } }).measure({ refresh: true })
    expect(calls.length).toBeGreaterThan(0)
    const text = readFileSync(join(w.store.root, 'storage-usage.json'), 'utf8')
    expect(text).not.toContain('\n')
    const rows = (JSON.parse(text) as { results: Array<{ kind: string; threadId?: string }> }).results
    // t1 and its subagent t3 are one row; t2 one; t4 (not listed) one of its own.
    expect(rows.filter((row) => row.kind === 'threads').map((row) => row.threadId ?? '').sort()).toEqual(['', 't1', 't2'])
  })

  it('serves the cache until asked to refresh, and writes it without any path', async () => {
    const w = world()
    const calls: string[] = []
    const measure: typeof measureTree = (path, options) => { calls.push(path); return measureTree(path, options) }
    const service = w.service({ measure })
    const first = await service.measure({ refresh: true })
    const scanned = calls.length
    expect(scanned).toBeGreaterThan(0)
    const again = await service.measure()
    expect(calls.length).toBe(scanned)
    expect(again).toEqual(first)
    const refreshed = await service.measure({ refresh: true })
    expect(calls.length).toBe(scanned * 2)
    expect(refreshed.measuredAt).not.toBe(first.measuredAt)
    const cache = readFileSync(join(w.store.root, 'storage-usage.json'), 'utf8')
    expect(cache).not.toContain(w.root.replaceAll('\\', '\\\\'))
    expect(cache).not.toContain(w.root)
    // A new service on the same profile starts from the file and does not scan.
    const calls2: string[] = []
    const restarted = w.service({ measure: (path, options) => { calls2.push(path); return measureTree(path, options) } })
    const loaded = await restarted.measure()
    expect(calls2).toEqual([])
    expect(loaded.entries).toEqual(refreshed.entries)
    expect(loaded.measuredAt).toBe(refreshed.measuredAt)
  })

  it('starts nothing when Settings asks and nothing was measured yet, and says so', async () => {
    const w = world({ minimal: true })
    const service = w.service({ autoContinue: true })
    const empty = await service.measure()
    // A scan under way ends here, and any scan that ends writes the cache.
    await service.stop()
    expect(existsSync(join(w.store.root, 'storage-usage.json'))).toBe(false)
    expect(empty.entries).toEqual([])
    expect(empty).not.toHaveProperty('measuredAt')
    expect(parseUsageSnapshot(JSON.parse(JSON.stringify(empty)))).toEqual(empty)
    expect((await w.service().measure({ refresh: true })).measuredAt).toBeDefined()
  })

  it('forgets the hard links it counted once a pass is done, and counts them again in the next', async () => {
    const w = world({ minimal: true, link: true })
    let seen: { has(key: string): boolean } | undefined
    const added: string[] = []
    const service = w.service({ measure: (path, options) => {
      const counted = options.seen!
      seen = counted
      return measureTree(path, { ...options, seen: { has: (key) => counted.has(key), add: (key) => { added.push(key); return counted.add(key) } } })
    } })
    const first = await service.measure({ refresh: true })
    expect(service.isComplete()).toBe(true)
    expect(added).toHaveLength(1)
    expect(seen!.has(added[0]!)).toBe(false)
    const second = await service.measure({ refresh: true })
    const threads = (snapshot: StorageUsageSnapshot) => snapshot.entries.filter(({ kind }) => kind === 'threads')
    expect(threads(second)).toEqual(threads(first))
  })

  it('names only listed threads and projects, and gives a trashed or unlisted thread no id', async () => {
    const w = world()
    w.store.update('t2', (record) => { record.state = 'trashed' })
    const snapshot = await w.service().measure({ refresh: true })
    expect(snapshot.entries.some((entry) => entry.threadId === 't2')).toBe(false)
    about(only(snapshot, 'threads', undefined), 96 + 128, 100) // t4, and t2 now that it is trashed
    expect(Object.keys(snapshot.names.threads)).not.toContain('t2')
    expect(JSON.stringify(snapshot)).not.toContain(w.root)
  })

  describe('the reply that crosses the Bridge', () => {
    const envelope = { measuredAt: '2026-10-27T10:00:00.000Z', durationMs: 1234, partial: false }
    const longEnglish = (index: number): string => `Thread ${index}: ${'quarterly planning notes and follow ups '.repeat(8)}`.slice(0, 200)
    const longChinese = (index: number): string => `线程${index}：${'季度规划与后续事项的详细记录'.repeat(20)}`.slice(0, 200)
    const crowd = (count: number): StorageUsageEntry[] => Array.from({ length: count }, (_, index) => ({
      kind: index % 2 ? 'worktrees' : 'threads', projectId: `project-${index % 7}`, threadId: `thread-${String(index).padStart(36, '0')}`, bytes: 1_000_000 - index, files: 3
    }))
    const ids = (entries: readonly StorageUsageEntry[]) => entries.map((entry) => entry.threadId).filter(Boolean)
    const sizes = (snapshot: StorageUsageSnapshot) => ({ bytes: Buffer.byteLength(JSON.stringify(snapshot)), canonical: canonicalJson(snapshot).length })

    for (const [label, name] of [['English', longEnglish], ['CJK', longChinese]] as const) {
      it(`fits 240 threads with 200-character ${label} names, whole reply counted, with margin under the 64 KiB limit`, () => {
        const entries = crowd(240)
        const total = entries.reduce((sum, entry) => sum + entry.bytes, 0)
        const names = (id: string): string => name(Number(id.replace(/\D/g, '')))
        const snapshot = fitUsage(entries, { project: (id) => `Project ${id}`, thread: names }, envelope)
        const { bytes, canonical } = sizes(snapshot)
        expect(bytes).toBeLessThanOrEqual(USAGE_SNAPSHOT_MAX_BYTES)
        expect(canonical).toBeLessThanOrEqual(64 * 1024 - 4096)
        expect(snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)).toBe(total)
        expect(snapshot.entries.reduce((sum, entry) => sum + entry.files, 0)).toBe(240 * 3)
        // Something had to give, and names only ever belong to ids that are still in the reply.
        expect(snapshot.condensed || Object.values(snapshot.names.threads).some((value) => value.length < 200)).toBe(true)
        for (const id of Object.keys(snapshot.names.threads)) expect(ids(snapshot.entries)).toContain(id)
        // The biggest thread keeps its id.
        expect(ids(snapshot.entries)).toContain(entries[0].threadId)
      })
    }

    it('never cuts a name inside an emoji or a surrogate pair, and replaces a lone surrogate', () => {
      const emojiName = `${'a'.repeat(199)}😀`
      expect(clipName(emojiName, 200)).toBe(emojiName)
      expect(clipName(`${'a'.repeat(200)}😀`, 200)).toBe('a'.repeat(200))
      expect(clipName('x'.repeat(5) + '👨‍👩‍👧‍👦' + 'y', 6)).toBe('xxxxx👨‍👩‍👧‍👦')
      expect(clipName('ab\uD83D', 10)).toBe('ab�')
      expect(clipName('\uDE00ab', 10)).toBe('�ab')
      expect(clipName('abc', 0)).toBe('')
      // A reply holding such names encodes, which the Bridge requires.
      const entries = crowd(240)
      const snapshot = fitUsage(entries, { project: () => 'p', thread: () => `${'a'.repeat(199)}😀\uD83D` }, envelope)
      expect(() => canonicalJson(snapshot)).not.toThrow()
      for (const value of Object.values(snapshot.names.threads)) expect(value).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/)
    })

    it('a profile with 250 listed threads and long names answers within the limit', async () => {
      const w = world({ minimal: true })
      w.threads.length = 0
      const results = Array.from({ length: 250 }, (_, index) => {
        w.threads.push(thread(`thread-${index}`, longChinese(index), { projectId: 'p1' }))
        return { id: index.toString(16).padStart(16, '0'), kind: 'threads', threadId: `thread-${index}`, bytes: 10_000 + index, files: 2, measuredAt: 1_700_000_000_000, generation: 1 }
      })
      writeFileSync(join(w.store.root, 'storage-usage.json'), JSON.stringify({ schemaVersion: 4, generation: 1, complete: true, durationMs: 5, results }))
      const snapshot = await w.service().measure()
      expect(sizes(snapshot).bytes).toBeLessThanOrEqual(USAGE_SNAPSHOT_MAX_BYTES)
      expect(sizes(snapshot).canonical).toBeLessThanOrEqual(64 * 1024)
      expect(snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)).toBe(results.reduce((sum, row) => sum + row.bytes, 0))
    })
  })

  describe('roots stay inside Mousse\'s data', () => {
    it('does not follow a link in the folder that holds the worktree folders', async () => {
      const w = world({ minimal: true })
      file(join(w.outside, 'elsewhere', 'repo', 'worktrees', 'external.bin'), 1024)
      symlinkSync(join(w.outside, 'elsewhere'), join(w.root, 'repositories'), process.platform === 'win32' ? 'junction' : 'dir')
      const snapshot = await w.service().measure({ refresh: true })
      expect(snapshot.entries.some((entry) => entry.kind === 'worktrees')).toBe(false)
      expect(snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThan(900 * KB)
    })

    it('measures a root again only if no link has appeared on the way to it since it was found', async () => {
      const w = world({ minimal: true })
      file(join(w.outside, 'swapped', 'big.bin'), 1024)
      const parent = join(w.root, 'profile', 'thread-data')
      let swapped = false
      const measure: typeof measureTree = async (path, options) => {
        // After the first root, the folder holding every thread folder becomes a junction to somewhere else.
        if (!swapped) {
          swapped = true
          rmSync(join(w.outside, 'thread-data-moved'), { recursive: true, force: true })
          renameSync(parent, join(w.outside, 'thread-data-moved'))
          symlinkSync(join(w.outside, 'swapped'), parent, process.platform === 'win32' ? 'junction' : 'dir')
        }
        return measureTree(path, options)
      }
      const snapshot = await w.service({ measure, discoveryEntryCost: 0 }).measure({ refresh: true })
      expect(snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThan(900 * KB)
      expect(snapshot.entries.some((entry) => entry.threadId === 't2')).toBe(false)
    })
  })
})
