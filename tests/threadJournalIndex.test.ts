/**
 * A thread journal's records, its per-operation and per-type lookups, its receipts and its open operations come without
 * reparsing its history, and still give what a full read gives when another process writes to the same folder. A turn
 * on a long thread reads only the records written since the last turn, and `actions.json` only when it changed.
 */
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile as readRecord } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ChangeReceiptService } from '../src/mms/actions/ChangeReceiptService'
import { ThreadJournal, type ThreadJournalRecord } from '../src/mms/data/ThreadJournal'
import type { ChangeReceipt } from '../src/shared/threadActions'

vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>()
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), readdirSync: vi.fn(actual.readdirSync), openSync: vi.fn(actual.openSync) }
})

vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function thread(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mousse-journal-index-')); roots.push(directory)
  return directory
}
const name = (sequence: number) => `${String(sequence).padStart(16, '0')}.json`
/** What another process leaves in the folder: a whole record under its own sequence. */
function outside(directory: string, sequence: number, operationId: string, state: ThreadJournalRecord['state'] = 'running', operationType = 'fixture', details?: unknown): void {
  mkdirSync(join(directory, 'journal'), { recursive: true })
  writeFileSync(join(directory, 'journal', name(sequence)), JSON.stringify({ schemaVersion: 1, sequence, operationId, operationType, state, createdAt: '2026-01-01T00:00:00.000Z', ...(details ? { details } : {}) }))
}
const receipt = (id: string, operationId: string, generation: number) => ({ id, operationId, generation, kind: 'checkpoint', workspaceId: 'w', actor: { kind: 'main' }, beforeSha: 'a', afterSha: 'b', introducedCommits: [], contributions: [], retainedRefs: [], externalEffects: [], createdAt: '2026-01-01T00:00:00.000Z' })
/** The reference: every record file read in name order, as the journal did before it kept an index. */
function diskRecords(directory: string): ThreadJournalRecord[] {
  let names: string[]
  try { names = readdirSync(join(directory, 'journal')).filter((item) => /^\d{16}\.json$/.test(item)).sort() } catch { return [] }
  return names.map((item) => JSON.parse(readFileSync(join(directory, 'journal', item), 'utf8')) as ThreadJournalRecord)
}
function fullRead(directory: string): [string, ThreadJournalRecord][] {
  const latest = new Map<string, ThreadJournalRecord>()
  for (const record of diskRecords(directory)) latest.set(record.operationId, record)
  return [...latest.entries()]
}
/** `ChangeReceiptService.list` as it was: each receipt by id, the latest record winning, in first-seen order. */
function diskReceipts(directory: string): ChangeReceipt[] {
  const receipts = new Map<string, ChangeReceipt>()
  for (const record of diskRecords(directory)) {
    const found = (record.details as { receipt?: ChangeReceipt } | undefined)?.receipt
    if (found?.id) receipts.set(found.id, found)
  }
  return [...receipts.values()]
}

// The inputs: who writes (this journal, another process), what happens to the folder (missing, gap, removed record,
// replaced folder, a record still being written), the order an operation's records arrive in, and receipts (a new
// one, the same id recorded again).
const rows: { case: string; act: (directory: string, journal: ThreadJournal) => void }[] = [
  { case: 'no journal folder yet', act: () => undefined },
  { case: 'appends through this journal', act: (_, journal) => { journal.append({ operationId: 'a', operationType: 'fixture', state: 'running' }); journal.append({ operationId: 'b', operationType: 'fixture', state: 'running' }) } },
  { case: 'an operation settles later and keeps its first place', act: (directory, journal) => { outside(directory, 3, 'a', 'completed'); journal.append({ operationId: 'c', operationType: 'fixture', state: 'prepared' }) } },
  { case: 'another process appends after the index was read', act: (directory) => outside(directory, 5, 'd') },
  { case: 'a receipt from this journal and one from another process', act: (directory, journal) => { journal.append({ operationId: 'r1', operationType: 'change-checkpoint', state: 'git_applied', details: { receipt: receipt('R1', 'r1', 1) } }); outside(directory, 7, 'r2', 'git_applied', 'change-checkpoint', { receipt: receipt('R2', 'r2', 2) }) } },
  { case: 'the same receipt id recorded again keeps its first place with the latest value', act: (directory) => outside(directory, 8, 'r1', 'completed', 'change-checkpoint', { receipt: { ...receipt('R1', 'r1', 3), afterSha: 'c' } }) },
  { case: 'a gap in the sequence', act: (directory) => outside(directory, 9, 'e', 'completed') },
  { case: 'an earlier record is removed', act: (directory) => unlinkSync(join(directory, 'journal', name(2))) },
  { case: 'an earlier record is removed and one appended', act: (directory) => { unlinkSync(join(directory, 'journal', name(3))); outside(directory, 10, 'f') } },
  { case: 'the folder is replaced with the same names', act: (directory) => { rmSync(join(directory, 'journal'), { recursive: true }); for (const sequence of [1, 4, 5, 9, 10]) outside(directory, sequence, `new-${sequence}`, 'cancelled') } },
  { case: 'the folder is removed', act: (directory) => rmSync(join(directory, 'journal'), { recursive: true }) }
]

