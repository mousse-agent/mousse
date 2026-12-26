/**
 * A deleted thread leaves no copies behind (issue #3164, slice S2). Once a delete has purged a thread, nothing it left
 * outside its own folder remains:
 * 1. the folder each agent worked in while the thread had no project (`ProviderAdapter.standaloneWorkspace`), on every
 *    agent it ran on, and the Claude Code session each Claude entry kept for it;
 * 2. the copies of files attached to it, which are in its own folder and go with it;
 * 3. the text the run database kept of it: its effects (a `turn.start`'s message, a `turn.steer`'s text), its subagents'
 *    results (as parent or child), its notices, its fork records, and the events that repeat each;
 * 4. for an incognito chat, its snapshot store, at once instead of after an hour in the snapshot trash.
 *
 * Inputs, as rows below:
 * - which delete: a person's Delete in the app (it keeps the work), an incognito chat's delete by the reaper (it keeps
 *   nothing), a subagent deleted with its parent;
 * - which thread: the deleted one and its subagent; another thread, never touched; an archived thread that is not
 *   deleted, which keeps everything;
 * - a removal that fails: the purge stays unfinished and says why, and the next pass finishes it;
 * - an effect written again after its text was forgotten (a late Stop's cancel) copies only the blank payload;
 * - an agent entry nothing used since the start, and one whose runtime cannot be built, whose folders are found by
 *   their paths all the same;
 * - an ordinary thread's snapshot store, which still waits in the trash.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { withBuiltInAgents } from '../src/mms/run/testkit/harness'
import { keepAttachedFile } from '../src/mms/threadFiles/keepCopy'
import { EffectOutbox } from '../src/mms/run/EffectOutbox'
import { Delegations } from '../src/mms/run/Delegations'
import { Inbox } from '../src/mms/run/Inbox'
import { ContextTransfers } from '../src/mms/run/handoff/Transfers'
import { PARENT_MESSAGE_EVENT } from '../src/mms/run/ParentMessages'
import { forgetThreadText } from '../src/mms/run/forgetThreadText'
import { RunStore } from '../src/mms/run/RunStore'
import { ProfileDatabase } from '../src/mms/run/db/ProfileDatabase'
import { deleteThreadSnapshotsNow } from '../src/mms/workspace/SnapshotWorkspace'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { removeOwnedEntry, type OwnedEntryFs } from '../src/mms/data/removeOwnedEntry'
import * as fsPromises from 'node:fs/promises'
import { readProviderInstances } from '../src/shared/providerInstances'
import { ProviderInstanceService } from '../src/mms/harness/instanceMap'
import { setup } from './harness/piRpcEngineFixture'
import { piDriver } from '../src/mms/harness/drivers/pi'
import { piChatFolder } from '../src/mms/harness/pi/engine'
import { instanceStateDir } from '../src/mms/harness/instances'
import { threadWorkspaceFolder } from '../src/mms/harness/threadWorkspace'
import { claudeSubscriptionDir } from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { saveClaudeSession, savedClaudeSession } from './support/claudeSessions'

// This build has no Pi runtime, whether or not `npm run build` made `out/pi-runtime`: a Pi entry is one the gateway
// cannot build a runtime for.
vi.mock('../src/mms/harness/drivers/pi/profile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mms/harness/drivers/pi/profile')>()),
  findPiRuntime: () => undefined
}))

/** Delete answers once the thread is in the trash; this waits for the purge storage cleanup then runs in the background. */
const purgeDone = (services: MmsProfileServices): Promise<void> => services.deletesSettled()

const subagentOf = (parentThreadId: string) => ({ parentThreadId, rootThreadId: parentThreadId, relationship: 'subagent' as const })

/** What a thread leaves outside its folder, made the way the app makes it. */
interface Copies { threadId: string; secret: string; workspaces: string[]; attachment: string }

