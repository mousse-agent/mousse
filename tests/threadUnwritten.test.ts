/** A thread that keeps no words (`Thread.unwritten`): what is said on it is in no file, while it runs and after a restart. */
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import type { ChatMessage, ThreadData } from '../src/shared/types'

const WORD = 'canary-word'
let home: string
let store: ThreadDataStore
const open = () => new ThreadDataStore(new ProjectManager(home), home)
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'thread-unwritten-'))); store = open() })
afterEach(async () => { await store.closeSearchIndex(); store.closeThreadStorage(); rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) })

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path] })
const onDisk = () => files(home).filter((path) => readFileSync(path).includes(WORD))
const at = '2026-12-23T00:00:00.000Z'
const said = (n: number, more: Partial<ChatMessage> = {}) => ({ id: `m${n}`, role: n % 2 ? 'user' : 'assistant', content: `${WORD} ${n}`, timestamp: at, turnId: 'run-1', ...more }) as ChatMessage
const talk = () => [said(1), said(2, { kind: 'tool_call', toolCall: { toolName: 'web_search', input: { query: WORD }, response: `${WORD} `.repeat(20_000) } } as never), said(3, { hidden: true }), said(4)]
const save = (id: string, messages: ChatMessage[], more: Partial<ThreadData> = {}) => store.mutateThreadData(id, () => ({ messages, tasks: [{ id: 't', title: WORD }] as never, ...more }))

it('keeps that a message was there, whose and when, and never what it was', async () => {
  const thread = store.ensureExecutionThread('quiet', 'Quiet', undefined, undefined, { unwritten: true })
  const messages = talk()
  save(thread.id, messages)
  save(thread.id, [...messages, said(5)])
  await store.mutateThreadDataInBackground(thread.id, () => ({ messages: [...messages, said(5), said(6)] }))
  await store.flushSearchIndex()
  expect(onDisk()).toEqual([])
  expect((await store.searchThreadsAsync(WORD)).filter((hit) => hit.threadId === thread.id)).toEqual([])
  await store.closeSearchIndex()
  store.closeThreadStorage()
  expect(onDisk()).toEqual([])
  store = open()
  const kept = store.loadThreadData(thread.id)
  expect(kept.messages).toEqual([1, 2, 3, 4, 5, 6].map((n) => ({ id: `m${n}`, role: n % 2 ? 'user' : 'assistant', content: '', timestamp: at, turnId: 'run-1', ...(n === 3 ? { hidden: true } : {}) })))
  expect(kept.tasks).toEqual([])
  // Still so for the thread a restart opened.
  save(thread.id, [...kept.messages, said(7)])
  expect(onDisk()).toEqual([])
})

it('leaves every other thread as it was', async () => {
  store.ensureExecutionThread('quiet', 'Quiet', undefined, undefined, { unwritten: true })
  const other = store.ensureExecutionThread('other', 'Other')
  save(other.id, talk())
  expect(onDisk()).not.toEqual([])
  await store.closeSearchIndex()
  store.closeThreadStorage()
  store = open()
  expect(store.loadThreadData(other.id).messages.map((m) => m.content)).toEqual(talk().map((m) => m.content))
})

it('keeps no preview of its reply, and never takes over a thread that keeps what is said', async () => {
  const thread = store.ensureExecutionThread('quiet', 'Quiet', undefined, undefined, { unwritten: true })
  expect(store.setThreadLastReply(thread.id, WORD)).toBe(false)
  store.ensureExecutionThread('other', 'Other')
  expect(() => store.ensureExecutionThread('other', 'Other', undefined, undefined, { unwritten: true })).toThrow('This thread keeps what is said on it')
  expect(onDisk()).toEqual([])
})

describe.each([
  ['cut short', (path: string) => writeFileSync(path, '{"id":')],
  ['empty', (path: string) => writeFileSync(path, '')],
  ['an empty object', (path: string) => writeFileSync(path, '{}')],
  ['null', (path: string) => writeFileSync(path, 'null')],
  ['missing', (path: string) => rmSync(path)]
] as const)('after a restart that finds meta.json %s', (_how, damage) => {
  const restart = async (id: string) => {
    const metaPath = join(store.getThreadDir(id), 'meta.json')
    await store.closeSearchIndex()
    store.closeThreadStorage()
    damage(metaPath)
    store = open()
    save(id, talk())
    expect(store.loadThreadData(id).messages).toHaveLength(4)
    await store.closeSearchIndex()
    store.closeThreadStorage()
    return onDisk()
  }

  it('still keeps no words', async () => {
    expect(await restart(store.ensureExecutionThread('quiet', 'Quiet', undefined, undefined, { unwritten: true }).id)).toEqual([])
  })

  it('saves any other thread with its words', async () => {
    const { id } = store.ensureExecutionThread('other', 'Other')
    expect(await restart(id)).not.toEqual([])
    store = open()
    expect(store.loadThreadData(id).messages.map((m) => m.content)).toEqual(talk().map((m) => m.content))
  })
})