const TERMINAL = ['completed', 'failed', 'cancelled']

it('gives the same records, lookups, receipts and open operations, in the same order, as a full read after each change to the folder', () => {
  const directory = thread(); const journal = new ThreadJournal(directory)
  for (const row of rows) {
    row.act(directory, journal)
    const disk = diskRecords(directory)
    expect(journal.list(), row.case).toEqual(disk)
    expect([...journal.latestByOperation().entries()], row.case).toEqual(fullRead(directory))
    expect(journal.unsettled(), row.case).toEqual(fullRead(directory).map(([, record]) => record).filter((record) => !TERMINAL.includes(record.state)))
    for (const [operationId, record] of fullRead(directory)) {
      expect(journal.history(operationId), row.case).toEqual(disk.filter((item) => item.operationId === operationId))
      expect(journal.latestOf(operationId), row.case).toEqual(record)
    }
    expect(journal.ofTypes('change-checkpoint', 'fixture'), row.case).toEqual(disk)
    expect(new ChangeReceiptService(directory, { readOnly: true }).list(), row.case).toEqual(diskReceipts(directory))
    expect(journal.receiptRecords(), row.case).toEqual(disk.flatMap((record) => (record.details as { receipt?: ChangeReceipt } | undefined)?.receipt ?? []))
    expect(journal.latestSequence(), row.case).toBe(disk.length ? Math.max(...disk.map((record) => record.sequence)) : 0)
  }
})

it('a record another process writes while the folder is being read is found by the next read', async () => {
  const directory = thread(); const journal = new ThreadJournal(directory)
  outside(directory, 1, 'a', 'git_applied', 'change-checkpoint', { receipt: receipt('R1', 'a', 1) })
  expect(journal.list()).toHaveLength(1)
  const { readdirSync: listed } = await vi.importActual<typeof import('node:fs')>('node:fs')
  // The other process creates sequence 2 just after this read listed the folder.
  vi.mocked(fs.readdirSync).mockImplementationOnce(((path: fs.PathLike) => {
    const names = listed(path)
    outside(directory, 2, 'b', 'git_applied', 'change-checkpoint', { receipt: receipt('R2', 'b', 2) })
    return names
  }) as typeof fs.readdirSync)
  expect(new ChangeReceiptService(directory).list().map((item) => item.id)).toEqual(['R1'])
  expect(new ChangeReceiptService(directory).list().map((item) => item.id)).toEqual(['R1', 'R2'])
  expect(journal.unsettled().map((record) => record.operationId)).toEqual(['a', 'b'])
})

it('throws on a record another process is still writing, as a full read does, and reads it once it is whole', () => {
  const directory = thread(); const journal = new ThreadJournal(directory)
  outside(directory, 1, 'a'); journal.latestByOperation()
  writeFileSync(join(directory, 'journal', name(2)), '')
  expect(() => journal.latestByOperation()).toThrow(SyntaxError)
  expect(() => journal.list()).toThrow(SyntaxError)
  expect(() => new ChangeReceiptService(directory).list()).toThrow(SyntaxError)
  expect(() => journal.unsettled()).toThrow(SyntaxError)
  // The sequence comes from the file names, so the next append does not trip over the unfinished record.
  expect(journal.append({ operationId: 'c', operationType: 'fixture', state: 'running' }).sequence).toBe(3)
  outside(directory, 2, 'b')
  expect([...journal.latestByOperation().keys()]).toEqual(['a', 'b', 'c'])
  expect(journal.list().map((record) => record.operationId)).toEqual(['a', 'b', 'c'])
  expect(journal.unsettled().map((record) => record.operationId)).toEqual(['a', 'b', 'c'])
})