async function leaveCopies(services: MmsProfileServices, threadId: string): Promise<Copies> {
  const secret = `what the person wrote in ${threadId}`
  // The folder of every agent the thread could run on with no project: a thread that switched agents has one on each.
  const workspaces = Object.keys(services.providerInstances.list())
    .map((instanceId) => services.harness!.standaloneWorkspace!(instanceId, threadId))
    .filter((folder): folder is string => typeof folder === 'string')
  for (const folder of workspaces) writeFileSync(join(folder, 'notes.txt'), secret)
  // A file attached in its composer, kept with the thread.
  const picked = join(tmpdir(), `${threadId}.txt`)
  writeFileSync(picked, secret)
  const attachment = await keepAttachedFile({ threadId, threadDir: services.threads.getThreadDir(threadId), path: picked })
  expect(attachment).not.toBe(picked)
  // A turn and a steer, as the outbox records them, with their `effect.status` events.
  const runId = `run:thread:${threadId}:ordinal:1`
  services.runEngine.outbox.recordDone({ threadId, runId, kind: 'turn.start', payload: { runId, threadId, queueItemId: 'queued-1', input: { text: secret } } })
  services.runEngine.outbox.recordDone({ threadId, runId, kind: 'turn.steer', payload: { runId, threadId, text: `${secret}, and more` } })
  // A fork of it, whose record keeps a line of text, with a `transfer.status` event on each of the two threads.
  services.runEngine.transfers.create({ type: 'fork', sourceThreadId: threadId, targetThreadId: `${threadId}-fork`, sourceRunOrdinal: 1, payload: { sourceRunId: runId, seed: { kind: 'failed', error: secret } } })
  // A command that went on in the background, whose end its agent was not told yet.
  services.runEngine.movedCommands.record(threadId, { taskId: 'task-1', callId: 'call-1', command: `echo ${secret}`, outputFile: '/tmp/task-1.output' })
  return { threadId, secret, workspaces, attachment }
}

/** Rows of the run database that still hold `text`: effects, fork records, thread events and background commands. */
function rowsHolding(services: MmsProfileServices, text: string): { effects: number; transfers: number; events: number; commands: number } {
  const db = services.runEngine.store.db
  const count = (table: string, column = 'payload') => Number(db.statement(`SELECT count(*) AS n FROM ${table} WHERE instr(${column}, ?) > 0`).get(text)!.n)
  return { effects: count('effects'), transfers: count('context_transfers'), events: count('thread_events'), commands: count('moved_commands', 'command') }
}

function expectGone(services: MmsProfileServices, copies: Copies): void {
  for (const folder of copies.workspaces) expect(existsSync(folder), folder).toBe(false)
  expect(existsSync(dirname(copies.attachment)), copies.attachment).toBe(false)
  expect(rowsHolding(services, copies.secret), copies.threadId).toEqual({ effects: 0, transfers: 0, events: 0, commands: 0 })
  // The rows stay, with the ids a run's records are read by.
  const effects = services.runEngine.outbox.listForThread(copies.threadId)
  expect(effects.map((effect) => effect.kind)).toEqual(['turn.start', 'turn.steer'])
  expect(effects[0]!.payload).toEqual({ forgotten: true, runId: `run:thread:${copies.threadId}:ordinal:1`, threadId: copies.threadId, queueItemId: 'queued-1' })
}

/**
 * Each of the two effects in its row and in the `effect.status` events of its recording and its success; the fork record
 * in its row and in a `transfer.status` event on each of its two threads; the background command in its row.
 */
const RECORDED = { effects: 2, transfers: 1, events: 6, commands: 1 }

function expectKept(services: MmsProfileServices, copies: Copies): void {
  for (const folder of copies.workspaces) expect(readFileSync(join(folder, 'notes.txt'), 'utf8'), folder).toBe(copies.secret)
  expect(readFileSync(copies.attachment, 'utf8')).toBe(copies.secret)
  expect(rowsHolding(services, copies.secret), copies.threadId).toEqual(RECORDED)
}

