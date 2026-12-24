/**
 * The write-ahead log a killed `agy` leaves beside a saved conversation goes back into it, and nothing in use changes.
 * The agent is a hand-authored stand-in (a process that holds a database as `agy` does: WAL, 32 KiB pages); what the
 * real `agy` 1.6.2 and 1.6.3 do is recorded in the pull request.
 *
 * States a conversation can be in: ended cleanly (no log), killed, killed in the middle of a write, open in a live
 * process, written a moment ago, unreadable, in an added entry's home, in a folder linked to outside the profile.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONVERSATION_IDLE_MS, CONVERSATION_SETTLE_DELAY_MS, scheduleConversationSettle, settleIdleConversations } from '../../src/mms/harness/acp/presets/antigravity/idleConversations'

const AGENT = `
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[1])
db.exec('PRAGMA page_size=32768; PRAGMA journal_mode=WAL; CREATE TABLE steps(id INTEGER PRIMARY KEY, body TEXT)')
const add = db.prepare('INSERT INTO steps(body) VALUES (?)')
for (let i = 0; i < 20; i += 1) add.run('step ' + i)
process.on('message', () => { add.run('later'); process.send('written') })
if (process.argv[2] === 'mid-write') { db.exec('PRAGMA cache_size=1; BEGIN'); for (let i = 0; i < 50; i += 1) add.run('unfinished'.repeat(5000)) }
process.send('ready')
setInterval(() => {}, 1000)
`

let profile: string
const agents: ChildProcess[] = []
beforeEach(() => { profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'mousse-conversations-'))) })
afterEach(async () => {
  vi.useRealTimers()
  for (const agent of agents.splice(0)) await kill(agent)
  rmSync(profile, { recursive: true, force: true })
})

const said = (agent: ChildProcess) => new Promise<void>((resolve, reject) => {
  agent.once('message', () => resolve())
  agent.once('exit', () => reject(new Error('the agent ended')))
})
async function kill(agent: ChildProcess): Promise<void> {
  if (agent.exitCode !== null || agent.signalCode !== null) return
  const gone = new Promise((resolve) => agent.once('exit', resolve))
  agent.kill('SIGKILL')
  await gone
}
async function openIn(folder: string, name: string, state = ''): Promise<{ agent: ChildProcess; path: string }> {
  mkdirSync(folder, { recursive: true })
  const path = join(folder, `${name}.db`)
  const agent = spawn(process.execPath, ['-e', AGENT, path, state], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  agents.push(agent)
  await said(agent)
  return { agent, path }
}
async function killedIn(folder: string, name: string, state = ''): Promise<string> {
  const { agent, path } = await openIn(folder, name, state)
  await kill(agent)
  age(path)
  return path
}
/** The log was last written longer ago than a chat about to go on. */
function age(path: string): void {
  const then = new Date(Date.now() - CONVERSATION_IDLE_MS - 60_000)
  utimesSync(`${path}-wal`, then, then)
}
function steps(path: string): { count: number; unfinished: number; integrity: string } {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare("SELECT count(*) AS count, count(*) FILTER (WHERE body LIKE 'unfinished%') AS unfinished FROM steps").get() as { count: number; unfinished: number }
    return { ...row, integrity: (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check }
  } finally {
    db.close()
  }
}
const folderOf = (home = 'gemini-home', root = join(profile, 'providers', 'antigravity')) => join(root, home, 'antigravity-acp', 'conversations')
const settle = () => settleIdleConversations(profile, { restMs: 0 })