it('an append that loses the race to another process takes the next free sequence', async () => {
  const directory = thread(); const journal = new ThreadJournal(directory)
  outside(directory, 1, 'a')
  const { readdirSync: listed } = await vi.importActual<typeof import('node:fs')>('node:fs')
  // The other process creates sequence 2 between this journal's guess (from the names it listed) and its exclusive create.
  vi.mocked(fs.readdirSync).mockImplementationOnce(((path: fs.PathLike) => {
    const names = listed(path)
    outside(directory, 2, 'theirs')
    return names
  }) as typeof fs.readdirSync)
  expect(journal.append({ operationId: 'ours', operationType: 'fixture', state: 'running' }).sequence).toBe(3)
  expect([...journal.latestByOperation().keys()]).toEqual(['a', 'theirs', 'ours'])
})

/** Record files read synchronously so far: what holds the event loop. */
const syncReads = (): number => vi.mocked(fs.readFileSync).mock.calls.filter(([path]) => /\d{16}\.json$/.test(String(path))).length

// What can happen to the folder between two reads ahead, or while one runs.
const aheadRows: { case: string; before?: (directory: string, journal: ThreadJournal) => void; during?: (directory: string) => void; syncReads: number }[] = [
  { case: 'nothing was read before', syncReads: 0 },
  { case: 'some records are already held', before: (directory, journal) => { journal.list(); outside(directory, 41, 'new') }, syncReads: 0 },
  { case: 'another process appends while it reads', during: (directory) => outside(directory, 41, 'late'), syncReads: 1 },
  { case: 'the folder was replaced since the index was read', before: (directory, journal) => { journal.list(); rmSync(join(directory, 'journal'), { recursive: true }); for (let at = 1; at <= 40; at += 1) outside(directory, at, `new-${at}`) }, syncReads: 0 }
]

for (const row of aheadRows) {
  it(`a read ahead gives what a full read gives, without reading its records on the event loop: ${row.case}`, async () => {
    const directory = thread(); const journal = new ThreadJournal(directory)
    for (let at = 1; at <= 40; at += 1) outside(directory, at, `op-${at % 7}`, at % 3 ? 'running' : 'completed')
    row.before?.(directory, journal)
    const reads = syncReads()
    const { readFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    // Once the first record is read, the folder has been listed.
    if (row.during) vi.mocked(readRecord).mockImplementationOnce((async (path: string) => { row.during!(directory); return readFile(path, 'utf8') }) as unknown as typeof readRecord)
    await journal.readAhead()
    const records = journal.list()
    expect(syncReads() - reads).toBeLessThanOrEqual(row.syncReads)
    expect(records).toEqual(diskRecords(directory))
    expect(journal.unsettled()).toEqual(fullRead(directory).map(([, record]) => record).filter((record) => !TERMINAL.includes(record.state)))
  })
}

it('records read ahead from a folder replaced meanwhile are never folded into the new one', async () => {
  const directory = thread(); const journal = new ThreadJournal(directory)
  outside(directory, 1, 'old')
  const { readFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(readRecord).mockImplementationOnce((async (path: string) => {
    const text = await readFile(path, 'utf8')
    fs.renameSync(join(directory, 'journal'), join(directory, 'moved'))
    outside(directory, 1, 'new')
    return text
  }) as unknown as typeof readRecord)
  await journal.readAhead()
  expect(readRecord).toHaveBeenCalled()
  expect(journal.list().map((record) => record.operationId)).toEqual(['new'])
})

it('a read ahead that meets a missing folder or an unfinished record fails nothing, and the record still throws where it is needed', async () => {
  const directory = thread(); const journal = new ThreadJournal(directory)
  await expect(journal.readAhead()).resolves.toBeUndefined()
  expect(journal.list()).toEqual([])
  outside(directory, 1, 'a')
  writeFileSync(join(directory, 'journal', name(2)), '{"schemaVersion":1')
  await expect(journal.readAhead()).resolves.toBeUndefined()
  expect(() => journal.unsettled()).toThrow(SyntaxError)
  outside(directory, 2, 'b')
  await journal.readAhead()
  expect(journal.unsettled().map((record) => record.operationId)).toEqual(['a', 'b'])
})

it('two callers share one read ahead', async () => {
  const directory = thread()
  outside(directory, 1, 'a')
  const first = new ThreadJournal(directory).readAhead()
  expect(new ThreadJournal(directory, { readOnly: true }).readAhead()).toBe(first)
  await first
})