describe('a deleted thread leaves no copies behind', () => {
  let temp: string
  const TEMP_VARIABLES = ['TMPDIR', 'TEMP', 'TMP'] as const
  let previousTemp: Partial<Record<(typeof TEMP_VARIABLES)[number], string>> = {}

  // A temporary folder of the test's own. POSIX reads `TMPDIR`, Windows `TEMP` then `TMP`: all three point at it.
  beforeEach(() => {
    previousTemp = Object.fromEntries(TEMP_VARIABLES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]))
    temp = mkdtempSync(join(tmpdir(), 'deleted-thread-copies-'))
    for (const name of TEMP_VARIABLES) process.env[name] = temp
    expect(tmpdir()).toBe(temp)
  })
  afterEach(() => {
    for (const name of TEMP_VARIABLES) {
      if (previousTemp[name] === undefined) delete process.env[name]
      else process.env[name] = previousTemp[name]
    }
    rmSync(temp, { recursive: true, force: true })
  })

  it('a person\'s Delete removes, for the thread and its subagent, the folder of every agent it ran on, its attached files and its text in the run database; no other thread loses anything', async () => {
    const f = await lifecycleHarness()
    try {
      withBuiltInAgents(f.services.providerInstances)
      // Beside the built-in Claude, Codex and Antigravity: an added Claude entry (its own state folder), Cursor, OpenCode
      // and an ACP agent. Pi's own folder: the Pi row below.
      for (const [id, entry] of [['claude:work', { driver: 'claude', config: { home: 'private' } }], ['cursor', { driver: 'cursor' }], ['opencode', { driver: 'opencode' }], ['acp:grok', { driver: 'acp', config: { displayName: 'grok' } }]] as const)
        f.services.providerInstances.setEntry(id, { enabled: true, config: {}, ...entry })
      const thread = f.services.threads.createThread('No project')
      const child = f.services.threads.createThread('Its subagent', undefined, undefined, { lineage: subagentOf(thread.id) })
      const other = f.services.threads.createThread('Another thread')
      const archived = f.services.threads.createThread('Archived, not deleted')
      const deleted = [await leaveCopies(f.services, thread.id), await leaveCopies(f.services, child.id)]
      const kept = [await leaveCopies(f.services, other.id), await leaveCopies(f.services, archived.id)]
      // A thread that switched agents has a folder on each: one under each of the seven entries.
      expect(new Set(deleted[0]!.workspaces.map((folder) => dirname(dirname(folder)))).size).toBe(7)
      // An entry nothing has used since the start, turned off, still has its folder found: made here by its path.
      f.services.providerInstances.setEntry('cursor:later', { driver: 'cursor', enabled: false, config: {} })
      const unused = threadWorkspaceFolder(instanceStateDir(f.services.threads.lifecycleStore.profileHome, 'cursor:later'), thread.id)
      mkdirSync(unused, { recursive: true })
      writeFileSync(join(unused, 'notes.txt'), deleted[0]!.secret)
      deleted[0]!.workspaces.push(unused)
      // An entry the gateway cannot build a runtime for (a Pi entry in a build with no Pi runtime), with a folder an
      // earlier runtime made: found by its path all the same, and it holds nothing up.
      f.services.providerInstances.setEntry('pi:not-a-provider', { driver: 'pi', enabled: true, config: {} })
      expect(f.services.harness!.standaloneWorkspace!('pi:not-a-provider', thread.id)).toBeUndefined()
      const unbuildable = piChatFolder(instanceStateDir(f.services.threads.lifecycleStore.profileHome, 'pi:not-a-provider'), thread.id)
      mkdirSync(unbuildable, { recursive: true })
      writeFileSync(join(unbuildable, 'notes.txt'), deleted[0]!.secret)
      deleted[0]!.workspaces.push(unbuildable)
      // A removed entry whose own folder could not be removed: no longer listed, its state folder still on disk.
      const leftover = threadWorkspaceFolder(join(f.services.threads.lifecycleStore.profileHome, 'harness', 'cursor_removed'), thread.id)
      mkdirSync(leftover, { recursive: true })
      writeFileSync(join(leftover, 'notes.txt'), deleted[0]!.secret)
      expect(Object.keys(f.services.providerInstances.list())).not.toContain('cursor:removed')
      deleted[0]!.workspaces.push(leftover)
      // The session the built-in Claude and the added entry each kept for every thread.
      const { profileHome } = f.services.threads.lifecycleStore
      const claudeFolders = [claudeSubscriptionDir(profileHome), instanceStateDir(profileHome, 'claude:work')]
      const sessionsOf = (threadId: string) => claudeFolders.map((folder) => savedClaudeSession(folder, threadId)?.sessionId)
      for (const { threadId } of [...deleted, ...kept]) for (const folder of claudeFolders) saveClaudeSession(folder, threadId, { sessionId: `session of ${threadId}`, cwd: temp })
      for (const copies of [...deleted, ...kept]) expectKept(f.services, copies)
      await f.rpc.request('threads.archive', { threadId: archived.id, archived: true })
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })

      await f.rpc.request('threads.delete', { threadId: thread.id })
      await purgeDone(f.services)

      for (const copies of deleted) {
        expect(f.services.threads.lifecycleStore.require(copies.threadId).state).toBe('purged')
        expectGone(f.services, copies)
        expect(sessionsOf(copies.threadId)).toEqual([undefined, undefined])
      }
      for (const copies of kept) {
        expectKept(f.services, copies)
        expect(sessionsOf(copies.threadId)).toEqual([`session of ${copies.threadId}`, `session of ${copies.threadId}`])
      }
      expect(f.services.threads.getThread(archived.id)?.archivedAt).toBeTruthy()
    } finally { await f.close() }
  }, 60_000)
})

