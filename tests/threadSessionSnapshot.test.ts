/**
 * What a send's session load reads off the event loop (`ThreadDataStore.readSessionSnapshot`): the thread as committed,
 * after its own saves, with no request to the write worker. When the thread changed while it was read, or needs a write
 * before it can be read (an older build's writes kept aside), there is no snapshot and the session loads the synchronous
 * way, which reads it as it is now.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { existingThreadDbClient, ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import type { ChatMessage } from '../src/shared/types'

const homes: string[] = []
const stores: ThreadDataStore[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const threads of stores.splice(0)) {
    threads.finishBackgroundSaves()
    await threads.flushSearchIndex()
    // Windows removes no file a connection still holds.
    threads.quiesceAllThreadStorage()
  }
  await existingThreadDbClient()?.closeIndex()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function open(sqlite = true, path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-session-snapshot-')))) {
  if (!homes.includes(path)) homes.push(path)
  const threads = new ThreadDataStore(new ProjectManager(path), path, { profileId: 'snapshot-test', allowLegacyProjectData: false })
  threads.setSqliteStoreEnabled(sqlite)
  stores.push(threads)
  return { threads, path }
}

const message = (id: string): ChatMessage => ({ id, role: 'user', content: id, timestamp: '2026-12-01T00:00:00.000Z' }) as ChatMessage
const ids = (messages: readonly ChatMessage[]) => messages.map((item) => item.id)

/** A started thread with saved messages and a task. */
function savedThread(threads: ThreadDataStore, messages: string[] = ['m0']): { id: string; dir: string } {
  const id = threads.createThread('Saved', undefined, undefined, { started: true }).id
  threads.mutateThreadData(id, () => ({ messages: messages.map(message), tasks: [{ id: 't1', description: 'task', status: 'completed', createdAt: 'now' }] }))
  return { id, dir: threads.getThreadDir(id) }
}

/** Writes the thread the way another process would: its own client and copy. */
async function writeElsewhere(dir: string, add: string): Promise<void> {
  const other = new ThreadDbStore(new ThreadDbClient({ script: null }))
  other.save(dir, { messages: [...other.load(dir).messages, message(add)] })
  await other.client.close()
}

async function replaceDatabase(threads: ThreadDataStore, dir: string): Promise<void> {
  threads.quiesceAllThreadStorage()
  rmSync(join(dir, 'thread.db'))
  for (const extra of ['thread.db-wal', 'thread.db-shm']) rmSync(join(dir, extra), { force: true })
  const fresh = new ThreadDbClient({ script: null })
  try {
    fresh.callSync('create', dir)
    new ThreadDbStore(fresh).save(dir, { messages: [message('replaced')] })
  } finally {
    await fresh.close()
  }
}

/** Runs `action` once, right after the read worker answered the thread's first read and before the answer is used. */
function whileRead(action: () => unknown): void {
  const call = ThreadDbClient.prototype.call
  let done = false
  vi.spyOn(ThreadDbClient.prototype, 'call').mockImplementation(function (this: ThreadDbClient, ...args) {
    const answer = call.apply(this, args as Parameters<typeof call>)
    if (done || !['info', 'load', 'changes'].includes(args[0] as string)) return answer
    done = true
    return answer.then(async (value) => { await action(); return value })
  })
}

/** Counts requests to the write worker (`callSync`). */
function writerCalls(): () => number {
  const spy = vi.spyOn(ThreadDbClient.prototype, 'callSync')
  return () => spy.mock.calls.length
}

const reads = [
  { case: 'a thread not in memory', warm: false },
  { case: 'a thread in memory', warm: true }
]
for (const row of reads) {
  it(`reads ${row.case} without asking the write worker`, async () => {
    const { threads } = open()
    const { id } = savedThread(threads, ['m0', 'm1'])
    threads.forgetThreadData(id)
    if (row.warm) await threads.warmThread(id)
    const calls = writerCalls()
    const snapshot = await threads.readSessionSnapshot(id)
    expect(calls()).toBe(0)
    expect(ids(snapshot!.data.messages)).toEqual(['m0', 'm1'])
    expect(snapshot!.work.tasks.map((task) => task.id)).toEqual(['t1'])
    expect(threads.isSessionSnapshotCurrent(snapshot!)).toBe(true)
  })
}

// What changed on disk before the read: the snapshot has it.
const before = [
  { case: 'another process wrote since it was read', change: async (_t: ThreadDataStore, dir: string) => writeElsewhere(dir, 'other'), expected: ['m0', 'other'] },
  {
    case: 'its database was replaced since it was read',
    change: replaceDatabase,
    expected: ['replaced']
  },
  {
    case: 'its own background save was made just before',
    change: (threads: ThreadDataStore, _dir: string, id: string) => { void threads.mutateThreadDataInBackground(id, (current) => ({ messages: [...current.messages, message('own')] })) },
    expected: ['m0', 'own']
  }
]
for (const row of before) {
  it(`reads what was committed when ${row.case}`, async () => {
    const { threads } = open()
    const { id, dir } = savedThread(threads)
    await threads.warmThread(id)
    await row.change(threads, dir, id)
    const snapshot = await threads.readSessionSnapshot(id)
    expect(ids(snapshot!.data.messages)).toEqual(row.expected)
  })
}

