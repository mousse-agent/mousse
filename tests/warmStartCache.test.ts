/**
 * The warm start file: what a profile's window showed (its lists, the open thread and that thread's newest messages),
 * written in the background and read once at the next launch.
 */
import { promises as fsp } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rowsAtStart, WarmStartCache, WARM_START_MAX_BYTES, type WarmStartFs } from '../src/main/warmStartCache'
import type { NetEngineStatus } from '../src/shared/netEngine/local'
import { nearestVisibleAncestor, rollUpActivities, visibleThreads } from '../src/shared/threadLineage'
import type { Thread, ThreadActivitySnapshot } from '../src/shared/types'

let dir: string
let file: string
/** The file system as main uses it, counting each write. */
let writes: number
let failRename: boolean
const fs: WarmStartFs = {
  readFile: (path, encoding) => fsp.readFile(path, encoding),
  writeFile: (path, data, encoding) => { writes += 1; return fsp.writeFile(path, data, encoding) },
  rename: (from, to) => failRename ? Promise.reject(new Error('EPERM: file in use')) : fsp.rename(from, to),
  rm: (path, options) => fsp.rm(path, options)
}
const log = vi.fn()

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'warm-start-'))
  file = join(dir, 'warm-start.json')
  writes = 0
  failRename = false
  log.mockClear()
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const thread = (id: string) => ({ id, name: `Thread ${id}`, createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z' })
const message = (id: string, content = id) => ({ id, role: 'assistant', content, timestamp: '2026-11-20T00:00:00Z' })
const profile = { id: 'prf_a', displayName: 'Work', color: '#336699' } as never

/** What main sends a window bound to `profileId` as it opens on thread `t1`. */
function showWindow(cache: WarmStartCache, profileId = 'prf_a', messages = [message('m1'), message('m2')]): void {
  cache.noteProfile(profileId, profileId === 'prf_a' ? profile : undefined)
  cache.observe(profileId, 'projects:updated', [{ id: 'p1', name: 'Mousse' }])
  cache.observe(profileId, 'threads:updated', { threads: [thread('t1'), thread('t2')], version: { epoch: 'e', seq: 1, generation: 1 } })
  cache.observe(profileId, 'thread:selected', { id: 't1' })
  cache.observe(profileId, 'thread:view', { threadId: 't1', messages, agents: [], tasks: [] })
}

describe('the warm start file', () => {
  it('shows at the next launch what the last window showed: its profile, lists, open thread and newest messages', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache)
    // A reply that lands in the open thread, and one that is still being written.
    cache.observe('prf_a', 'orchestrator:thread-message', { threadId: 't1', message: message('m3', 'Done') })
    cache.observe('prf_a', 'orchestrator:thread-message-updated', { threadId: 't1', message: message('m3', 'Done, all tests pass') })
    // Another thread's messages are not the open thread's.
    cache.observe('prf_a', 'orchestrator:thread-message', { threadId: 't2', message: message('other') })
    await cache.flush()

    const next = new WarmStartCache(file, { fs, log })
    expect(await next.view()).toEqual({
      profileId: 'prf_a',
      profile,
      threads: [thread('t1'), thread('t2')],
      projects: [{ id: 'p1', name: 'Mousse' }],
      activeThreadId: 't1',
      messages: [message('m1'), message('m2'), message('m3', 'Done, all tests pass')]
    })
    expect(next.lastActiveThread('prf_a')).toBe('t1')
  })

  it("keeps the transcript it holds when a turn's end sends only the rows that turn changed", async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache)
    cache.observe('prf_a', 'orchestrator:thread-messages', { threadId: 't1', messages: [message('m2', 'edited'), message('m3')], partial: true })
    await cache.flush()
    expect((await new WarmStartCache(file, { fs, log }).view())?.messages).toEqual([message('m1'), message('m2', 'edited'), message('m3')])
  })

  it('ignores branch names left by an earlier warm view', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache)
    await cache.flush()
    const stored = JSON.parse(await readFile(file, 'utf8'))
    stored.profiles[0][1].heads = { threads: { t1: { own: true, branch: 'outdated' } }, projects: {} }
    await writeFile(file, JSON.stringify(stored))
    const view = await new WarmStartCache(file, { fs, log }).view()
    expect(view).toMatchObject({ activeThreadId: 't1' })
    expect(view).not.toHaveProperty('heads')
  })

  it('keeps the threads\' settled states and the projects\' icons, within their limits', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache)
    cache.observe('prf_a', 'threads:updated', ['t1', 't2', 't3', 't4', 't5', 't6'].map(thread))
    // Done and Input are kept; Working, Waiting and Paused show nothing until the service says so.
    cache.observe('prf_a', 'threads:activity', { t1: 'completed', t2: 'processing', t3: 'awaiting_input', t4: 'waiting', t5: 'paused', t6: 'idle' })
    const icon = (n: number) => ({ dataUrl: `data:image/png;base64,${n}` })
    // A project without an icon is kept as such (its folder shows); one too large is left out (read when connected).
    cache.noteProjectIcon('prf_a', 'none', null)
    cache.noteProjectIcon('prf_a', 'large', { dataUrl: `data:image/png;base64,${'A'.repeat(70 * 1024)}` })
    for (let n = 0; n < 70; n += 1) cache.noteProjectIcon('prf_a', `p${n}`, icon(n))
    cache.noteAppInfo('prf_a', { platform: 'win32', repoRoot: 'C:/code', llmProvider: 'claude-subscription', deviceName: 'PC' })
    await cache.flush()

    const view = await new WarmStartCache(file, { fs, log }).view()
    expect(view?.activity).toEqual({ t1: 'completed', t3: 'awaiting_input' })
    const icons = view?.projectIcons ?? {}
    expect(icons.large).toBeUndefined()
    // At most 64, the most recently read.
    expect(Object.keys(icons)).toHaveLength(64)
    expect(icons.p69).toEqual(icon(69))
    expect(icons.p5).toBeUndefined()
    expect(view?.appInfo).toEqual({ platform: 'win32', repoRoot: 'C:/code', llmProvider: 'claude-subscription', deviceName: 'PC' })
  })

  it('shows the profile a window was bound to last, and forgets a transcript when another thread opens', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache, 'prf_a')
    showWindow(cache, 'prf_b')
    cache.observe('prf_b', 'thread:selected', { id: 't2' })
    await cache.flush()
    const view = await new WarmStartCache(file, { fs, log }).view()
    expect(view).toMatchObject({ profileId: 'prf_b', activeThreadId: 't2', messages: [] })
  })

  it('forgets a profile that was archived or removed, even when its last updates arrive after', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache, 'prf_b')
    showWindow(cache, 'prf_a')
    await cache.flush()
    const next = new WarmStartCache(file, { fs, log })
    next.forget('prf_a')
    next.observe('prf_a', 'threads:updated', [thread('late')])
    await next.flush()
    const view = await new WarmStartCache(file, { fs, log }).view()
    expect(view).toBeNull()
    expect(JSON.parse(await readFile(file, 'utf8')).profiles.map(([id]: [string]) => id)).toEqual(['prf_b'])
  })

  it('is written once updates settle, not on each update, and at least every 20 seconds while they keep coming', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    // Writes are counted in memory here, so the count is about timing alone.
    const memory: WarmStartFs = {
      readFile: () => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' })),
      writeFile: async () => { writes += 1 },
      rename: async () => undefined,
      rm: async () => undefined
    }
    const cache = new WarmStartCache(file, { fs: memory, log })
    showWindow(cache)
    // A reply streams for 30 seconds: an update every half second.
    for (let at = 0; at < 30_000; at += 500) {
      cache.observe('prf_a', 'orchestrator:thread-message-updated', { threadId: 't1', message: message('m2', `part ${at}`) })
      await vi.advanceTimersByTimeAsync(500)
    }
    await cache.flush()
    // 60 updates: one write at the 20-second mark, and the rest at the end.
    expect(writes).toBe(2)
    writes = 0
    cache.observe('prf_a', 'threads:updated', [thread('t1')])
    await vi.advanceTimersByTimeAsync(1_900)
    expect(writes).toBe(0)
    await vi.advanceTimersByTimeAsync(200)
    await cache.flush()
    expect(writes).toBe(1)
  })

  it('writes a thread that turns Done within 2 seconds, while a reply in another thread keeps streaming', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    // What each write put on disk, in memory: the app may end without quitting (no flush) right after.
    const written: string[] = []
    const memory: WarmStartFs = {
      readFile: () => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' })),
      writeFile: async (_path, data) => { written.push(data) },
      rename: async () => undefined,
      rm: async () => undefined
    }
    const cache = new WarmStartCache(file, { fs: memory, log })
    showWindow(cache)
    await cache.flush()
    written.length = 0
    const doneOnDisk = () => written.some((text) => JSON.parse(text).profiles[0][1].activity?.t2 === 'completed')
    for (let at = 0; at < 10_000; at += 500) {
      cache.observe('prf_a', 'orchestrator:thread-message-updated', { threadId: 't1', message: message('m2', `part ${at}`) })
      // Thread t2 finishes 3 seconds in; the service pushes every thread's state with each change.
      if (at >= 3_000) cache.observe('prf_a', 'threads:activity', { t1: 'processing', t2: 'completed' })
      await vi.advanceTimersByTimeAsync(500)
      if (at === 4_500) expect(doneOnDisk()).toBe(true)
    }
    // The same states pushed again are not a change: only the streaming reply is still waiting to be written.
    expect(written).toHaveLength(1)
  })

  it('keeps the newest messages within its size, then the most recent profiles', async () => {
    const big = (id: string) => message(id, 'x'.repeat(2_000))
    const cache = new WarmStartCache(file, { fs, log, maxBytes: 30_000, maxMessages: 40 })
    // More profiles than are kept: the last one shown first.
    for (const id of ['prf_1', 'prf_2', 'prf_3', 'prf_4', 'prf_5']) showWindow(cache, id, [])
    showWindow(cache, 'prf_a', Array.from({ length: 60 }, (_, index) => big(`m${index}`)))
    await cache.flush()

    const text = await readFile(file, 'utf8')
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(30_000)
    const parsed = JSON.parse(text) as { profiles: Array<[string, unknown]> }
    expect(parsed.profiles.length).toBeLessThanOrEqual(4)
    expect(parsed.profiles[0]![0]).toBe('prf_a')
    const view = await new WarmStartCache(file, { fs, log }).view()
    const ids = view!.messages.map((entry) => entry.id)
    // Fewer than were sent, and the newest of them, in order.
    expect(ids.length).toBeGreaterThan(0)
    expect(ids.length).toBeLessThan(40)
    expect(ids.at(-1)).toBe('m59')
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, index) => `m${60 - ids.length + index}`))
  })

  it('replaces an old list even when the new one is over its limit, with the threads used last', async () => {
    await writeFile(file, JSON.stringify({ version: 1, lastProfileId: 'prf_a', profiles: [['prf_a', { threads: [thread('old')] }]] }), 'utf8')
    const cache = new WarmStartCache(file, { fs, log, maxBytes: 2_000 })
    cache.noteProfile('prf_a')
    const rows = Array.from({ length: 100 }, (_, index) => ({ ...thread(`t${index}`), updatedAt: new Date(Date.UTC(2026, 10, 20, 0, index)).toISOString() }))
    cache.observe('prf_a', 'threads:updated', rows)
    await cache.flush()
    expect(Buffer.byteLength(await readFile(file, 'utf8'))).toBeLessThanOrEqual(2_000)
    const ids = (await new WarmStartCache(file, { fs, log }).view())!.threads.map((row) => row.id)
    expect(ids.length).toBeGreaterThan(1)
    expect(ids).toEqual(rows.slice(-ids.length).map((row) => row.id))
  })

  it('replaces the file whole: a write that fails leaves the last one readable and no partial file', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache)
    await cache.flush()
    failRename = true
    cache.observe('prf_a', 'thread:selected', { id: 't2' })
    await cache.flush()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be written'))
    expect(await readdir(dir)).toEqual(['warm-start.json'])
    expect(await new WarmStartCache(file, { fs, log }).view()).toMatchObject({ activeThreadId: 't1' })
  })

  it('is read once; a missing or damaged file shows nothing', async () => {
    const read = vi.spyOn(fs, 'readFile')
    const missing = new WarmStartCache(file, { fs, log })
    expect(await missing.view()).toBeNull()
    expect(await missing.view()).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
    expect(log).not.toHaveBeenCalled()

    await writeFile(file, '{"version":1,"profiles":[["prf_a",{"thr', 'utf8')
    expect(await new WarmStartCache(file, { fs, log }).view()).toBeNull()
    read.mockRestore()
  })

  it('keeps what was shown while the file was still being read', async () => {
    const first = new WarmStartCache(file, { fs, log })
    showWindow(first)
    await first.flush()
    const cache = new WarmStartCache(file, { fs, log })
    // The window is bound and its list arrives before the startup read has finished.
    void cache.load()
    cache.observe('prf_a', 'threads:updated', [thread('t9')])
    await cache.flush()
    expect((await new WarmStartCache(file, { fs, log }).view())?.threads).toEqual([thread('t9')])
  })
})