describe('the folder Pi keeps for a thread with no project', () => {
  const cleanups: Array<() => unknown> = []
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

  it('is the one Pi\'s driver names for the delete, and no other thread\'s', async () => {
    const { engine, stateDir, scratch } = await setup(cleanups)
    const gone = engine.standaloneWorkspace('gone')
    const kept = engine.standaloneWorkspace('kept')
    expect(piDriver().standaloneWorkspaces!({ profileHome: scratch, stateDir }, 'gone')).toEqual([gone])
    expect(gone).not.toBe(kept)
  })
})

describe('the text a deleted thread\'s tasks, notices and forks kept', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'forget-records-')) })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('is blanked where the thread is the parent, the child, the inbox or either end of a fork; another thread\'s stays', async () => {
    const db = new ProfileDatabase({ profileHome: home })
    try {
      const store = new RunStore(db)
      const inbox = new Inbox(store)
      const delegations = new Delegations(store, inbox)
      const transfers = new ContextTransfers(store)
      const task = (parent: string, child: string, text: string) => {
        const created = delegations.create({ parentRunId: `run:thread:${parent}:ordinal:1`, parentThreadId: parent, childThreadId: child, childRunId: `run:thread:${child}:ordinal:1`, prompt: 'brief', wake: 'always' })
        return delegations.publish(created, { runStatus: 'completed', text, runId: created.childRunId })
      }
      // The deleted thread as a parent (its subagent's result), and as the child of a thread that stays.
      const asParent = task('gone', 'its-subagent', 'secret result')
      const asChild = task('keeper', 'gone', 'secret answer')
      inbox.append({ starter: 'local', threadId: 'gone', kind: 'reconcile_notice', payload: { type: 'note', text: 'secret notice' } })
      transfers.create({ type: 'fork', sourceThreadId: 'gone', targetThreadId: 'its-fork', sourceRunOrdinal: 1, payload: { sourceRunId: 'r1', seed: { kind: 'failed', error: 'secret seed' } } })
      transfers.create({ type: 'merge_back', sourceThreadId: 'a-fork', targetThreadId: 'gone', sourceRunOrdinal: 2, payload: { forkThreadId: 'a-fork', fromOrdinal: 1, toOrdinal: 2, note: 'secret merge' } })
      // What its parent was told it lacks, and a notice on the parent's run that cannot be read (it would stop a
      // `json_extract` over that run's notices at every try).
      inbox.append({ starter: 'local', threadId: 'keeper', kind: 'reconcile_notice', payload: { kind: 'child_lacks', childThreadId: 'gone', childRunId: asChild.childRunId, tool: 'secret tool', lacks: 'secret lacks' } })
      db.statement(`INSERT INTO inbox(inbox_id, thread_id, run_id, kind, payload, status, created_at) VALUES('inbox:broken', 'keeper', ?, 'child_result', 'secret {broken', 'pending', ?)`).run(asChild.parentRunId, new Date().toISOString())
      // What it asked the thread on another computer that started it.
      store.appendEvent({ threadId: 'gone', type: PARENT_MESSAGE_EVENT, payload: { messageId: 'm1', threadId: 'gone', text: 'secret question', state: 'waiting' } })
      // Another thread's, of every kind.
      task('keeper', 'other', 'kept result')
      inbox.append({ starter: 'local', threadId: 'other', kind: 'reconcile_notice', payload: { type: 'note', text: 'kept notice' } })
      inbox.append({ starter: 'local', threadId: 'keeper', kind: 'reconcile_notice', payload: { kind: 'child_lacks', childThreadId: 'other', tool: 'kept tool', lacks: 'kept lacks' } })
      transfers.create({ type: 'fork', sourceThreadId: 'other', targetThreadId: 'other-fork', sourceRunOrdinal: 1, payload: { seed: { kind: 'failed', error: 'kept seed' } } })
      const holding = (text: string) => Object.fromEntries([['delegations', 'result'], ['inbox', 'payload'], ['context_transfers', 'payload'], ['thread_events', 'payload']]
        .map(([table, column]) => [table, Number(db.statement(`SELECT count(*) AS n FROM ${table} WHERE instr(${column}, ?) > 0`).get(text)!.n)]))
      const kept = holding('kept ')
      expect(holding('secret ')).toMatchObject({ delegations: 2, inbox: 5, context_transfers: 2 })

      expect(await forgetThreadText(store, 'gone')).toBeGreaterThan(0)

      expect(holding('secret ')).toEqual({ delegations: 0, inbox: 0, context_transfers: 0, thread_events: 0 })
      expect(holding('kept ')).toEqual(kept)
      // The rows stay, with what says which task, notice or fork they are.
      expect(delegations.get(asParent.delegationId)?.result).toEqual({ runStatus: 'completed', runId: asParent.childRunId, forgotten: true })
      expect(delegations.get(asChild.delegationId)).toMatchObject({ status: 'result_available', childThreadId: 'gone' })
      const notice = inbox.listForThread('keeper').find((row) => (row.payload as { delegationId?: string }).delegationId === asChild.delegationId)
      expect(notice?.payload).toEqual({ delegationId: asChild.delegationId, childThreadId: 'gone', childRunId: asChild.childRunId, result: { runStatus: 'completed', runId: asChild.childRunId }, forgotten: true })
      // Again changes nothing.
      expect(await forgetThreadText(store, 'gone')).toBe(0)
    } finally { db.close() }
  })
})

