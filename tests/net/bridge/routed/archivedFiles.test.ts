/**
 * Settings → Storage → "Remove from archived threads…": the files kept with archived threads go, a person's and an
 * agent's, and then say so.
 *
 * Inputs, as the tests below:
 * - which threads: archived, not archived, the subagent of an archived one, a fork that has the same file (a second name);
 * - which files: kept before the archive, put there since (a message being sent now), an agent's whose original is still there;
 * - who opens one after: a window here, another computer, a fork made after;
 * - a folder of files swapped for a link to elsewhere; a caller that is not a window; the thread brought back halfway.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ dialog: {}, shell: {} }))

import { threadFileRemoved } from '../../../../src/main/localFiles'
import { checkHandedFiles } from '../../../../src/mms/handedFiles/attach'
import { lineageForChild } from '../../../../src/mms/data/subagentLineage'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { removeArchivedFiles } from '../../../../src/mms/threadFiles/archivedFiles'
import { forkThreadFiles, keepAttachedFile } from '../../../../src/mms/threadFiles/keepCopy'
import type { HandedFile, HandedFileNow } from '../../../../src/shared/handedFiles'
import type { ArchivedThreadFiles, StorageUsageSnapshot } from '../../../../src/shared/storage'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

let folder: string
afterEach(async () => {
  await cleanup()
  rmSync(folder, { recursive: true, force: true })
})

/** Kept an hour ago, so before any archive of a test. */
const EARLIER = new Date(Date.now() - 3_600_000)

async function threads() {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'archived files ')))
  const owner = await routedOwner()
  const { mms } = owner.f
  /** Why another computer is refused. */
  const refused = async (method: string, params: Record<string, unknown>) => {
    const reply = await owner.call(method, params)
    return reply.ok ? undefined : reply.error
  }
  const call = <T>(method: string, params: Record<string, unknown> = {}, clientType = 'gui') =>
    dispatchMethod({ mms, globalSequence: () => 0, connection: { clientType } } as never, method as never, params) as Promise<T>
  const dirOf = (threadId: string) => mms.threads.getThreadDir(threadId)
  /** A thread with a file of the person's and one of its agent's, both gone from where they were unless `original`. */
  const withFiles = async (name: string, options: { original?: boolean; subagentOf?: string } = {}) => {
    const { subagentOf } = options
    const { id } = mms.threads.createThread(name, undefined, undefined, subagentOf ? { ownerThreadId: subagentOf, lineage: lineageForChild({ id: subagentOf }) } : {})
    const [plan, report] = [join(folder, `${name}-plan.txt`), join(folder, `${name}-report.md`)]
    writeFileSync(plan, `${name} plan`.repeat(1000))
    writeFileSync(report, `${name} report`.repeat(2000))
    const sent = await keepAttachedFile({ threadId: id, threadDir: dirOf(id), path: plan })
    const { files } = await checkHandedFiles({ files: [{ path: report }] }, { held: [], threadDir: dirOf(id), newId: () => 'hf_1' })
    rmSync(plan)
    if (!options.original) rmSync(report)
    const handed = files[0]!
    const kept = join(dirOf(id), 'shown-files', ...handed.kept!.split('/'))
    for (const path of [sent, kept]) utimesSync(path, EARLIER, EARLIER)
    mms.orchestrator.getOrCreateSession(id).messages = [{ id: 'm-1', role: 'assistant', content: 'Here.', timestamp: EARLIER.toISOString(), handedFiles: [handed] }] as never
    return { id, sent, kept, handed }
  }
  const archive = (threadId: string, archived = true) => call('threads.archive', { threadId, archived })
  const now = async (threadId: string) => ((await call<{ files: HandedFileNow[] }>('thread.handedFileStates', { threadId, messageId: 'm-1' })).files[0]!)
  return { mms, refused, call, dirOf, withFiles, archive, now }
}

const there = (...files: Array<{ sent: string; kept: string }>) => files.map(({ sent, kept }) => [existsSync(sent), existsSync(kept)])

it('takes the files of archived threads and their subagents only, as large as said, and each then says so', async () => {
  const w = await threads()
  const [old, open] = [await w.withFiles('old'), await w.withFiles('open')]
  const child = await w.withFiles('child', { subagentOf: old.id })
  expect(await w.call('storage.archivedFiles')).toEqual({ bytes: 0, files: 0 })
  await w.archive(old.id)

  // The size said is the files' own, which Disk usage counts for these threads, with the folders they are in, apart from
  // the rest of the threads.
  const usage = await w.call<StorageUsageSnapshot>('storage.usage', { refresh: true })
  const counted = (threadId: string) => usage.entries.find((entry) => entry.part === 'thread-files' && entry.threadId === threadId)?.bytes
  const size = await w.call<ArchivedThreadFiles>('storage.archivedFiles')
  const taken = [old, child].flatMap(({ sent, kept }) => [sent, kept]).map((path) => lstatSync(path)).reduce((sum, info) => sum + (process.platform === 'win32' ? info.size : info.blocks * 512), 0)
  expect(size).toEqual({ bytes: taken, files: 4 })
  expect(size.bytes).toBeGreaterThan(0)
  expect(counted(old.id)).toBeGreaterThanOrEqual(size.bytes)
  expect(counted(open.id)).toBeGreaterThan(0)

  await expect(w.call('storage.removeArchivedFiles', {}, 'cli')).rejects.toMatchObject({ code: 'forbidden' })
  expect(await w.call('storage.removeArchivedFiles')).toEqual(size)
  expect(there(old, child, open)).toEqual([[false, false], [false, false], [true, true]])
  expect(await w.call('storage.archivedFiles')).toEqual({ bytes: 0, files: 0 })

  // Here, and from another computer.
  expect(await threadFileRemoved(old.sent)).toBe(true)
  expect(await threadFileRemoved(open.sent)).toBe(false)
  expect(await w.now(old.id)).toEqual({ id: 'hf_1', state: 'gone', removed: true })
  expect((await w.refused('thread.attachedFile', { threadId: old.id, path: old.sent }))).toMatchObject({ code: 'file_not_found', message: 'old-plan.txt was removed to free space.', details: { reason: 'removed' } })
  expect((await w.refused('thread.handedFile', { threadId: old.id, messageId: 'm-1', fileId: 'hf_1' }))).toMatchObject({ code: 'file_gone', message: 'old-report.md was removed to free space.', details: { reason: 'removed' } })
  // A file that is gone from a thread nothing was removed from does not.
  rmSync(open.sent)
  rmSync(open.kept)
  expect(await threadFileRemoved(open.sent)).toBe(false)
  expect(await w.now(open.id)).toEqual({ id: 'hf_1', state: 'gone' })
})

