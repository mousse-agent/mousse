/**
 * The write-ahead log a killed `agy` leaves beside a saved conversation goes back into it, and nothing in use changes.
 * The agent is a hand-authored stand-in (a process that holds a database as `agy` does: WAL, 32 KiB pages); what the
 * real `agy` 1.6.2 and 1.6.3 do is recorded in the pull request.
 *
 * States a conversation can be in: ended cleanly (no log), killed, killed in the middle of a write, open in a live
 * process, written a moment ago, unreadable, in an added entry's home, in a folder linked to outside the profile.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
beforeEach(() => { profile = mkdtempSync(join(tmpdir(), 'mousse-conversations-')) })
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

  it('keeps what was saved, and only that, when the agent died in the middle of a write', async () => {
    const path = await killedIn(folderOf(), 'cut', 'mid-write')
    expect(await settle()).toMatchObject({ settled: 1 })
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
    age(broken)
    const bytes = readFileSync(broken)
    const good = await killedIn(folderOf(), 'b-good')
    const report = await settle()
    expect(report).toMatchObject({ settled: 1, failed: 1 })
    expect(report.error).toMatch(/not a database/)
    expect(readFileSync(broken).equals(bytes)).toBe(true)
    expect(existsSync(`${good}-wal`)).toBe(false)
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
  it('runs a while after ready, and not once cancelled', async () => {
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