describe('the text a deleted thread\'s effects kept', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'forget-effects-')) })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('is blanked in every row and event of that thread only, and a later write of one copies the blank', async () => {
    const db = new ProfileDatabase({ profileHome: home })
    try {
      const outbox = new EffectOutbox(new RunStore(db))
      const runId = 'run:thread:gone:ordinal:1'
      const pending = outbox.enqueue({ threadId: 'gone', runId, kind: 'turn.start', payload: { kind: 'wake', runId, threadId: 'gone', inboxIds: ['inbox-1'], input: 'secret words', forgotten: true } })
      outbox.recordDone({ threadId: 'gone', runId, kind: 'turn.steer', payload: { text: 'secret words' } })
      outbox.recordDone({ threadId: 'kept', runId: 'run:thread:kept:ordinal:1', kind: 'turn.start', payload: { input: 'kept words' } })
      const holding = (text: string) => ['effects', 'thread_events'].map((table) => Number(db.statement(`SELECT count(*) AS n FROM ${table} WHERE instr(payload, ?) > 0`).get(text)!.n))
      // The pending one's recording, and the done one's recording and success.
      expect(holding('secret words')).toEqual([2, 3])

      // A payload that only says it is forgotten is blanked all the same.
      expect(await outbox.forgetThread('gone')).toBe(5)
      expect(holding('secret words')).toEqual([0, 0])
      // Again changes nothing.
      expect(await outbox.forgetThread('gone')).toBe(0)
      // A Stop that cancels it afterwards writes its event from the row, which holds no text any more.
      expect(outbox.cancel(pending.effectId, new Date().toISOString(), 'thread_deleted').settled).toBe(true)
      expect(holding('secret words')).toEqual([0, 0])
      // A wake's ids stay, so the code that reads its notices still can.
      expect(outbox.get(pending.effectId)?.payload).toEqual({ forgotten: true, kind: 'wake', runId, threadId: 'gone', inboxIds: ['inbox-1'] })
      // Another thread's are left as they were.
      expect(holding('kept words')).toEqual([1, 2])
    } finally { db.close() }
  })
})

