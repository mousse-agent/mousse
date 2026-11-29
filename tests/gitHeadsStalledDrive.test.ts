/**
 * A drive that stops answering never holds `git.heads` past its bound: a read running on it past `HEAD_ANSWER_MS`
 * (under the 3 s the side card's Retry promises) answers that the drive is not answering, at most two reads run on
 * the drive at once whatever the number of cards, and while a read there runs past its budget the drive's other reads
 * answer at once. A read's budget starts when it is admitted and its folder's volume answered: waiting behind reads
 * that answer in time, or behind another check of the volume, never fails a read or marks the drive.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import { folderHead, HEAD_ANSWER_MS, pendingHeadReads } from '../src/mms/workspace/threadHeads'
import type { GitHeadsResult } from '../src/shared/types'

const hangs = () => new Promise<void>(() => undefined)
const waits = vi.hoisted(() => ({
  started: 0,
  /** How long the folder access check takes (it has its own bound in the service). */
  access: (_path: string): Promise<void> => Promise.resolve(),
  /** How long reading the folder's Git files takes: the read the drive's budget is about. */
  answer: (_path: string): Promise<void> => new Promise(() => undefined)
}))
vi.mock('../src/mms/files/folderAccess', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/mms/files/folderAccess')>(),
  waitForFolderAccess: ([path]: string[]) => waits.access(path)
}))
vi.mock('../src/mms/git/gitHead', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/mms/git/gitHead')>(),
  folderBranch: async (path: string) => {
    waits.started++
    await waits.answer(path)
    return { repo: true, branch: 'main' }
  }
}))

const onVolume = (name: string, drive: string) =>
  process.platform === 'win32' ? `${drive}:/${name}` : `${process.platform === 'darwin' ? '/Volumes' : '/mnt'}/${name}`

beforeEach(() => {
  vi.useFakeTimers()
  waits.started = 0
  waits.access = () => Promise.resolve()
  waits.answer = hangs
})
afterEach(() => vi.useRealTimers())

const batch = (mms: unknown, params: unknown) =>
  dispatchMethod({ mms: mms as HandlerContext['mms'], globalSequence: () => 0 }, 'git.heads', params) as Promise<GitHeadsResult>
const owned = vi.fn(async (_method: string, work: () => Promise<unknown>) => work())

it('validates a malformed batch before admission and bounds a valid batch’s lifecycle lookup', async () => {
  const synchronous = vi.fn(() => { throw new Error('synchronous filesystem lookup') })
  const locate = vi.fn(() => new Promise(() => undefined))
  owned.mockClear()
  const mms = {
    runOwnedRequest: owned,
    getProfileHomeDir: () => onVolume('profile', 'R'),
    threads: { lifecycleStore: { get: synchronous }, peekThreadLocation: locate }
  }
  await expect(batch(mms, { threadIds: ['uncached'], surprise: true })).rejects.toMatchObject({ code: 'invalid_params' })
  expect(owned).not.toHaveBeenCalled()
  expect(locate).not.toHaveBeenCalled()

  const answer = batch(mms, { threadIds: ['uncached'] })
  await vi.advanceTimersByTimeAsync(HEAD_ANSWER_MS)
  expect((await answer).threads.uncached).toMatchObject({ error: expect.stringMatching(/not answering/) })
  expect(locate).toHaveBeenCalledWith('uncached')
  expect(synchronous).not.toHaveBeenCalled()
  expect(waits.started).toBe(0)
})

it('answers every folder on a stalled drive within the bound, with two reads on the drive at most', async () => {
  const folders = Array.from({ length: 50 }, (_, index) => `${onVolume('stalled', 'Q')}/repo-${index}`)
  const answers = Promise.all(folders.map((folder) => folderHead(folder)))
  await vi.advanceTimersByTimeAsync(0)
  expect(waits.started).toBe(2)
  await vi.advanceTimersByTimeAsync(HEAD_ANSWER_MS)
  const answered = await answers
  expect(HEAD_ANSWER_MS).toBeLessThan(3_000)
  expect(answered.every((answer) => 'error' in answer && /not answering/.test(answer.error))).toBe(true)
  expect(waits.started).toBe(2)

  // Asked again while the drive is still stalled: answered at once, and nothing more waits on it.
  const again = folderHead(folders[0]!)
  await vi.advanceTimersByTimeAsync(0)
  expect(await again).toMatchObject({ error: expect.stringMatching(/not answering/) })
  expect(waits.started).toBe(2)
})