describe('settleIdleConversations', () => {
  it('folds the log of a killed agent into its conversation, in every home of the profile', async () => {
    const paths = [
      await killedIn(folderOf(), 'person'),
      await killedIn(folderOf('bot-gemini-home'), 'bot'),
      await killedIn(folderOf('gemini-home', join(profile, 'harness', 'antigravity_work', 'home')), 'entry')
    ]
    expect(await settle()).toMatchObject({ settled: 3, inUse: 0, failed: 0 })
    for (const path of paths) {
      expect(existsSync(`${path}-wal`)).toBe(false)
      expect(steps(path)).toEqual({ count: 20, unfinished: 0, integrity: 'ok' })
    }
  })

  it('leaves a log that ends in an unfinished write, with what was saved still there', async () => {
    const path = await killedIn(folderOf(), 'cut', 'mid-write')
    const log = readFileSync(`${path}-wal`)
    expect(await settle()).toMatchObject({ settled: 0, failed: 1, error: 'a log that does not end with its last commit' })
    expect(readFileSync(`${path}-wal`).equals(log)).toBe(true)
    expect(steps(path)).toEqual({ count: 20, unfinished: 0, integrity: 'ok' })
  })

  it('changes nothing of a conversation a live process has open, however old its log, until that process has ended', async () => {
    const { agent, path } = await openIn(folderOf(), 'live')
    age(path)
    const before = [readFileSync(path), readFileSync(`${path}-wal`)]
    expect(await settle()).toMatchObject({ settled: 0, inUse: 1, failed: 0 })
    expect(before[0].equals(readFileSync(path))).toBe(true)
    expect(before[1].equals(readFileSync(`${path}-wal`))).toBe(true)
    const written = said(agent)
    agent.send('write')
    await written
    await kill(agent)
    age(path)
    expect(await settle()).toMatchObject({ settled: 1 })
    expect(steps(path)).toMatchObject({ count: 21, integrity: 'ok' })
  })

  it('leaves a log written a moment ago for a later pass', async () => {
    const { agent, path } = await openIn(folderOf(), 'recent')
    await kill(agent)
    expect(await settle()).toMatchObject({ settled: 0, inUse: 0, failed: 0 })
    expect(existsSync(`${path}-wal`)).toBe(true)
  })

  it('reports a conversation SQLite cannot read, leaves its files, and goes on with the others', async () => {
    const broken = join(folderOf(), 'a-broken.db')
    mkdirSync(folderOf(), { recursive: true })
    writeFileSync(broken, 'not a database'.repeat(1000))
    writeFileSync(`${broken}-wal`, 'not a log')
    writeFileSync(`${broken}-shm`, 'not an index')
    age(broken)
    // Its main file was emptied: the log holds the only copy of what was saved.
    const emptied = await killedIn(folderOf(), 'a-emptied')
    writeFileSync(emptied, '')
    const files = [broken, `${broken}-wal`, `${broken}-shm`, emptied, `${emptied}-wal`]
    const bytes = files.map((file) => readFileSync(file))
    const good = await killedIn(folderOf(), 'b-good')
    const report = await settle()
    expect(report).toMatchObject({ settled: 1, failed: 2 })
    expect(report.error).toMatch(/not a WAL database/)
    for (const [index, file] of files.entries()) expect(readFileSync(file).equals(bytes[index])).toBe(true)
    expect(existsSync(`${good}-wal`)).toBe(false)
  })

  // Byte offsets in a log of 32 KiB pages: a 32-byte header, then frames of a 24-byte header and a page.
  it.each([
    ['its header', 0],
    ['the header\'s salt', 17],
    ['its first page', 32 + 24 + 100],
    ['a frame in the middle', 32 + 5 * (24 + 32768) + 9],
    ['a page in the middle', 32 + 5 * (24 + 32768) + 24 + 100],
    ['the last commit\'s mark', 7 - (24 + 32768)],
    ['the last commit\'s first salt', 11 - (24 + 32768)],
    ['the last commit\'s second salt', 15 - (24 + 32768)],
    ['the last page', -1]
  ])('keeps a log damaged in %s, whose later commits SQLite would drop', async (_where, offset) => {
    const path = await killedIn(folderOf(), 'damaged')
    const log = readFileSync(`${path}-wal`)
    log[offset < 0 ? log.length + offset : offset] ^= 0xff
    writeFileSync(`${path}-wal`, log)
    age(path)
    const before = readFileSync(path)
    expect(await settle()).toMatchObject({ settled: 0, failed: 1, error: 'a log that does not end with its last commit' })
    expect(readFileSync(path).equals(before)).toBe(true)
    expect(readFileSync(`${path}-wal`).equals(log)).toBe(true)
  })

  it.each([
    ['one byte', 1],
    ['all but the header of its last frame', 32768],
    ['part of that header too', 32768 + 10],
    ['its whole last frame', 24 + 32768]
  ])('keeps a log cut short by %s', async (_what, bytes) => {
    const path = await killedIn(folderOf(), 'short')
    const log = readFileSync(`${path}-wal`).subarray(0, -bytes)
    writeFileSync(`${path}-wal`, log)
    age(path)
    expect(await settle()).toMatchObject({ settled: 0, failed: 1, error: 'a log that does not end with its last commit' })
    expect(readFileSync(`${path}-wal`).equals(log)).toBe(true)
  })

  it.runIf(process.platform === 'win32')('stays in the profile when the folder is swapped for a link during a pass', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mousse-own-agy-'))
    try {
      const first = await killedIn(folderOf(), 'a')
      await killedIn(folderOf(), 'b')
      const theirs = await killedIn(outside, 'b')
      const before = [theirs, `${theirs}-wal`].map((file) => readFileSync(file))
      // The rest between the two databases is when the folder changes.
      const pass = settleIdleConversations(profile, { restMs: 2_000 })
      await vi.waitFor(() => expect(existsSync(`${first}-wal`)).toBe(false), { timeout: 10_000, interval: 10 })
      renameSync(folderOf(), `${folderOf()}-moved`)
      symlinkSync(outside, folderOf(), 'junction')
      expect(await pass).toMatchObject({ settled: 1, failed: 1, error: 'a moved folder' })
      expect([theirs, `${theirs}-wal`].map((file) => readFileSync(file)).every((bytes, index) => bytes.equals(before[index]))).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'win32')('relies on Windows not moving or replacing a file SQLite has open, even unread, or a folder above it', async () => {
    const path = await killedIn(folderOf(), 'held')
    const other = join(profile, 'other')
    writeFileSync(other, 'theirs')
    const files = ['', '-wal', '-shm'].map((suffix) => `${path}${suffix}`)
    const held = files.map((file) => new DatabaseSync(file))
    try {
      for (let folder = folderOf(); folder !== profile; folder = join(folder, '..')) expect(() => renameSync(folder, `${folder}-moved`)).toThrow(/EPERM|EBUSY|EACCES/)
      for (const file of files) {
        for (const change of [() => renameSync(file, `${file}-moved`), () => renameSync(other, file), () => rmSync(file)]) expect(change).toThrow(/EPERM|EBUSY|EACCES/)
      }
    } finally {
      for (const connection of held) connection.close()
    }
    expect(files.every((file) => existsSync(file))).toBe(true)
  })

  it('keeps a log without the index that vouches for it, or with one of another state', async () => {
    const [missing, earlier] = [await killedIn(folderOf(), 'missing'), await killedIn(folderOf(), 'earlier')]
    rmSync(`${missing}-shm`)
    const index = readFileSync(`${earlier}-shm`)
    for (const at of [16, 48 + 16]) index.writeUInt32LE(index.readUInt32LE(at) - 1, at)
    writeFileSync(`${earlier}-shm`, index)
    expect(await settle()).toMatchObject({ settled: 0, failed: 2 })
    for (const path of [missing, earlier]) expect(existsSync(`${path}-wal`)).toBe(true)
  })

  it('leaves a log that was restarted, with older frames after its own', async () => {
    const path = join(folderOf(), 'restarted.db')
    mkdirSync(folderOf(), { recursive: true })
    const db = new DatabaseSync(path)
    db.exec('PRAGMA page_size=32768; PRAGMA journal_mode=WAL; CREATE TABLE steps(id INTEGER PRIMARY KEY, body TEXT)')
    for (let i = 0; i < 10; i += 1) db.exec("INSERT INTO steps(body) VALUES ('old')")
    db.exec("PRAGMA wal_checkpoint(RESTART); INSERT INTO steps(body) VALUES ('new')")
    const all = ['', '-wal', '-shm']
    for (const suffix of all) copyFileSync(`${path}${suffix}`, `${path}${suffix}.kept`)
    db.close()
    for (const suffix of all) renameSync(`${path}${suffix}.kept`, `${path}${suffix}`)
    age(path)
    expect(await settle()).toMatchObject({ settled: 0, failed: 1 })
    expect(steps(path)).toEqual({ count: 11, unfinished: 0, integrity: 'ok' })
  })

  it.each(['first', 'second'])("keeps a restarted log whose only commit has a damaged %s salt, which looks like an older frame", async (salt) => {
    const path = join(folderOf(), 'restarted-damaged.db')
    mkdirSync(folderOf(), { recursive: true })
    const db = new DatabaseSync(path)
    db.exec("PRAGMA page_size=32768; PRAGMA journal_mode=WAL; CREATE TABLE steps(body TEXT); INSERT INTO steps VALUES ('42'); PRAGMA wal_checkpoint(RESTART); INSERT INTO steps VALUES ('43')")
    const all = ['', '-wal', '-shm']
    for (const suffix of all) copyFileSync(`${path}${suffix}`, `${path}${suffix}.kept`)
    db.close()
    for (const suffix of all) renameSync(`${path}${suffix}.kept`, `${path}${suffix}`)
    const log = readFileSync(`${path}-wal`)
    log[32 + (salt === 'first' ? 11 : 15)] -= 1
    writeFileSync(`${path}-wal`, log)
    age(path)
    expect(await settle()).toMatchObject({ settled: 0, failed: 1, error: 'a log that does not end with its last commit' })
    expect(readFileSync(`${path}-wal`).equals(log)).toBe(true)
  })

  it('keeps a damaged log after a reader made SQLite rebuild its index from what is left', async () => {
    const path = await killedIn(folderOf(), 'rebuilt')
    const log = readFileSync(`${path}-wal`)
    log[log.length - (24 + 32768) + 15] ^= 1
    writeFileSync(`${path}-wal`, log)
    expect(steps(path).count).toBe(19)
    age(path)
    expect(await settle()).toMatchObject({ settled: 0, failed: 1, error: 'a log that does not end with its last commit' })
    log[log.length - (24 + 32768) + 15] ^= 1
    writeFileSync(`${path}-wal`, log)
    rmSync(`${path}-shm`, { force: true })
    expect(steps(path).count).toBe(20)
  })

  it.each(['', '-wal', '-shm'])('changes nothing when a conversation\'s "%s" file is also a file elsewhere', async (suffix) => {
    const path = await killedIn(folderOf(), 'linked')
    const elsewhere = join(profile, 'elsewhere')
    linkSync(`${path}${suffix}`, elsewhere)
    const before = readFileSync(elsewhere)
    expect(await settle()).toMatchObject({ settled: 0, failed: 1, error: 'a linked file' })
    expect(readFileSync(elsewhere).equals(before)).toBe(true)
    expect(existsSync(`${path}-wal`)).toBe(true)
  })

  it('loses nothing when a pass is cancelled partway, and the next pass finishes', async () => {
    const paths: string[] = []
    for (let i = 0; i < 3; i += 1) paths.push(await killedIn(folderOf(), `cancelled-${i}`))
    const left = () => paths.filter((path) => existsSync(`${path}-wal`)).length
    const stop = new AbortController()
    // A rest far longer than the test: the pass is inside it once the first log has gone.
    const pass = settleIdleConversations(profile, { signal: stop.signal, restMs: 60_000 })
    await vi.waitFor(() => expect(left()).toBe(2), { timeout: 10_000 })
    stop.abort()
    await pass
    expect(left()).toBe(2)
    expect(await settle()).toMatchObject({ settled: 2, failed: 0 })
    for (const path of paths) expect(steps(path)).toEqual({ count: 20, unfinished: 0, integrity: 'ok' })
  })

  it("never follows a link out of the profile, such as to the user's own agy", async () => {
    const outside = mkdtempSync(join(tmpdir(), 'mousse-own-agy-'))
    try {
      const path = await killedIn(join(outside, 'conversations'), 'theirs')
      mkdirSync(join(profile, 'providers', 'antigravity', 'gemini-home'), { recursive: true })
      symlinkSync(outside, join(profile, 'providers', 'antigravity', 'gemini-home', 'antigravity-acp'), process.platform === 'win32' ? 'junction' : 'dir')
      expect(await settle()).toMatchObject({ settled: 0, inUse: 0, failed: 0 })
      expect(existsSync(`${path}-wal`)).toBe(true)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('scheduleConversationSettle', () => {
  it.runIf(process.platform === 'win32')('runs a while after ready, and not once cancelled', async () => {
    const path = await killedIn(folderOf(), 'scheduled')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const cancelled = vi.fn()
    scheduleConversationSettle(profile, { done: cancelled })()
    await vi.advanceTimersByTimeAsync(CONVERSATION_SETTLE_DELAY_MS - 1)
    let cancel!: () => void
    const ran = new Promise<unknown>((resolve) => { cancel = scheduleConversationSettle(profile, { done: resolve }) })
    await vi.advanceTimersByTimeAsync(CONVERSATION_SETTLE_DELAY_MS - 1)
    expect(existsSync(`${path}-wal`)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(await ran).toMatchObject({ settled: 1 })
    cancel()
    expect(cancelled).not.toHaveBeenCalled()
  })
})
