/**
 * A deleted thread leaves no copies behind (issue #3164, slice S2). Once a delete has purged a thread, nothing it left
 * outside its own folder remains:
 * 1. the folder each agent worked in while the thread had no project (`ProviderAdapter.standaloneWorkspace`), on every
 *    agent it ran on;
 * 2. the copies of files attached to it (`<temp>/mousse-attachments/<thread id>`);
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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { stageThreadAttachment } from '../src/main/ipc/botAttachments'
import { EffectOutbox } from '../src/mms/run/EffectOutbox'
import { Delegations } from '../src/mms/run/Delegations'
import { Inbox } from '../src/mms/run/Inbox'
import { ContextTransfers } from '../src/mms/run/handoff/Transfers'
import { forgetThreadText } from '../src/mms/run/forgetThreadText'
import { RunStore } from '../src/mms/run/RunStore'
import { ProfileDatabase } from '../src/mms/run/db/ProfileDatabase'
import { deleteThreadSnapshotsNow, ensureSnapshotWorkspaceAsync, snapshotTrashRoot, threadStorePath } from '../src/mms/workspace/SnapshotWorkspace'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { removeOwnedEntry, type OwnedEntryFs } from '../src/mms/data/removeOwnedEntry'
import * as fsPromises from 'node:fs/promises'
import { removeThreadAttachments } from '../src/mms/bridge/routed/threadFiles'
import { readProviderInstances } from '../src/shared/providerInstances'
import { ProviderInstanceService } from '../src/mms/harness/instanceMap'
import { setup } from './harness/piRpcEngineFixture'
import { piDriver } from '../src/mms/harness/drivers/pi'
import { piChatFolder } from '../src/mms/harness/pi/engine'
import { instanceStateDir } from '../src/mms/harness/instances'
import { threadWorkspaceFolder } from '../src/mms/harness/threadWorkspace'

// This build has no Pi runtime, whether or not `npm run build` made `out/pi-runtime`: a Pi entry is one the gateway
// cannot build a runtime for.
vi.mock('../src/mms/harness/drivers/pi/profile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mms/harness/drivers/pi/profile')>()),
  findPiRuntime: () => undefined
}))

/** Delete answers once the thread is in the trash; this waits for the purge storage cleanup then runs in the background. */
const purgeDone = (services: MmsProfileServices): Promise<void> => services.storageCleanup.deletesSettled()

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
  // A file pasted into its composer, staged where the window stages it.
  const attachment = await stageThreadAttachment(tmpdir(), threadId, 'pasted.txt', new TextEncoder().encode(secret))
  // A turn and a steer, as the outbox records them, with their `effect.status` events.
  const runId = `run:thread:${threadId}:ordinal:1`
  services.runEngine.outbox.recordDone({ threadId, runId, kind: 'turn.start', payload: { runId, threadId, queueItemId: 'queued-1', input: { text: secret } } })
  services.runEngine.outbox.recordDone({ threadId, runId, kind: 'turn.steer', payload: { runId, threadId, text: `${secret}, and more` } })
  // A fork of it, whose record keeps a line of text, with a `transfer.status` event on each of the two threads.
  services.runEngine.transfers.create({ type: 'fork', sourceThreadId: threadId, targetThreadId: `${threadId}-fork`, sourceRunOrdinal: 1, payload: { sourceRunId: runId, seed: { kind: 'failed', error: secret } } })
  return { threadId, secret, workspaces, attachment }
}

/** Rows of the run database that still hold `text`: effects, fork records and thread events. */
function rowsHolding(services: MmsProfileServices, text: string): { effects: number; transfers: number; events: number } {
  const db = services.runEngine.store.db
  const count = (table: string) => Number(db.statement(`SELECT count(*) AS n FROM ${table} WHERE instr(payload, ?) > 0`).get(text)!.n)
  return { effects: count('effects'), transfers: count('context_transfers'), events: count('thread_events') }
}

function expectGone(services: MmsProfileServices, copies: Copies): void {
  for (const folder of copies.workspaces) expect(existsSync(folder), folder).toBe(false)
  expect(existsSync(dirname(copies.attachment)), copies.attachment).toBe(false)
  expect(rowsHolding(services, copies.secret), copies.threadId).toEqual({ effects: 0, transfers: 0, events: 0 })
  // The rows stay, with the ids a run's records are read by.
  const effects = services.runEngine.outbox.listForThread(copies.threadId)
  expect(effects.map((effect) => effect.kind)).toEqual(['turn.start', 'turn.steer'])
  expect(effects[0]!.payload).toEqual({ forgotten: true, runId: `run:thread:${copies.threadId}:ordinal:1`, threadId: copies.threadId, queueItemId: 'queued-1' })
}