it('answers the healthy volume while two admitted reads on another volume are held', async () => {
  const stalled = onVolume('independently-stalled', 'S')
  const healthy = process.cwd()
  const getProject = (id: string) => ({ path: id === 'healthy' ? healthy : `${stalled}/${id}` })
  waits.answer = (path) => path === healthy ? Promise.resolve() : hangs()
  const mms = { runOwnedRequest: owned, projects: { getProject } }
  const blocked = batch(mms, { projectIds: ['one', 'two'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(waits.started).toBe(2)

  const independent = batch(mms, { projectIds: ['healthy'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(waits.started).toBe(3)
  expect((await independent).projects.healthy).toMatchObject({ repo: true })
  await vi.advanceTimersByTimeAsync(HEAD_ANSWER_MS)
  expect((await blocked).projects.one).toMatchObject({ error: expect.stringMatching(/not answering/) })
})

it('answers at once, across batches, while both drive slots are held by reads past their budget', async () => {
  const stalled = onVolume('queue-stalled', 'T')
  const mms = {
    runOwnedRequest: owned,
    projects: { getProject: (id: string) => ({ path: `${stalled}/${id}` }) },
    getProfileHomeDir: () => stalled,
    threads: { peekThreadLocation: vi.fn() }
  }
  const blocked = batch(mms, { projectIds: ['one', 'two'] })
  await vi.advanceTimersByTimeAsync(0)
  expect(waits.started).toBe(2)
  await vi.advanceTimersByTimeAsync(HEAD_ANSWER_MS)
  await blocked

  const threadIds = ['three', 'four', 'five']
  for (let attempt = 1; attempt <= 4; attempt++) {
    const queued = batch(mms, { threadIds, attempt })
    await vi.advanceTimersByTimeAsync(0)
    expect((await queued).threads.three).toMatchObject({ error: expect.stringMatching(/not answering/) })
    expect(pendingHeadReads(stalled)).toBe(0)
    expect(waits.started).toBe(2)
  }
  expect(mms.threads.peekThreadLocation).not.toHaveBeenCalled()
})

it('a read that waits past the budget behind reads that answer in time still answers, and marks nothing', async () => {
  const folder = `${onVolume('busy', 'U')}/repo`
  // Each read takes most of its budget: the last two wait 3 s for a slot, past the budget, and run 1.5 s.
  waits.answer = () => new Promise((done) => { setTimeout(done, 1_500) })
  const answers = Promise.all(Array.from({ length: 6 }, () => folderHead(folder)))
  await vi.advanceTimersByTimeAsync(0)
  expect(waits.started).toBe(2)
  expect(pendingHeadReads(folder)).toBe(4)
  await vi.advanceTimersByTimeAsync(4_500)
  expect(await answers).toEqual(Array.from({ length: 6 }, () => ({ repo: true, branch: 'main' })))
  expect(waits.started).toBe(6)

  // Nothing marked the drive: the next read runs and answers.
  waits.answer = () => Promise.resolve()
  expect(await folderHead(folder)).toEqual({ repo: true, branch: 'main' })
})

it('a read running past its budget marks its drive until it finishes, and fails the reads waiting there', async () => {
  const folder = `${onVolume('slow', 'V')}/repo`
  const finish: Array<() => void> = []
  waits.answer = () => new Promise((done) => { finish.push(done) })
  const running = [folderHead(folder), folderHead(folder)]
  const queued = folderHead(folder)
  await vi.advanceTimersByTimeAsync(HEAD_ANSWER_MS - 1)
  expect(pendingHeadReads(folder)).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  for (const answer of [...running, queued]) expect(await answer).toMatchObject({ error: expect.stringMatching(/not answering/) })
  expect(pendingHeadReads(folder)).toBe(0)
  // While the late reads run, a new read answers at once without touching the drive; a Retry has no free slot either.
  expect(await folderHead(folder)).toMatchObject({ error: expect.stringMatching(/not answering/) })
  expect(waits.started).toBe(2)

  // The late reads finish after all: the drive is read again at once, with no penalty time.
  for (const done of finish) done()
  await vi.advanceTimersByTimeAsync(0)
  waits.answer = () => Promise.resolve()
  expect(await folderHead(folder)).toEqual({ repo: true, branch: 'main' })
  expect(waits.started).toBe(3)
})

it('a read that waits behind another check of its volume still answers: only its own read counts against the budget', async () => {
  const folder = `${onVolume('checked', 'W')}/repo`
  // The volume's access check is held 2.4 s behind an earlier check (on Windows, a slow `realpath`), then answers.
  waits.access = () => new Promise((done) => { setTimeout(done, 2_400) })
  waits.answer = () => Promise.resolve()
  const answer = folderHead(folder)
  await vi.advanceTimersByTimeAsync(2_400)
  expect(await answer).toEqual({ repo: true, branch: 'main' })

  // An access check that fails says why: the service's own answer that the volume is not answering.
  waits.access = () => Promise.reject(new Error('The drive or folder at W: is not answering.'))
  expect(await folderHead(folder)).toEqual({ error: 'The drive or folder at W: is not answering.' })
})