it('leaves an agent\'s file that still opens where it was, and one put there since the archive', async () => {
  const w = await threads()
  const old = await w.withFiles('old', { original: true })
  await w.archive(old.id)
  // A message being sent to the archived thread: its file is kept first, then the message brings the thread back.
  writeFileSync(join(folder, 'new.txt'), 'new')
  const fresh = await keepAttachedFile({ threadId: old.id, threadDir: w.dirOf(old.id), path: join(folder, 'new.txt') })
  utimesSync(fresh, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
  expect(await w.call('storage.removeArchivedFiles')).toMatchObject({ files: 2 })
  expect(there(old)).toEqual([[false, false]])
  expect(readFileSync(fresh, 'utf8')).toBe('new')
  expect(await threadFileRemoved(fresh)).toBe(false)
  expect(await w.now(old.id)).toMatchObject({ state: 'ready', path: old.handed.path })
})

it('leaves a file a fork that is not archived has too, which would free nothing, until that is archived', async () => {
  const w = await threads()
  const source = await w.withFiles('source')
  const fork = w.mms.threads.createThread('Fork')
  await forkThreadFiles({ threadId: source.id, threadDir: w.dirOf(source.id) }, { threadId: fork.id, threadDir: w.dirOf(fork.id) }, [{ id: 'm-1', role: 'assistant', content: 'Here.', handedFiles: [source.handed] } as never])
  await w.archive(source.id)
  expect(await w.call('storage.removeArchivedFiles')).toMatchObject({ files: 1 })
  expect(there(source)).toEqual([[false, true]])
  await w.archive(fork.id)
  expect(await w.call('storage.removeArchivedFiles')).toMatchObject({ files: 1 })
  expect(there(source)).toEqual([[false, false]])
  // A fork made after says why the file is gone from it as well.
  const later = w.mms.threads.createThread('Later')
  await forkThreadFiles({ threadId: source.id, threadDir: w.dirOf(source.id) }, { threadId: later.id, threadDir: w.dirOf(later.id) }, [{ id: 'm-1', role: 'assistant', content: 'Here.', handedFiles: [source.handed] } as never])
  w.mms.orchestrator.getOrCreateSession(later.id).messages = [{ id: 'm-1', role: 'assistant', content: 'Here.', timestamp: EARLIER.toISOString(), handedFiles: [source.handed as HandedFile] }] as never
  expect(await w.now(later.id)).toEqual({ id: 'hf_1', state: 'gone', removed: true })
})

it('takes nothing through a link, and nothing more from a thread brought back meanwhile', async () => {
  const w = await threads()
  const [linked, back] = [await w.withFiles('linked'), await w.withFiles('back')]
  // The folder of the thread's files is a link to one elsewhere.
  const elsewhere = join(folder, 'elsewhere')
  renameSync(join(w.dirOf(linked.id), 'shown-files'), elsewhere)
  symlinkSync(elsewhere, join(w.dirOf(linked.id), 'shown-files'), process.platform === 'win32' ? 'junction' : 'dir')
  mkdirSync(join(folder, 'outside'))
  writeFileSync(join(folder, 'outside', 'mine.txt'), 'mine')
  utimesSync(join(folder, 'outside', 'mine.txt'), EARLIER, EARLIER)
  symlinkSync(join(folder, 'outside', 'mine.txt'), join(dirname(linked.sent), 'a-link.txt'))
  for (const { id } of [linked, back]) await w.archive(id)
  const get = w.mms.threads.getThread.bind(w.mms.threads)
  let looks = 0
  // Listed as archived (the two threads' files are found), then back in use when its first file is to go.
  const threadsNow = {
    listAllThreads: () => w.mms.threads.listAllThreads(),
    getThreadDir: (id: string) => w.dirOf(id),
    getThread: (id: string) => { const thread = get(id); if (id !== back.id) return thread; looks += 1; return { ...thread!, archivedAt: undefined } }
  }
  expect(await removeArchivedFiles(threadsNow)).toMatchObject({ files: 1 })
  expect(looks).toBeGreaterThan(0)
  expect(there(linked, back)).toEqual([[false, true], [true, true]])
  expect(readFileSync(join(folder, 'outside', 'mine.txt'), 'utf8')).toBe('mine')
})