describe('the thread list it keeps', () => {
  const version = (seq: number, epoch = 'e') => ({ epoch, seq, generation: 1 })
  const row = (id: string, extra: Partial<Thread> = {}): Thread => ({ ...thread(id), order: 0, startedAt: '2026-11-20T00:00:00Z', ...extra })
  const child = (id: string, parentThreadId: string, extra: Partial<Thread> = {}) =>
    row(id, { lineage: { parentThreadId, rootThreadId: parentThreadId, relationship: 'subagent', depth: 1 } as unknown as Thread['lineage'], ...extra })
  const reply = 'What the agent said last, as one clipped line of plain text that only an open thread or its link shows.'

  /** A list as a busy profile has it: few listed threads among thousands of archived ones and subagents. */
  const busy = (): Thread[] => [
    ...Array.from({ length: 200 }, (_, index) => row(`listed-${index}`, { projectId: `p${index % 5}`, lastReply: reply, ...(index < 3 ? { pinnedAt: '2026-11-21T00:00:00Z' } : {}) })),
    ...Array.from({ length: 1_000 }, (_, index) => row(`archived-${index}`, { projectId: 'p1', archivedAt: '2026-11-22T00:00:00Z', lastReply: reply, modelOverride: { llmProvider: 'claude-subscription', model: 'opus' } as Thread['modelOverride'] })),
    ...Array.from({ length: 4_000 }, (_, index) => child(`sub-${index}`, index % 2 ? `archived-${index % 1_000}` : `listed-${index % 200}`, { lastReply: reply })),
    row('hidden', { hidden: true })
  ]

  it('is written with thousands of threads: the listed ones as they were, in their order, and the archived ones counted', async () => {
    const threads = busy()
    // As it was sent, the list alone is over the file's limit.
    expect(Buffer.byteLength(JSON.stringify(threads))).toBeGreaterThan(WARM_START_MAX_BYTES * 0.6)
    const cache = new WarmStartCache(file, { fs, log })
    cache.noteProfile('prf_a')
    cache.observe('prf_a', 'threads:updated', { threads, version: version(1) })
    await cache.flush()
    expect(Buffer.byteLength(await readFile(file, 'utf8'))).toBeLessThan(400_000)

    const saved = (await new WarmStartCache(file, { fs, log }).view())!.threads
    const listed = visibleThreads(threads)
    expect(visibleThreads(saved).map((entry) => entry.id)).toEqual(listed.map((entry) => entry.id))
    expect(saved.filter((entry) => entry.archivedAt)).toHaveLength(1_000)
    expect(saved.find((entry) => entry.id === 'listed-1')).toMatchObject({ name: 'Thread listed-1', projectId: 'p1', pinnedAt: '2026-11-21T00:00:00Z' })
    expect(saved.find((entry) => entry.id === 'hidden')?.hidden).toBe(true)
  })

  it('shows each row as the whole list does: one whose subagent waits on the person, and the parent of an open subagent', () => {
    const threads = [
      row('a'), child('a1', 'a'), child('a2', 'a1'), child('quiet', 'a'),
      row('b'), child('b1', 'b', { lastReply: reply }),
      row('c'), child('c1', 'c', { openSecretRequests: 1 }),
      row('linked', { lastReply: reply }), child('orphan', 'gone')
    ]
    const activity: ThreadActivitySnapshot = { a2: 'awaiting_input', b: 'completed', quiet: 'completed' }
    const saved = rowsAtStart(threads, activity, new Set(['b1', 'linked']))
    expect(visibleThreads(saved).map((entry) => entry.id)).toEqual(visibleThreads(threads).map((entry) => entry.id))
    expect(rollUpActivities(saved, activity).a).toBe(rollUpActivities(threads, activity).a)
    expect(nearestVisibleAncestor('b1', saved)).toBe('b')
    expect(saved.map((entry) => entry.id)).toEqual(['a', 'a1', 'a2', 'b', 'b1', 'c', 'c1', 'linked', 'orphan'])
    // The open thread's row, and one a message names, are whole.
    expect(saved.find((entry) => entry.id === 'b1')?.lastReply).toBe(reply)
    expect(saved.find((entry) => entry.id === 'linked')?.lastReply).toBe(reply)
  })

  it('follows single changes: a row, a removal and times that moved, never one older than the list', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    cache.noteProfile('prf_a')
    cache.observe('prf_a', 'threads:updated', { threads: [row('t1'), row('t2'), row('t3')], version: version(5) })
    cache.observe('prf_a', 'threads:row', { thread: row('t1', { name: 'Older name' }), version: version(4) })
    cache.observe('prf_a', 'threads:row', { thread: row('t2', { name: 'New name' }), version: version(6) })
    cache.observe('prf_a', 'threads:row', { removed: 't3', version: version(7) })
    cache.observe('prf_a', 'threads:row', { thread: row('t4'), version: version(8) })
    // A list read before those changes, arriving after them.
    cache.observe('prf_a', 'threads:updated', { threads: [row('t1'), row('t2'), row('t3')], version: version(5) })
    cache.observe('prf_a', 'threads:touched', [{ id: 't1', updatedAt: '2026-11-25T00:00:00Z' }, { id: 't2', updatedAt: '2026-11-01T00:00:00Z' }])
    await cache.flush()
    const saved = (await new WarmStartCache(file, { fs, log }).view())!.threads
    expect(saved.map((entry) => [entry.id, entry.name, entry.updatedAt])).toEqual([
      ['t1', 'Thread t1', '2026-11-25T00:00:00Z'],
      ['t2', 'New name', '2026-11-20T00:00:00Z'],
      ['t4', 'Thread t4', '2026-11-20T00:00:00Z']
    ])
  })
})