describe('removing a deleted thread\'s folder never leaves its owner', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'owned-entry-')) })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  const hash = 'a'.repeat(64)
  const owner = () => join(root, 'profile')
  const folder = () => join(owner(), 'harness', 'cursor', 'workspaces')
  const place = (dir: string, file = 'notes.txt') => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, file), 'kept') }

  it('takes an entry that goes while it runs for gone, not a failure', async () => {
    place(join(folder(), hash))
    // Its folder goes after its check, before its real path is read.
    const parentGoes = { ...fsPromises, realpath: async (path: string) => {
      if (path === folder()) await fsPromises.rm(folder(), { recursive: true, force: true })
      return fsPromises.realpath(path)
    } } as OwnedEntryFs
    expect(await removeOwnedEntry(owner(), join(folder(), hash), parentGoes)).toEqual({ result: 'absent' })
    // A file in the thread's place goes after its check, before it is unlinked.
    mkdirSync(folder(), { recursive: true })
    writeFileSync(join(folder(), hash), 'scratch')
    const fileGoes = { ...fsPromises, unlink: async (path: string) => {
      await fsPromises.rm(path, { force: true })
      return fsPromises.unlink(path)
    } } as OwnedEntryFs
    expect(await removeOwnedEntry(owner(), join(folder(), hash), fileGoes)).toEqual({ result: 'removed' })
    // A failure that can clear is still one.
    place(join(folder(), hash))
    const locked = { ...fsPromises, realpath: async (path: string) => {
      if (path === folder()) throw Object.assign(new Error('locked'), { code: 'EACCES' })
      return fsPromises.realpath(path)
    } } as OwnedEntryFs
    await expect(removeOwnedEntry(owner(), join(folder(), hash), locked)).rejects.toThrow('locked')
  })

  it('removes the thread\'s folder and nothing beside it', async () => {
    place(join(folder(), hash))
    place(join(folder(), 'b'.repeat(64)))
    expect(await removeOwnedEntry(owner(), join(folder(), hash))).toEqual({ result: 'removed' })
    expect(existsSync(join(folder(), hash))).toBe(false)
    expect(existsSync(join(folder(), 'b'.repeat(64), 'notes.txt'))).toBe(true)
    expect(await removeOwnedEntry(owner(), join(folder(), hash))).toEqual({ result: 'absent' })
  })

  it.skipIf(process.platform === 'win32')('refuses a link on the way: the folder it points to stays', async () => {
    place(join(root, 'elsewhere', hash), 'precious.txt')
    mkdirSync(join(owner(), 'harness', 'cursor'), { recursive: true })
    symlinkSync(join(root, 'elsewhere'), folder())
    expect(await removeOwnedEntry(owner(), join(folder(), hash))).toMatchObject({ result: 'refused' })
    expect(readFileSync(join(root, 'elsewhere', hash, 'precious.txt'), 'utf8')).toBe('kept')
    // Also a link to another folder of the same profile: another agent's folder for the thread stays.
    place(join(owner(), 'providers', 'codex', 'workspaces', hash), 'precious.txt')
    mkdirSync(join(owner(), 'harness', 'opencode'), { recursive: true })
    symlinkSync(join(owner(), 'providers', 'codex', 'workspaces'), join(owner(), 'harness', 'opencode', 'workspaces'))
    expect(await removeOwnedEntry(owner(), join(owner(), 'harness', 'opencode', 'workspaces', hash))).toMatchObject({ result: 'refused' })
    expect(readFileSync(join(owner(), 'providers', 'codex', 'workspaces', hash, 'precious.txt'), 'utf8')).toBe('kept')
    // The same for another caller: an incognito chat's snapshot store.
    place(join(root, 'elsewhere', 'thread-1'), 'precious.txt')
    mkdirSync(join(root, 'home'))
    symlinkSync(join(root, 'elsewhere'), join(root, 'home', 'thread-snapshots'))
    expect(await deleteThreadSnapshotsNow('thread-1', join(root, 'home'))).toMatchObject({ result: 'refused' })
    expect(readFileSync(join(root, 'elsewhere', 'thread-1', 'precious.txt'), 'utf8')).toBe('kept')
  })

  it.skipIf(process.platform === 'win32')('removes a link in the thread\'s place, and not what it points to', async () => {
    place(join(root, 'elsewhere'), 'precious.txt')
    mkdirSync(folder(), { recursive: true })
    symlinkSync(join(root, 'elsewhere'), join(folder(), hash))
    expect(await removeOwnedEntry(owner(), join(folder(), hash))).toEqual({ result: 'removed' })
    expect(existsSync(join(folder(), hash))).toBe(false)
    expect(readFileSync(join(root, 'elsewhere', 'precious.txt'), 'utf8')).toBe('kept')
  })

  it.skipIf(process.platform === 'win32')('reads the owner as the writer does: a `..` past a link, and a relative owner', async () => {
    // `<root>/link` leads to `<root>/real/deep`, so `<root>/link/../owner` is `<root>/owner` by name, as `join` writes
    // to it, and `<root>/real/owner` by following the link.
    mkdirSync(join(root, 'real', 'deep'), { recursive: true })
    symlinkSync(join(root, 'real', 'deep'), join(root, 'link'))
    const spelled = `${join(root, 'link')}${sep}..${sep}owner`
    const written = join(spelled, 'thread-snapshots', 'thread-1')
    expect(written).toBe(join(root, 'owner', 'thread-snapshots', 'thread-1'))
    place(written, 'pasted.txt')
    place(join(root, 'real', 'owner', 'thread-snapshots', 'thread-1'), 'other.txt')
    expect(await deleteThreadSnapshotsNow('thread-1', spelled)).toEqual({ result: 'removed' })
    expect(existsSync(written)).toBe(false)
    expect(readFileSync(join(root, 'real', 'owner', 'thread-snapshots', 'thread-1', 'other.txt'), 'utf8')).toBe('kept')
    // A relative owner, read from where the service runs.
    place(join(root, 'relative', 'thread-snapshots', 'thread-2'))
    const relativeOwner = relative(process.cwd(), join(root, 'relative'))
    expect(isAbsolute(relativeOwner)).toBe(false)
    expect(await deleteThreadSnapshotsNow('thread-2', relativeOwner)).toEqual({ result: 'removed' })
    expect(existsSync(join(root, 'relative', 'thread-snapshots', 'thread-2'))).toBe(false)
  })

  it('refuses a place outside its owner, and an entry id that would name the profile\'s own folders', async () => {
    place(join(root, 'outside'))
    expect(await removeOwnedEntry(owner(), join(owner(), '..', 'outside'))).toMatchObject({ result: 'refused' })
    expect(existsSync(join(root, 'outside', 'notes.txt'))).toBe(true)
    expect(() => instanceStateDir(owner(), '..')).toThrow()
    expect(() => instanceStateDir(owner(), '.')).toThrow()
    expect(instanceStateDir(owner(), 'pi:openai')).toBe(join(owner(), 'harness', 'pi_openai'))
    expect(Object.keys(readProviderInstances({ '..': { driver: 'cursor', enabled: true }, cursor: { driver: 'cursor', enabled: true } }))).toEqual(['cursor'])
    expect(() => new ProviderInstanceService().setEntry('..', { driver: 'cursor', enabled: true })).toThrow(/Invalid provider instance id/)
  })
})