/**
 * Each of the two effects in its row and in the `effect.status` events of its recording and its success; the fork record
 * in its row and in a `transfer.status` event on each of its two threads.
 */
const RECORDED = { effects: 2, transfers: 1, events: 6 }

function expectKept(services: MmsProfileServices, copies: Copies): void {
  for (const folder of copies.workspaces) expect(readFileSync(join(folder, 'notes.txt'), 'utf8'), folder).toBe(copies.secret)
  expect(readFileSync(copies.attachment, 'utf8')).toBe(copies.secret)
  expect(rowsHolding(services, copies.secret), copies.threadId).toEqual(RECORDED)
}

describe('a deleted thread leaves no copies behind', () => {
  let temp: string
  const TEMP_VARIABLES = ['TMPDIR', 'TEMP', 'TMP'] as const
  let previousTemp: Partial<Record<(typeof TEMP_VARIABLES)[number], string>> = {}

  // The attachment folder is the system's temporary folder's (`os.tmpdir`), as for the app: one of the test's own. POSIX
  // reads `TMPDIR`, Windows `TEMP` then `TMP`: all three point at it, so staging and its sweep stay inside it.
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
      for (const copies of [...deleted, ...kept]) expectKept(f.services, copies)
      await f.rpc.request('threads.archive', { threadId: archived.id, archived: true })
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })

      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)

      for (const copies of deleted) {
        expect(f.services.threads.lifecycleStore.require(copies.threadId).state).toBe('purged')
        expectGone(f.services, copies)
      }
      for (const copies of kept) expectKept(f.services, copies)
      expect(f.services.threads.getThread(archived.id)?.archivedAt).toBeTruthy()
    } finally { await f.close() }
  }, 60_000)

  it('an incognito chat\'s delete removes the same, and its snapshot store at once, never into the snapshot trash', async () => {
    const f = await lifecycleHarness()
    try {
      const chat = f.services.threads.createThread('Throwaway', undefined, undefined, { incognito: true, started: true })
      const copies = await leaveCopies(f.services, chat.id)
      // Its turns are recorded in a store of its own, over the folder its agent works in.
      const workTree = copies.workspaces[0]!
      await ensureSnapshotWorkspaceAsync({ threadDirectory: f.services.threads.getThreadDir(chat.id), threadId: chat.id, workTree })
      const store = threadStorePath(chat.id, f.home)
      expect(existsSync(store)).toBe(true)

      // No window shows it: its wait ends (the reaper runs from the service's start, which this fixture does not run).
      f.services.incognitoReaper.start()
      await f.services.incognitoReaper.reap(chat.id)

      expect(f.services.threads.lifecycleStore.require(chat.id).state).toBe('purged')
      expectGone(f.services, copies)
      expect(existsSync(dirname(store))).toBe(false)
      const trashed = existsSync(snapshotTrashRoot(f.home)) ? readdirSync(snapshotTrashRoot(f.home)) : []
      expect(trashed.filter((name) => name.startsWith(`thread-${chat.id}`))).toEqual([])
    } finally { await f.close() }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('a link where an agent keeps its folders is not followed, and the delete still finishes', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('No project')
      f.services.providerInstances.setEntry('cursor', { driver: 'cursor', enabled: true, config: {} })
      // Cursor's `workspaces` folder is a link to a folder outside the profile, which holds a folder by the thread's name.
      const elsewhere = join(f.root, 'elsewhere')
      const precious = join(threadWorkspaceFolder(elsewhere, thread.id), 'precious.txt')
      mkdirSync(dirname(precious), { recursive: true })
      writeFileSync(precious, 'kept')
      const stateDir = instanceStateDir(f.services.threads.lifecycleStore.profileHome, 'cursor')
      mkdirSync(stateDir, { recursive: true })
      symlinkSync(join(elsewhere, 'workspaces'), join(stateDir, 'workspaces'))
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)
      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expect(readFileSync(precious, 'utf8')).toBe('kept')
    } finally { await f.close() }
  }, 60_000)

  it('an ordinary thread\'s delete still leaves its snapshot store in the snapshot trash for its hour', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('Ordinary, expired', undefined, undefined, { started: true })
      const workTree = f.services.harness!.standaloneWorkspace!('claude', thread.id)!
      await ensureSnapshotWorkspaceAsync({ threadDirectory: f.services.threads.getThreadDir(thread.id), threadId: thread.id, workTree })
      // Its expiry passed: the delete that takes its work, and so releases its store.
      f.services.threads.updateThreadMeta(thread.id, { expiresAt: new Date(Date.now() - 60_000).toISOString() })
      await f.services.deleteThreadForGood(thread.id, { human: false, discard: false, expiry: true })

      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expect(existsSync(threadStorePath(thread.id, f.home))).toBe(false)
      expect(readdirSync(snapshotTrashRoot(f.home)).filter((name) => name.startsWith(`thread-${thread.id}`))).toHaveLength(1)
      expect(existsSync(workTree)).toBe(false)
    } finally { await f.close() }
  }, 60_000)

  // A folder whose parent cannot be written to cannot be removed; root and Windows remove it anyway.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a removal that fails leaves the delete unfinished, saying why, and the next pass finishes it', async () => {
    const f = await lifecycleHarness()
    const locked: string[] = []
    try {
      const thread = f.services.threads.createThread('No project')
      const copies = await leaveCopies(f.services, thread.id)
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })
      // One agent's folder is held: its parent cannot be written to.
      const held = dirname(copies.workspaces[0]!)
      chmodSync(held, 0o500)
      locked.push(held)

      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)

      // Not done, and not put back: the delete is final, and it says what is left.
      const record = f.services.threads.lifecycleStore.require(thread.id)
      expect(record.state).toBe('purge-started')
      expect(record.blockedReason).toMatch(/locked or permission-protected/)
      expect(existsSync(copies.workspaces[0]!)).toBe(true)
      expect(f.services.threads.getThread(thread.id)).toBeUndefined()

      chmodSync(held, 0o700)
      locked.pop()
      await f.services.storageCleanup.run('manual')

      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      expectGone(f.services, copies)
    } finally {
      for (const folder of locked) chmodSync(folder, 0o700)
      await f.close()
    }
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
      inbox.append({ threadId: 'gone', kind: 'reconcile_notice', payload: { type: 'note', text: 'secret notice' } })
      transfers.create({ type: 'fork', sourceThreadId: 'gone', targetThreadId: 'its-fork', sourceRunOrdinal: 1, payload: { sourceRunId: 'r1', seed: { kind: 'failed', error: 'secret seed' } } })
      transfers.create({ type: 'merge_back', sourceThreadId: 'a-fork', targetThreadId: 'gone', sourceRunOrdinal: 2, payload: { forkThreadId: 'a-fork', fromOrdinal: 1, toOrdinal: 2, note: 'secret merge' } })
      // What its parent was told it lacks, and a notice on the parent's run that cannot be read (it would stop a
      // `json_extract` over that run's notices at every try).
      inbox.append({ threadId: 'keeper', kind: 'reconcile_notice', payload: { kind: 'child_lacks', childThreadId: 'gone', childRunId: asChild.childRunId, tool: 'secret tool', lacks: 'secret lacks' } })
      db.statement(`INSERT INTO inbox(inbox_id, thread_id, run_id, kind, payload, status, created_at) VALUES('inbox:broken', 'keeper', ?, 'child_result', 'secret {broken', 'pending', ?)`).run(asChild.parentRunId, new Date().toISOString())
      // Another thread's, of every kind.
      task('keeper', 'other', 'kept result')
      inbox.append({ threadId: 'other', kind: 'reconcile_notice', payload: { type: 'note', text: 'kept notice' } })
      inbox.append({ threadId: 'keeper', kind: 'reconcile_notice', payload: { kind: 'child_lacks', childThreadId: 'other', tool: 'kept tool', lacks: 'kept lacks' } })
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

  it('goes in small transactions, with a turn for the rest of the service between them', async () => {
    const db = new ProfileDatabase({ profileHome: home })
    try {
      const store = new RunStore(db)
      const outbox = new EffectOutbox(store)
      const inbox = new Inbox(store)
      for (let n = 1; n <= 6; n++) {
        const runId = `run:thread:gone:ordinal:${n}`
        outbox.recordDone({ threadId: 'gone', runId, kind: 'turn.start', payload: { runId, input: `secret words ${n}` } })
        inbox.append({ threadId: 'gone', kind: 'reconcile_notice', payload: { type: 'note', text: `secret notice ${n}` } })
      }
      const holding = (text: string) => ['effects', 'inbox', 'thread_events'].reduce((sum, table) => sum + Number(db.statement(`SELECT count(*) AS n FROM ${table} WHERE instr(payload, ?) > 0`).get(text)!.n), 0)
      expect(holding('secret ')).toBe(30)
      // Between two batches the service writes as usual: no transaction of the blanking is open.
      let turns = 0
      const yieldBetween = async (): Promise<void> => {
        turns++
        outbox.recordDone({ threadId: 'other', runId: `run:thread:other:ordinal:${turns}`, kind: 'turn.start', payload: { input: 'kept words' } })
      }
      // Two rows a batch; one row a batch once a row passes the byte budget.
      expect(await outbox.forgetThread('gone', { batch: { rows: 2, bytes: 1_000_000 }, yieldBetween })).toBe(18)
      const effectTurns = turns
      expect(effectTurns).toBeGreaterThanOrEqual(3 + 6)
      expect(await forgetThreadText(store, 'gone', { batch: { rows: 100, bytes: 1 }, yieldBetween })).toBe(12)
      expect(turns - effectTurns).toBeGreaterThanOrEqual(6 + 6)
      expect(holding('secret ')).toBe(0)
      expect(holding('kept words')).toBe(turns * 3)
    } finally { db.close() }
  })

  // About 3,000 bytes a row either way: one character a byte, and three bytes a character, which a count of characters
  // would take for a third of their size.
  it.each([['plain', 'x'.repeat(3_000)], ['multibyte', '日'.repeat(1_000)]])('reads no more %s text in a batch than its byte budget', async (_kind, text) => {
    const db = new ProfileDatabase({ profileHome: home })
    try {
      const store = new RunStore(db)
      const outbox = new EffectOutbox(store)
      const long = (n: number) => `secret ${n} ${text}`
      for (let n = 1; n <= 6; n++) {
        const runId = `run:thread:gone:ordinal:${n}`
        outbox.recordDone({ threadId: 'gone', runId, kind: 'turn.start', payload: { runId, input: long(n) } })
      }
      // Every stored text the database hands back, counted in bytes per batch.
      const read = { batch: 0, most: 0, sized: 0, mostSized: 0 }
      const statement = db.statement.bind(db)
      const count = (row: unknown) => {
        for (const value of Object.values((row ?? {}) as Record<string, unknown>)) if (typeof value === 'string' && value.length > 100) read.batch += Buffer.byteLength(value)
      }
      vi.spyOn(db, 'statement').mockImplementation((sql: string) => {
        const real = statement(sql)
        // A row sized is a payload SQLite reads whole, even when only its size comes back.
        const sizing = sql.includes('length(')
        return new Proxy(real, {
          get(target, property) {
            if (property === 'get') return (...args: Parameters<typeof real.get>) => { const row = target.get(...args); count(row); if (sizing && row) read.sized++; return row }
            if (property === 'all') return (...args: Parameters<typeof real.all>) => { const rows = target.all(...args); rows.forEach(count); if (sizing) read.sized += rows.length; return rows }
            const value = Reflect.get(target, property) as unknown
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      })
      const yieldBetween = async (): Promise<void> => {
        read.most = Math.max(read.most, read.batch)
        read.mostSized = Math.max(read.mostSized, read.sized)
        read.batch = 0
        read.sized = 0
      }
      await outbox.forgetThread('gone', { batch: { rows: 200, bytes: 4_000 }, yieldBetween })
      await yieldBetween()
      expect(read.most).toBeGreaterThan(3_000)
      expect(read.most).toBeLessThanOrEqual(4_000)
      // One row fits; the next is sized, found too large, and left for the next batch. Never a whole page.
      expect(read.mostSized).toBeLessThanOrEqual(2)
      vi.restoreAllMocks()
      expect(Number(db.statement(`SELECT count(*) AS n FROM thread_events WHERE instr(payload, 'secret ') > 0`).get()!.n)).toBe(0)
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
    // The same for each caller: the attachment folder, and an incognito chat's snapshot store.
    place(join(root, 'elsewhere', 'thread-1'), 'precious.txt')
    mkdirSync(join(root, 'temp'))
    symlinkSync(join(root, 'elsewhere'), join(root, 'temp', 'mousse-attachments'))
    expect(await removeThreadAttachments('thread-1', join(root, 'temp'))).toMatchObject({ result: 'refused' })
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
    const written = join(spelled, 'mousse-attachments', 'thread-1')
    expect(written).toBe(join(root, 'owner', 'mousse-attachments', 'thread-1'))
    place(written, 'pasted.txt')
    place(join(root, 'real', 'owner', 'mousse-attachments', 'thread-1'), 'other.txt')
    expect(await removeThreadAttachments('thread-1', spelled)).toEqual({ result: 'removed' })
    expect(existsSync(written)).toBe(false)
    expect(readFileSync(join(root, 'real', 'owner', 'mousse-attachments', 'thread-1', 'other.txt'), 'utf8')).toBe('kept')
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