describe('the account it keeps', () => {
  const status = (extra: object) => ({ enabled: true, on: true, helper: { state: 'running' }, devices: [], approvals: [], ...extra }) as unknown as NetEngineStatus
  const signedIn = status({ plus: { configured: true, state: 'connected', linkedAccount: 'ada@example.com', plan: 'active', profile: { username: 'ada.l', avatarUrl: 'https://plus.test/a.webp', revision: 3 } } })
  const next = async () => (await new WarmStartCache(file, { fs, log }).view())?.account

  it('is the name and picture, never the email, and stays while the service does not say', async () => {
    const cache = new WarmStartCache(file, { fs, log })
    showWindow(cache)
    cache.noteAccount('prf_a', signedIn)
    // The next service, still starting: networking not on yet, then its helper without a word on the account.
    cache.noteAccount('prf_a', status({ on: false, helper: { state: 'off' } }))
    cache.noteAccount('prf_a', status({ helper: { state: 'starting' } }))
    await cache.flush()
    expect(await next()).toEqual({ configured: true, state: 'connected', profile: { username: 'ada.l', avatarUrl: 'https://plus.test/a.webp', revision: 3 } })
    expect(await readFile(file, 'utf8')).not.toContain('ada@example.com')
  })

  it('is gone at the next start for a person who signed out, whichever was read first: the file or the sign-out', async () => {
    const first = new WarmStartCache(file, { fs, log })
    showWindow(first)
    first.noteAccount('prf_a', signedIn)
    await first.flush()
    const cache = new WarmStartCache(file, { fs, log })
    void cache.load()
    cache.noteAccount('prf_a', status({ plus: { configured: true, state: 'unlinked' } }))
    await cache.flush()
    expect(await next()).toBeNull()
    expect(await readFile(file, 'utf8')).not.toContain('ada.l')
  })
})