describe('an execution thread whose meta.json is damaged', () => {
  const break_ = async (id: string) => {
    const metaPath = join(store.getThreadDir(id), 'meta.json')
    await store.closeSearchIndex()
    store.closeThreadStorage()
    writeFileSync(metaPath, '{"id":')
    store = open()
    return metaPath
  }

  it('is opened again as the list of threads knows it, with a copy of the damaged file', async () => {
    const { id, createdAt } = store.ensureExecutionThread('other', 'Other', undefined, undefined, { botOwned: true })
    const metaPath = await break_(id)
    expect(store.ensureExecutionThread('other', 'Another name', undefined, undefined, { botOwned: true })).toMatchObject({ id, name: 'Other', createdAt, botOwned: true })
    expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toMatchObject({ id, name: 'Other' })
    expect(readFileSync(`${metaPath}.damaged`, 'utf8')).toBe('{"id":')
  })

  it('keeps its mark whoever opens it, and none is given to a thread that keeps what is said', async () => {
    const quiet = store.ensureExecutionThread('quiet', 'Quiet', undefined, undefined, { unwritten: true })
    await break_(quiet.id)
    expect(store.ensureExecutionThread('quiet', 'Quiet', undefined, undefined, { botOwned: true }).unwritten).toBe(true)
    // No copy of a Group's thread is left, as it may hold a preview of what was said.
    expect(files(home).filter((path) => path.endsWith('.damaged'))).toEqual([])
    const other = store.ensureExecutionThread('other', 'Other', undefined, undefined, { botOwned: true })
    const metaPath = await break_(other.id)
    expect(() => store.ensureExecutionThread('other', 'Other', undefined, undefined, { botOwned: true, unwritten: true })).toThrow('This thread keeps what is said on it')
    expect(readFileSync(metaPath, 'utf8')).toBe('{"id":')
  })

  it.each([['archived', true, { botOwned: true }, 'Execution thread identity or state changed'], ['not a bot’s', false, {}, 'JSON']] as const)('stays as it is when it is %s', async (_what, archived, opts, message) => {
    const { id } = store.ensureExecutionThread('other', 'Other', undefined, undefined, opts)
    if (archived) store.setThreadArchived(id, true)
    const metaPath = await break_(id)
    let refused: { message: string; code?: string } | undefined
    try { store.ensureExecutionThread('other', 'Other', undefined, undefined, opts) } catch (error) { refused = error as Error }
    expect(refused!.message).toContain(message)
    // Only an archived one may be brought back, which writes its details anew; the damaged file is kept beside it.
    expect(refused!.code).toBe(archived ? 'execution_thread_archived' : undefined)
    expect(files(home).filter((path) => path.endsWith('.damaged'))).toHaveLength(archived ? 1 : 0)
    expect(readFileSync(metaPath, 'utf8')).toBe('{"id":')
  })

  it.each([['can’t be read', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) }], ['is another thread’s', () => '{"id":"other-thread"}']] as const)('is not brought back from the archive from an older copy when its file %s at that moment', (_what, read) => {
    const { id } = store.ensureExecutionThread('other', 'Other', undefined, undefined, { botOwned: true })
    store.setThreadArchived(id, true)
    const metaPath = join(store.getThreadDir(id), 'meta.json')
    const before = JSON.stringify({ ...JSON.parse(readFileSync(metaPath, 'utf8')), settingsRevision: 7 })
    writeFileSync(metaPath, before)
    const real = fs.readFileSync
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((path: string, ...rest: []) => (path === metaPath ? read() : real(path, ...rest))) as never)
    syncBuiltinESMExports()
    try {
      expect(() => store.setThreadArchived(id, false, true)).toThrow()
    } finally {
      spy.mockRestore()
      syncBuiltinESMExports()
    }
    expect(readFileSync(metaPath, 'utf8')).toBe(before)
    expect(store.setThreadArchived(id, false, true)).toMatchObject({ settingsRevision: 7 })
  })

  it('writes nothing when the file only can’t be read now', () => {
    const { id } = store.ensureExecutionThread('other', 'Other', undefined, undefined, { botOwned: true })
    const metaPath = join(store.getThreadDir(id), 'meta.json')
    const good = readFileSync(metaPath, 'utf8')
    // A folder in its place can't be read as a file: the same path as a lock (EISDIR for EPERM or EBUSY).
    rmSync(metaPath)
    mkdirSync(metaPath)
    expect(() => store.ensureExecutionThread('other', 'Other', undefined, undefined, { botOwned: true })).toThrow(/EISDIR|EPERM/)
    expect(readdirSync(join(metaPath, '..')).filter((name) => name.includes('damaged'))).toEqual([])
    rmSync(metaPath, { recursive: true })
    writeFileSync(metaPath, good)
    expect(store.ensureExecutionThread('other', 'Other', undefined, undefined, { botOwned: true })).toMatchObject({ id })
  })
})