// What changes while the read worker reads: no snapshot, and the synchronous load that follows has the change.
// `warm`: whether the thread is in memory when the read starts (each row lists where the change can happen).
const during = [
  { case: 'a save of the thread', warm: [false, true], run: (t: ThreadDataStore, id: string) => t.mutateThreadData(id, (current) => ({ messages: [...current.messages, message('during')] })), expected: ['m0', 'during'] },
  { case: 'a background save of the thread', warm: [false, true], run: (t: ThreadDataStore, id: string) => { void t.mutateThreadDataInBackground(id, (current) => ({ messages: [...current.messages, message('during')] })) }, expected: ['m0', 'during'] },
  { case: 'another load of the thread', warm: [false], run: (t: ThreadDataStore, id: string) => t.loadThreadData(id), expected: ['m0'] },
  { case: 'the thread released from memory', warm: [true], run: (t: ThreadDataStore, id: string) => t.forgetThreadData(id), expected: ['m0'] },
  { case: 'an export to JSON files', warm: [false, true], run: (t: ThreadDataStore, id: string) => expect(t.exportThreadToJson(id).exported).toBe(true), expected: ['m0'] }
]
for (const row of during) for (const warm of row.warm) {
  it(`drops what it read when ${row.case} happens during the read (${warm ? 'in memory' : 'not in memory'})`, async () => {
    const { threads } = open()
    const { id } = savedThread(threads)
    threads.forgetThreadData(id)
    if (warm) await threads.warmThread(id)
    whileRead(() => row.run(threads, id))
    expect(await threads.readSessionSnapshot(id)).toBeUndefined()
    threads.finishBackgroundSaves()
    expect(ids(threads.loadThreadData(id).messages)).toEqual(row.expected)
  })
}

it('refreshes again on the reader when another process commits after it answers', async () => {
  const { threads } = open()
  const { id, dir } = savedThread(threads)
  await threads.warmThread(id)
  whileRead(() => writeElsewhere(dir, 'during'))
  const snapshot = await threads.readSessionSnapshot(id)
  expect(ids(snapshot!.data.messages)).toEqual(['m0', 'during'])
  expect(threads.isSessionSnapshotCurrent(snapshot!)).toBe(true)
})

it('keeps the snapshot when a reader creates an empty WAL', async () => {
  const { threads } = open()
  const { id, dir } = savedThread(threads)
  threads.quiesceAllThreadStorage()
  whileRead(() => writeFileSync(join(dir, 'thread.db-wal'), ''))
  const snapshot = await threads.readSessionSnapshot(id)
  expect(ids(snapshot!.data.messages)).toEqual(['m0'])
  expect(threads.isSessionSnapshotCurrent(snapshot!)).toBe(true)
})

it('does not merge a delta from a replaced database into the old cache', async () => {
  const { threads } = open()
  const { id, dir } = savedThread(threads, ['m0', 'm1'])
  await threads.warmThread(id)
  await writeElsewhere(dir, 'other')
  whileRead(() => replaceDatabase(threads, dir))
  expect(await threads.readSessionSnapshot(id)).toBeUndefined()
  expect(ids(threads.loadThreadData(id).messages)).toEqual(['replaced'])
})

it('leaves a thread an older build wrote after its import to the synchronous load, which keeps those writes aside', async () => {
  const { threads, path } = open(false)
  const id = threads.createThread('Old', undefined, undefined, { started: true }).id
  threads.mutateThreadData(id, () => ({ messages: [message('m1')] }))
  const dir = threads.getThreadDir(id)
  const imported = open(true, path).threads
  expect(await imported.importThreadStorage(id)).toMatchObject({ status: 'imported' })
  // Unchanged JSON files beside the database: the snapshot is read, and nothing is kept aside.
  const reopened = open(true, path).threads
  const calls = writerCalls()
  expect(ids((await reopened.readSessionSnapshot(id))!.data.messages)).toEqual(['m1'])
  expect(calls()).toBe(0)
  expect(existsSync(join(dir, 'legacy-json'))).toBe(false)
  // An older build only knows the JSON files.
  writeFileSync(join(dir, 'conversation-state.json'), JSON.stringify({ schemaVersion: 1, messages: [message('m1'), message('old')] }))
  const restarted = open(true, path).threads
  expect(await restarted.readSessionSnapshot(id)).toBeUndefined()
  expect(ids(restarted.loadThreadData(id).messages)).toEqual(['m1'])
  expect(readdirSync(join(dir, 'legacy-json'))).toHaveLength(1)
})

it('preserves a legacy write that lands while the transcript is loading', async () => {
  const { threads, path } = open(false)
  const id = threads.createThread('Old', undefined, undefined, { started: true }).id
  threads.mutateThreadData(id, () => ({ messages: [message('m1')] }))
  const dir = threads.getThreadDir(id)
  const imported = open(true, path).threads
  expect(await imported.importThreadStorage(id)).toMatchObject({ status: 'imported' })

  const reopened = open(true, path).threads
  const legacy = JSON.stringify({ schemaVersion: 1, messages: [message('m1'), message('old-write')] })
  whileRead(() => writeFileSync(join(dir, 'conversation-state.json'), legacy))

  expect(await reopened.readSessionSnapshot(id)).toBeUndefined()
  expect(ids(reopened.loadThreadData(id).messages)).toEqual(['m1'])
  const backupRoot = join(dir, 'legacy-json')
  const [backup] = readdirSync(backupRoot)
  expect(readFileSync(join(backupRoot, backup, 'conversation-state.json'), 'utf8')).toBe(legacy)
})

it('leaves a thread still on JSON files to the synchronous load', async () => {
  const { threads } = open(false)
  const { id } = savedThread(threads)
  expect(await threads.readSessionSnapshot(id)).toBeUndefined()
  expect(ids(threads.loadThreadData(id).messages)).toEqual(['m0'])
})
