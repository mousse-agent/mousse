import { afterEach, describe, expect, it } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type StorageUsageEntry, type StorageUsageSnapshot } from '../src/shared/storage'
import { measureTree } from '../src/mms/lifecycle/diskMeasure'
import { ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { clipName, fitUsage, StorageUsageService, USAGE_SNAPSHOT_MAX_BYTES, type StorageUsageDeps } from '../src/mms/lifecycle/StorageUsageService'
import { canonicalJson } from '../src/mms/net/sync/codec'
import type { Project, Thread } from '../src/shared/types'

const KB = 1024
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mousse-usage-')); dirs.push(dir); return dir }
const at = '2026-10-21T10:00:00.000Z'

function file(path: string, kib: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, Buffer.alloc(kib * KB, 7))
}
const thread = (id: string, name: string, extra: Partial<Thread> = {}): Thread => ({ id, name, createdAt: at, updatedAt: at, order: 0, ...extra })

interface World {
  root: string
  outside: string
  store: ResourceLifecycleStore
  threads: Thread[]
  projects: Project[]
  service(overrides?: Partial<StorageUsageDeps>): StorageUsageService
  location(id: string): string
}

/** A profile under `<root>/profile` in an installation at `<root>`, with data the scan has to attribute. */
function world(options: { link?: boolean; sameHome?: boolean; minimal?: boolean } = {}): World {
  const root = temp()
  const outside = temp()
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
    // t1's worktree, and a subagent's (t3) that rolls up to t1.
    const worktrees = join(root, 'repositories', 'r1', 'worktrees')
    file(join(worktrees, 'threads', 't1', 'src.bin'), 256)
    writeFileSync(join(location('t1'), 'workspace.json'), JSON.stringify({ worktreePath: join(worktrees, 'threads', 't1') }))
    file(join(worktrees, 'agents', 'a1', 'work.bin'), 80)
    writeFileSync(join(location('t3'), 'agents.json'), JSON.stringify([{ agentId: 'a1', worktreePath: join(worktrees, 'agents', 'a1') }]))
    // A checkout nothing names.
    file(join(worktrees, 'threads', 'orphan', 'x.bin'), 320)
    // A record that names a folder outside Mousse's data: never measured.
    file(join(outside, 'wt', 'big.bin'), 1024)
    writeFileSync(join(location('t2'), 'workspace.json'), JSON.stringify({ worktreePath: join(outside, 'wt') }))
    // A link out of a thread folder: never followed.
    file(join(outside, 'linked', 'big.bin'), 1024)
    symlinkSync(join(outside, 'linked'), join(location('t2'), 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    // Browser data: an indexed session and artifact (thread t2), an unindexed session, the browser profile.
    const artifactId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    mkdirSync(join(profile, 'browser', 'artifact-index'), { recursive: true })
    writeFileSync(join(profile, 'browser', 'artifact-index', 'i1.json'), JSON.stringify({ version: 1, scope: { profileId: 'test', threadId: 't2', sessionId: 'sessA' }, ref: { id: artifactId } }))
    file(join(profile, 'artifacts', artifactId, 'blob.bin'), 448)
    file(join(profile, 'browser', 'worker-artifacts', 'test', 'sessA', 'art_1.png'), 384)
    file(join(profile, 'browser', 'worker-artifacts', 'test', 'sessB', 'art_2.png'), 512)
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
    root, outside, store, threads, projects, location,
    service: (overrides = {}) => new StorageUsageService({
      store, threads: { listAllThreads: () => threads }, projects: { listProjects: () => projects },
      installationHome: root, now: () => (tick += 1), autoContinue: false, ...overrides
    })
  }
}

const only = (snapshot: StorageUsageSnapshot, kind: StorageUsageEntry['kind'], threadId?: string): StorageUsageEntry | undefined =>
  snapshot.entries.find((entry) => entry.kind === kind && entry.threadId === threadId)
/** Payload size plus a little for the small files beside it. */
const about = (entry: StorageUsageEntry | undefined, kib: number, slackKib = 48): void => {
  expect(entry, `expected an entry of about ${kib} KiB`).toBeDefined()
  expect(entry!.bytes).toBeGreaterThanOrEqual(kib * KB)
  expect(entry!.bytes).toBeLessThan((kib + slackKib) * KB)
}

describe('StorageUsageService', () => {
  it('attributes bytes to the right kind, project and thread, rolling subagents up to their root thread', async () => {
    const w = world()
    const snapshot = await w.service().measure()
    about(only(snapshot, 'threads', 't1'), 64 + 192) // t3 is a subagent of t1
    about(only(snapshot, 'threads', 't2'), 128)
    about(only(snapshot, 'threads', undefined), 96) // t4 is not a listed thread
    about(only(snapshot, 'worktrees', 't1'), 256 + 80) // its own checkout and its subagent's
    about(only(snapshot, 'worktrees', undefined), 320) // the checkout nothing names
    about(only(snapshot, 'browser', 't2'), 448 + 384) // indexed artifact and session
    about(only(snapshot, 'browser', undefined), 512 + 576) // unindexed session and the browser profile
    about(only(snapshot, 'logs', undefined), 640)
    about(only(snapshot, 'other', undefined), 704, 400)
    expect(only(snapshot, 'threads', 't1')).toMatchObject({ projectId: 'p1' })
    expect(only(snapshot, 'browser', 't2')).toMatchObject({ projectId: 'p2' })
    expect(only(snapshot, 'logs', undefined)).not.toHaveProperty('projectId')
    // Nothing a link or a record pointed outside Mousse's data at is in the total.
    const total = snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)
    expect(total).toBeGreaterThanOrEqual(4400 * KB)
    expect(total).toBeLessThan(4400 * KB + 400 * KB)
    expect(snapshot.partial).toBe(false)
    expect(snapshot.names).toEqual({ projects: { p1: 'Alpha', p2: 'Beta' }, threads: { t1: 'First', t2: 'Second' } })
  })

  it('serves the cache until asked to refresh, and writes it without any path', async () => {
    const w = world()
    const calls: string[] = []
    const measure: typeof measureTree = (path, options) => { calls.push(path); return measureTree(path, options) }
    const service = w.service({ measure })
    const first = await service.measure()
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

  it('names only listed threads and projects, and gives a trashed or unlisted thread no id', async () => {
    const w = world()
    w.store.update('t2', (record) => { record.state = 'trashed' })
    const snapshot = await w.service().measure()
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
      writeFileSync(join(w.store.root, 'storage-usage.json'), JSON.stringify({ schemaVersion: 1, generation: 1, complete: true, durationMs: 5, results }))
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
      const snapshot = await w.service().measure()
      expect(snapshot.entries.some((entry) => entry.kind === 'worktrees')).toBe(false)
      expect(snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThan(900 * KB)
    })

    it('does not accept the profile folder, or the installation folder, as a thread\'s worktree', async () => {
      const w = world({ minimal: true })
      file(join(w.root, 'profile', 'misc', 'other.bin'), 512)
      writeFileSync(join(w.location('t1'), 'workspace.json'), JSON.stringify({ worktreePath: join(w.root, 'profile') }))
      writeFileSync(join(w.location('t2'), 'workspace.json'), JSON.stringify({ worktreePath: w.root }))
      writeFileSync(join(w.location('t3'), 'agents.json'), JSON.stringify([{ worktreePath: join(w.root, 'repositories') }, { worktreePath: join(w.root, 'repositories', 'r1', 'worktrees') }]))
      const snapshot = await w.service().measure()
      expect(snapshot.entries.some((entry) => entry.kind === 'worktrees')).toBe(false)
      about(only(snapshot, 'other', undefined), 512, 400)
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
      const snapshot = await w.service({ measure, discoveryEntryCost: 0 }).measure()
      expect(snapshot.entries.reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThan(900 * KB)
      expect(snapshot.entries.some((entry) => entry.threadId === 't2')).toBe(false)
    })
  })
})
