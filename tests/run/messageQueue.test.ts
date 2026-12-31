/**
 * The queue's storage and recovery contract (`queue_messages` in run.db, `MessageQueue`):
 *
 * - A command with a request id (submit, edit, remove, reorder, resolve) commits its change with its receipt in
 *   `receipts`: a retry replays the stored result and changes nothing; the same id with other fields, or for another
 *   thread, is refused and changes nothing; a command that throws leaves no change and no receipt.
 * - Every change of ownership after `queued` names the row's dispatch token: a callback with any other token (an
 *   earlier attempt's) changes nothing.
 * - Recovery at boot, at every boundary a crash can leave: consumed with no transcript row yet (written once, row
 *   deleted), consumed with the transcript row already written (no duplicate, row deleted), consumed in a thread whose
 *   data cannot be read (row kept as consumed, never delivered again), dispatched to open a turn (never sent: queued
 *   again in its place), a dispatched steer or provider-owned (uncertain, never sent again on its own; a person resends
 *   or dismisses it; a hidden one is queued again).
 * - A queued workflow command removed from the queue is cancelled by the run database alone, in the removal's
 *   transaction.
 * - Images: a row's removal deletes that message's files only; the orphan sweep leaves young files (an image another
 *   writer staged before its row commits) and removes old ones nobody names.
 * - A compaction holds the queue through its run in `runs`, with no file of its own.
 *
 * Inputs listed: request ids (new, retried, reused with other fields, reused on another thread, failing work);
 * tokens (current, earlier attempt's, none); row states (queued, dispatched, provider_owned, consumed, held,
 * uncertain); thread data (missing row, row present, unreadable); image files (named by a live row, a removed row's,
 * staged without a row and young, orphaned and old).
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectManager } from '../../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../../src/mms/data/ThreadDataStore'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { RunEngine } from '../../src/mms/run/RunEngine'
import { RunStore } from '../../src/mms/run/RunStore'
import { MessageQueue, type QueueOwnership } from '../../src/mms/run/MessageQueue'
import { QUEUE_IMAGES_DIR, queueImageFileName } from '../../src/mms/queue/queueImageFiles'
import { claimNextNormal, clearPendingQueue, demoteSteerItems, dropSteerItems, editQueuedMessage, enqueueMessage, insertQueuedMessage, removeQueuedMessage, reorderQueuedMessages } from '../../src/mms/queue/ThreadMessageQueue'
import type { ChatMessage, QueuedMessage } from '../../src/shared/types'
import { createOrchestrator } from './testOrchestrator'

const roots: string[] = []
const closers: Array<() => void> = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  delete process.env.MOUSSE_HOME
})

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-message-queue-')))
  roots.push(root)
  process.env.MOUSSE_HOME = root
  const projects = new ProjectManager(root)
  const store = new ThreadDataStore(projects, root, { profileId: randomUUID() })
  projects.setThreadStore(store)
  const engine = new RunEngine({ store: new RunStore(new ProfileDatabase({ profileHome: root })), pid: 1 })
  engine.reconcileOnBoot()
  const orch = createOrchestrator(root, store, [], engine)
  closers.push(() => {
    orch.detachRunEngine()
    engine.store.db.close()
  })
  const queue = engine.queue
  const thread = store.createThread('Queued')
  // The thread keeps its data in thread.db, where a consumed message's write is checked by its id.
  store.mutateThreadData(thread.id, () => ({ messages: [userRow('seed', 'seed')] }))
  return { root, store, engine, orch, queue, thread, dir: store.getThreadDir(thread.id) }
}

type Fixture = ReturnType<typeof fixture>

function rowOf(f: Fixture, id: string): { state: QueueOwnership; dispatch_token: string | null } | undefined {
  return f.engine.store.db.statement('SELECT state, dispatch_token FROM queue_messages WHERE message_id = ?').get(id) as never
}

function enqueue(f: Fixture, content: string, extra: Partial<Parameters<typeof enqueueMessage>[1]> = {}): QueuedMessage {
  let item!: QueuedMessage
  f.queue.mutate(f.thread.id, (items) => {
    const added = enqueueMessage(items, { threadId: f.thread.id, content, ...extra })
    item = added.item
    return added.items
  })
  return item
}

/** Claims the next message as a turn's drain does; returns it and its dispatch token. */
function claim(f: Fixture): { item: QueuedMessage; token: string } {
  const token = randomUUID()
  let claimed: QueuedMessage | null = null
  f.queue.mutate(f.thread.id, (items) => {
    const result = claimNextNormal(items, { ownerPid: 999_999_999, ownerToken: token })
    claimed = result.claimed
    return result.items
  })
  expect(claimed).not.toBeNull()
  return { item: claimed!, token }
}

function userRow(id: string, content: string): ChatMessage {
  return { id, role: 'user', content, timestamp: new Date().toISOString() }
}

function transcriptIds(f: Fixture): string[] {
  return f.store.loadThreadData(f.thread.id).messages.map((message) => message.id)
}

describe('queue commands keep their receipt in receipts, in the change\'s transaction', () => {
  // One row per command a request id can carry; each builds its change from the queue as it is.
  const commands: Array<{ kind: string; work: (f: Fixture, ids: string[]) => (items: QueuedMessage[]) => QueuedMessage[] }> = [
    { kind: 'submit', work: (f) => (items) => enqueueMessage(items, { threadId: f.thread.id, content: 'third' }).items },
    { kind: 'edit', work: (_f, ids) => (items) => editQueuedMessage(items, ids[0]!, { content: 'rewritten' }).items },
    { kind: 'remove', work: (_f, ids) => (items) => removeQueuedMessage(items, ids[0]!).items },
    { kind: 'reorder', work: (_f, ids) => (items) => reorderQueuedMessages(items, [...ids].reverse()) }
  ]

  for (const command of commands) {
    it(`${command.kind}: a retry replays, a reused id with other fields or on another thread is refused`, () => {
      const f = fixture()
      const ids = [enqueue(f, 'first').id, enqueue(f, 'second').id]
      const run = (fingerprint: string, threadId = f.thread.id) =>
        f.queue.command(threadId, { clientRequestId: 'req-1', kind: `queue_${command.kind}`, fingerprint }, (items) => ({
          items: command.work(f, ids)(items),
          result: { outcome: command.kind }
        }))
      const first = run('fields-a')
      expect(first.replayed).toBe(false)
      const after = f.queue.list(f.thread.id)
      expect(after).toEqual(first.items)

      const retry = run('fields-a')
      expect(retry).toMatchObject({ replayed: true, result: { outcome: command.kind } })
      expect(f.queue.list(f.thread.id)).toEqual(after)

      expect(() => run('fields-b')).toThrow(expect.objectContaining({ code: 'request_conflict' }))
      const other = f.store.createThread('Other')
      expect(() => run('fields-a', other.id)).toThrow(expect.objectContaining({ code: 'request_conflict' }))
      expect(f.queue.list(f.thread.id)).toEqual(after)
      expect(f.queue.list(other.id)).toEqual([])
      const receipts = f.engine.store.db.statement("SELECT thread_id, command_kind, result FROM receipts WHERE client_request_id LIKE '%req-1'").all() as Array<{ thread_id: string; command_kind: string; result: string }>
      expect(receipts).toHaveLength(1)
      expect(receipts[0]).toMatchObject({ thread_id: f.thread.id, command_kind: `queue_${command.kind}` })
      expect(JSON.parse(receipts[0]!.result)).toMatchObject({ fingerprint: 'fields-a' })
    })
  }

  it('a command whose work throws changes nothing and keeps no receipt, so the same id can be used again', () => {
    const f = fixture()
    const kept = enqueue(f, 'kept')
    const before = f.queue.list(f.thread.id)
    expect(() => f.queue.command(f.thread.id, { clientRequestId: 'req-2', kind: 'queue_remove', fingerprint: 'x' }, (items) => {
      removeQueuedMessage(items, kept.id)
      throw new Error('refused after the change was worked out')
    })).toThrow('refused after')
    expect(f.queue.list(f.thread.id)).toEqual(before)
    const again = f.queue.command(f.thread.id, { clientRequestId: 'req-2', kind: 'queue_remove', fingerprint: 'x' }, (items) => ({ items: removeQueuedMessage(items, kept.id).items, result: {} }))
    expect(again.replayed).toBe(false)
    expect(f.queue.list(f.thread.id)).toEqual([])
  })
})

describe('every change of ownership names the dispatch token', () => {
  // From each state the transition is allowed in: the current token moves the row, any other token changes nothing.
  const transitions: Array<{ name: string; from: QueueOwnership; to: QueueOwnership | 'deleted'; apply: (q: MessageQueue, id: string, token: string) => unknown }> = [
    { name: 'markProviderOwned', from: 'dispatched', to: 'provider_owned', apply: (q, id, token) => q.markProviderOwned(id, token) },
    { name: 'requeue (dispatched)', from: 'dispatched', to: 'queued', apply: (q, id, token) => q.requeue(id, token) },
    { name: 'requeue (provider_owned)', from: 'provider_owned', to: 'queued', apply: (q, id, token) => q.requeue(id, token) },
    { name: 'hold', from: 'provider_owned', to: 'held', apply: (q, id, token) => q.hold(id, token) },
    { name: 'redispatch', from: 'provider_owned', to: 'dispatched', apply: (q, id, token) => q.redispatch(id, token) },
    { name: 'markUncertain', from: 'dispatched', to: 'uncertain', apply: (q, id, token) => q.markUncertain(id, token) },
    { name: 'markConsumed (dispatched)', from: 'dispatched', to: 'consumed', apply: (q, id, token) => q.markConsumed(id, token, { msgId: 'm', transcript: [] }) },
    { name: 'markConsumed (provider_owned)', from: 'provider_owned', to: 'consumed', apply: (q, id, token) => q.markConsumed(id, token, { msgId: 'm', transcript: [] }) },
    { name: 'withdraw', from: 'dispatched', to: 'deleted', apply: (q, id, token) => q.withdraw(id, token) },
    { name: 'finishConsumed', from: 'consumed', to: 'deleted', apply: (q, id, token) => q.finishConsumed(id, token) }
  ]

  /** A row in `state` under a token; returns the token. */
  function rowIn(f: Fixture, state: QueueOwnership): { id: string; token: string } {
    const { item, token } = claim(f)
    if (state === 'provider_owned') expect(f.queue.markProviderOwned(item.id, token)).toBe(true)
    if (state === 'consumed') expect(f.queue.markConsumed(item.id, token, { msgId: 'm', transcript: [] })).toBe(true)
    expect(rowOf(f, item.id)?.state).toBe(state)
    return { id: item.id, token }
  }

  for (const transition of transitions) {
    it(`${transition.name}: a stale token changes nothing, the current one moves ${transition.from} to ${transition.to}`, () => {
      const f = fixture()
      enqueue(f, 'hello')
      const { id, token } = rowIn(f, transition.from)
      const before = rowOf(f, id)
      const stale = transition.apply(f.queue, id, randomUUID())
      expect(stale === false || stale === null).toBe(true)
      expect(rowOf(f, id)).toEqual(before)
      const moved = transition.apply(f.queue, id, token)
      expect(moved === false || moved === null).toBe(false)
      if (transition.to === 'deleted') expect(rowOf(f, id)).toBeUndefined()
      else expect(rowOf(f, id)?.state).toBe(transition.to)
    })
  }

  it('a late callback from an earlier attempt cannot consume a message sent again under a new token', () => {
    const f = fixture()
    enqueue(f, 'hello')
    const first = claim(f)
    expect(f.queue.requeue(first.item.id, first.token)).toBe(true)
    const second = claim(f)
    expect(second.item.id).toBe(first.item.id)
    expect(f.queue.markConsumed(first.item.id, first.token, { msgId: 'late', transcript: [] })).toBe(false)
    expect(f.queue.markProviderOwned(first.item.id, first.token)).toBe(false)
    expect(rowOf(f, first.item.id)).toEqual({ state: 'dispatched', dispatch_token: second.token })
  })

  it('what a device left is found in every thread, while no turn has it', () => {
    const f = fixture()
    const second = f.store.createThread('Second')
    const sentFrom = { starter: `nod_${'7'.repeat(26)}` as never }
    enqueue(f, 'waits', sentFrom)
    enqueue(f, 'from another device', { starter: `nod_${'8'.repeat(26)}` as never })
    enqueue(f, 'the person here')
    const held = enqueue(f, 'held by a Stop', sentFrom)
    f.queue.hold(held.id, f.queue.dispatch(held.id)!)
    f.queue.dispatch(enqueue(f, 'a turn has it', sentFrom).id)
    f.queue.mutate(second.id, (items) => enqueueMessage(items, { threadId: second.id, content: 'in the second', ...sentFrom }).items)
    expect(f.queue.waitingFrom((starter) => starter === `nod_${'7'.repeat(26)}`).map((item) => [item.threadId === second.id, item.content]).sort()).toEqual([
      [false, 'held by a Stop'],
      [false, 'waits'],
      [true, 'in the second']
    ])
  })

  it('a change to the queue keeps a provider-owned row as it is', () => {
    const f = fixture()
    enqueue(f, 'owned')
    const { item, token } = claim(f)
    f.queue.markProviderOwned(item.id, token)
    enqueue(f, 'later')
    f.queue.mutate(f.thread.id, (items) => items)
    expect(rowOf(f, item.id)).toEqual({ state: 'provider_owned', dispatch_token: token })
  })
})

describe('boot recovery', () => {
  it('a consumed message with no transcript row yet is written once and its row deleted', () => {
    const f = fixture()
    enqueue(f, 'delivered before the crash')
    const { item, token } = claim(f)
    const message = userRow(randomUUID(), 'delivered before the crash')
    expect(f.queue.markConsumed(item.id, token, { msgId: message.id, transcript: [message] })).toBe(true)
    expect(transcriptIds(f)).not.toContain(message.id)

    f.orch.recoverQueueOnBoot()
    expect(transcriptIds(f).filter((id) => id === message.id)).toHaveLength(1)
    expect(rowOf(f, item.id)).toBeUndefined()
    // A second boot finds nothing to do.
    f.orch.recoverQueueOnBoot()
    expect(transcriptIds(f).filter((id) => id === message.id)).toHaveLength(1)
  })

  it('a consumed message whose transcript row was written before the crash is not written again', () => {
    const f = fixture()
    enqueue(f, 'written already')
    const { item, token } = claim(f)
    const message = userRow(randomUUID(), 'written already')
    expect(f.queue.markConsumed(item.id, token, { msgId: message.id, transcript: [message] })).toBe(true)
    f.store.mutateThreadData(f.thread.id, (current) => ({ messages: [...current.messages, message] }))

    f.orch.recoverQueueOnBoot()
    expect(transcriptIds(f).filter((id) => id === message.id)).toHaveLength(1)
    expect(rowOf(f, item.id)).toBeUndefined()
  })

  it('a consumed message of a thread whose data cannot be read stays consumed: never delivered again, never dropped', () => {
    const f = fixture()
    enqueue(f, 'consumed')
    const { item, token } = claim(f)
    const message = userRow(randomUUID(), 'consumed')
    f.queue.markConsumed(item.id, token, { msgId: message.id, transcript: [message] })
    f.store.finishBackgroundSaves()
    // Replaced by a file that is not a database (a new file: no open connection keeps reading the old one).
    for (const name of ['thread.db', 'thread.db-wal', 'thread.db-shm']) rmSync(join(f.dir, name), { force: true })
    writeFileSync(join(f.dir, 'thread.db'), 'not a database')

    f.orch.recoverQueueOnBoot()
    expect(rowOf(f, item.id)).toEqual({ state: 'consumed', dispatch_token: token })
    // Not listed, so no drain can claim it.
    expect(f.queue.list(f.thread.id)).toEqual([])
  })

  it('a message whose turn never took it waits again in its place; a steer or an owned one becomes uncertain, and a person resends or dismisses each, once', () => {
    const f = fixture()
    enqueue(f, 'was claimed')
    enqueue(f, 'was owned')
    const steer = enqueue(f, 'was steered', { intent: 'steer', steerRunId: 'run-x' })
    const hidden = enqueue(f, 'a notice', { intent: 'steer', steerRunId: 'run-x', internal: true })
    enqueue(f, 'was waiting')
    const claimed = claim(f)
    const owned = claim(f)
    f.queue.markProviderOwned(owned.item.id, owned.token)
    const steered = f.queue.dispatch(steer.id)
    f.queue.markProviderOwned(hidden.id, f.queue.dispatch(hidden.id)!)

    f.orch.recoverQueueOnBoot()
    expect(rowOf(f, claimed.item.id)).toEqual({ state: 'queued', dispatch_token: null })
    // Nobody is shown it, so it waits for nobody.
    expect(rowOf(f, hidden.id)).toEqual({ state: 'queued', dispatch_token: null })
    expect(rowOf(f, steer.id)).toEqual({ state: 'uncertain', dispatch_token: steered })
    expect(f.orch.queueSnapshot(f.thread.id)).toMatchObject({ items: [{ content: 'was claimed' }, { content: 'was waiting' }], claimed: [], uncertain: [{ id: owned.item.id }, { id: steer.id }] })
    // Never sent again on its own: the drain's claim passes over it.
    f.queue.mutate(f.thread.id, (items) => {
      expect(claimNextNormal(items.filter((item) => item.state === 'uncertain'), { ownerPid: 1, ownerToken: 't' }).claimed).toBeNull()
      return items
    })

    expect(f.orch.resolveUncertainQueueItem(f.thread.id, steer.id, 'resend', 'resolve-1')).toEqual({ outcome: 'resent', replayed: false })
    // Queued again: the next drain may send it, under a new token.
    const resent = rowOf(f, steer.id)
    expect(resent?.state === 'queued' || resent?.state === 'dispatched').toBe(true)
    expect(resent?.dispatch_token).not.toBe(steered)
    expect(f.orch.resolveUncertainQueueItem(f.thread.id, owned.item.id, 'dismiss', 'resolve-2')).toEqual({ outcome: 'dismissed', replayed: false })
    expect(rowOf(f, owned.item.id)).toBeUndefined()
    expect(f.orch.resolveUncertainQueueItem(f.thread.id, owned.item.id, 'dismiss', 'resolve-2')).toEqual({ outcome: 'dismissed', replayed: true })
    expect(() => f.orch.resolveUncertainQueueItem(f.thread.id, steer.id, 'dismiss', 'resolve-1')).toThrow(expect.objectContaining({ code: 'request_conflict' }))
    expect(() => f.orch.resolveUncertainQueueItem(f.thread.id, steer.id, 'dismiss', 'resolve-3')).toThrow(expect.objectContaining({ code: 'item_not_uncertain' }))
  })

  it('of what earlier versions left hidden and uncertain, only what the drain can judge is freed', () => {
    const f = fixture()
    const left = (extra: Partial<Parameters<typeof enqueueMessage>[1]>) => enqueue(f, 'hidden', { internal: true, ...extra }).id
    const freed = [left({ inboxIds: ['row-1'] }), left({ intent: 'steer', steerRunId: 'run-x', inboxIds: ['row-2'] }), left({ source: 'resume_now', continuationOfRunId: 'run-p' })]
    // A goal's turn, a continuation already admitted, and a message a person can still answer for.
    const stay = [left({ source: 'goal' }), left({ source: 'resume', continuationOfRunId: 'run-p', runId: 'run-c' }), enqueue(f, 'visible').id]
    f.engine.store.db.statement("UPDATE queue_messages SET state = 'uncertain'").run()
    f.orch.recoverQueueOnBoot()
    expect(freed.map((id) => rowOf(f, id)?.state)).toEqual(['queued', 'queued', 'queued'])
    expect(stay.map((id) => rowOf(f, id)?.state)).toEqual(['uncertain', 'uncertain', 'uncertain'])
  })
})

describe('a removed queued workflow command is cancelled by the run database', () => {
  it('the cancel commits with the removal, and only then', () => {
    const f = fixture()
    const invocationId = randomUUID()
    const item = enqueue(f, '/workflow ship', { workflowInvocationId: invocationId })
    expect(f.queue.workflowCancelled(invocationId)).toBe(false)
    // A removal that fails after the cancel was written rolls the cancel back too.
    expect(() => f.queue.mutate(f.thread.id, (items) => {
      f.queue.cancelWorkflow(invocationId, f.thread.id)
      throw new Error('removal failed')
    })).toThrow('removal failed')
    expect(f.queue.workflowCancelled(invocationId)).toBe(false)

    f.orch.removeQueuedItem(f.thread.id, item.id)
    expect(f.queue.list(f.thread.id)).toEqual([])
    expect(f.queue.workflowCancelled(invocationId)).toBe(true)
  })
})

describe('queued images', () => {
  const png = (seed: string) => Buffer.from(seed.repeat(64)).toString('base64')

  it('a removed message takes only its own files; the sweep keeps young unnamed files and removes old ones', () => {
    const f = fixture()
    const gone = enqueue(f, 'gone', { images: [{ name: 'a.png', mimeType: 'image/png', data: png('a') }] })
    const stays = enqueue(f, 'stays', { images: [{ name: 'b.png', mimeType: 'image/png', data: png('b') }] })
    const imagesDir = join(f.dir, QUEUE_IMAGES_DIR)
    // Another writer staged this file and has not committed its row yet.
    const staged = queueImageFileName(randomUUID(), 0, png('c'))
    writeFileSync(join(imagesDir, staged), png('c'))
    // A crash left this one long ago.
    const orphan = queueImageFileName(randomUUID(), 0, png('d'))
    writeFileSync(join(imagesDir, orphan), png('d'))
    const old = new Date(Date.now() - 2 * 60 * 60_000)
    utimesSync(join(imagesDir, orphan), old, old)
    const goneFile = queueImageFileName(gone.id, 0, png('a'))
    const staysFile = queueImageFileName(stays.id, 0, png('b'))
    expect(readdirSync(imagesDir).sort()).toEqual([goneFile, staysFile, staged, orphan].sort())

    f.orch.removeQueuedItem(f.thread.id, gone.id)
    expect(readdirSync(imagesDir).sort()).toEqual([staysFile, staged, orphan].sort())
    expect(f.queue.list(f.thread.id)[0]!.images).toEqual([{ name: 'b.png', mimeType: 'image/png', data: png('b') }])

    expect(f.queue.sweepImages(f.thread.id, f.dir)).toBe(1)
    expect(existsSync(join(imagesDir, orphan))).toBe(false)
    expect(readdirSync(imagesDir).sort()).toEqual([staysFile, staged].sort())
  })

  it('what a crash left goes after the start, in the queue pass that runs then, not while the start is held up', async () => {
    const f = fixture()
    enqueue(f, 'stays', { images: [{ name: 'b.png', mimeType: 'image/png', data: png('b') }] })
    f.store.setThreadArchived(f.thread.id, true)
    const imagesDir = join(f.dir, QUEUE_IMAGES_DIR)
    const kept = readdirSync(imagesDir)
    const orphan = join(imagesDir, queueImageFileName(randomUUID(), 0, png('d')))
    writeFileSync(orphan, png('d'))
    const old = new Date(Date.now() - 2 * 60 * 60_000)
    utimesSync(orphan, old, old)
    f.orch.recoverQueueOnBoot()
    expect(existsSync(orphan)).toBe(true)
    await f.orch.recoverStartupQueues()
    expect(readdirSync(imagesDir)).toEqual(kept)
  })

  it('a consumed message keeps its files until its transcript write is finished, and the write carries the image', () => {
    const f = fixture()
    const data = png('e')
    enqueue(f, 'with image', { images: [{ name: 'e.png', mimeType: 'image/png', data }] })
    const { item, token } = claim(f)
    const message: ChatMessage = { ...userRow(randomUUID(), 'with image'), images: [{ name: 'e.png', mimeType: 'image/png', data }] }
    f.queue.markConsumed(item.id, token, { msgId: message.id, transcript: [message] })
    const stored = f.engine.store.db.statement('SELECT consumed FROM queue_messages WHERE message_id = ?').get(item.id) as { consumed: string }
    expect(stored.consumed).not.toContain(data)
    const file = join(f.dir, QUEUE_IMAGES_DIR, queueImageFileName(item.id, 0, data))
    expect(existsSync(file)).toBe(true)

    f.orch.recoverQueueOnBoot()
    expect(f.store.loadThreadData(f.thread.id).messages.find((entry) => entry.id === message.id)?.images).toEqual([{ name: 'e.png', mimeType: 'image/png', data }])
    expect(existsSync(file)).toBe(false)
  })
})

describe('a compaction holds the queue through its run', () => {
  it('a message waits while the thread\'s active run is a compaction, and goes once it ends', async () => {
    const f = fixture()
    let finish!: () => void
    const running = f.engine.runLocalAction({ starter: 'local', threadId: f.thread.id, source: 'compact' }, () => new Promise<void>((resolve) => { finish = resolve }))
    await new Promise((resolve) => setImmediate(resolve))
    expect(f.engine.getActiveRun(f.thread.id)?.source).toBe('compact')
    const holds = (f.orch as unknown as { compactionHoldsQueue(threadId: string): boolean }).compactionHoldsQueue.bind(f.orch)
    expect(holds(f.thread.id)).toBe(true)
    finish()
    await running
    expect(holds(f.thread.id)).toBe(false)
  })
})

/** A row left `uncertain` (dispatched, then the daemon stopped); returns the message and the token it was sent under. */
function uncertain(f: Fixture, content: string, extra: Partial<Parameters<typeof enqueueMessage>[1]> = {}): { item: QueuedMessage; token: string } {
  const added = enqueue(f, content, extra)
  // Handed to a provider (a steer by its turn's drain, a message by the claim), then the daemon stopped.
  const token = randomUUID()
  f.queue.mutate(f.thread.id, (items) => items.map((item) => item.id === added.id ? { ...item, state: 'claimed' as const, claim: { ownerPid: 999_999_999, ownerToken: token, claimedAt: new Date().toISOString() } } : item))
  expect(rowOf(f, added.id)).toEqual({ state: 'dispatched', dispatch_token: token })
  expect(f.queue.markUncertain(added.id, token)).toBe(true)
  return { item: added, token }
}

describe('an uncertain row is changed only by a person\'s resend or dismiss', () => {
  // Every change to the waiting messages that rewrites the queue: none may delete an uncertain row or make it deliverable.
  const changes: Array<{ name: string; change: (f: Fixture, uncertainId: string) => (items: QueuedMessage[]) => QueuedMessage[] }> = [
    { name: 'reorder the waiting messages', change: () => (items) => reorderQueuedMessages(items, items.filter((item) => item.state === 'pending').map((item) => item.id).reverse()) },
    { name: 'a new steer joins a run being set up (its insert reorders)', change: (f) => (items) => insertQueuedMessage(items, enqueueMessage([], { threadId: f.thread.id, content: 'steer', intent: 'steer', steerRunId: 'run-x' }).item).items },
    { name: 'demote every steer', change: () => (items) => demoteSteerItems(items, undefined, { toFront: true }) },
    { name: 'drop accepted steers naming it', change: (_f, id) => (items) => dropSteerItems(items, [id]) },
    { name: 'clear the pending queue', change: () => (items) => clearPendingQueue(items) },
    { name: 'remove it as a pending message', change: (_f, id) => (items) => removeQueuedMessage(items, id).items }
  ]

  for (const entry of changes) {
    it(`${entry.name} keeps it uncertain`, () => {
      const f = fixture()
      const { item, token } = uncertain(f, 'sent before the crash', { intent: 'steer' })
      enqueue(f, 'first waiting')
      enqueue(f, 'second waiting')
      f.queue.mutate(f.thread.id, entry.change(f, item.id))
      expect(rowOf(f, item.id)).toEqual({ state: 'uncertain', dispatch_token: token })
      const listed = f.queue.list(f.thread.id).find((entry) => entry.id === item.id)
      expect(listed).toMatchObject({ state: 'uncertain', intent: 'steer' })
      // Never deliverable on its own: no claim takes it.
      f.queue.mutate(f.thread.id, (items) => {
        expect(claimNextNormal(items.filter((entry) => entry.id === item.id), { ownerPid: 1, ownerToken: 't' }).claimed).toBeNull()
        return items
      })
    })
  }
})

describe('a consumed message recovered at boot', () => {
  it('is recovered into the transcript, which is the history the next turn reads', () => {
    const f = fixture()
    enqueue(f, 'first')
    const { item, token } = claim(f)
    const message = userRow(randomUUID(), 'first')
    expect(f.queue.markConsumed(item.id, token, { msgId: message.id, transcript: [message] })).toBe(true)

    f.orch.recoverQueueOnBoot()
    expect(f.store.loadThreadData(f.thread.id).messages.filter((entry) => entry.id === message.id)).toHaveLength(1)
    expect(f.orch.getMessagesForPersistence(f.thread.id).at(-1)?.id).toBe(message.id)
    expect(rowOf(f, item.id)).toBeUndefined()
  })
})

describe('a consumed message\'s run is never left queued', () => {
  it('is marked starting in the transaction that consumes the message, so a crash before the turn starts leaves no queued run', async () => {
    const f = fixture()
    const sent = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: f.thread.id, clientRequestId: 'consumed-run', source: 'gui', prompt: 'run me' })
    if (sent.status !== 'accepted') throw new Error('not accepted')
    expect(f.engine.getRun(sent.runId)?.status).toBe('queued')
    enqueue(f, 'run me', { runId: sent.runId })
    const { item, token } = claim(f)
    // The transcript write fails as a crash would leave it: after the consume, before the turn starts.
    f.orch.setPersistCallback(() => { throw new Error('the daemon died here') })
    const session = f.orch.getOrCreateSession(f.thread.id)
    const internal = f.orch as unknown as {
      sessionAls: { run: <T>(session: unknown, fn: () => T) => T }
      acceptTurnUserInput: (...args: unknown[]) => void
    }
    expect(() => internal.sessionAls.run(session, () =>
      internal.acceptTurnUserInput(session, 'run me', undefined, true, sent.runId, item.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, token)
    )).toThrow('the daemon died here')
    expect(rowOf(f, item.id)?.state).toBe('consumed')
    expect(f.engine.getRun(sent.runId)?.status).toBe('starting')
  })
})

describe('a Stop holds the queue in its own transaction', () => {
  it('holds an admitted steer and leaves an ordinary waiting message of an idle thread alone', () => {
    const f = fixture()
    const steer = enqueue(f, 'join the turn', { intent: 'steer', steerRunId: 'run-being-set-up' })
    const waiting = enqueue(f, 'next turn')
    expect(f.engine.stopSubtree({ threadId: f.thread.id, reason: 'user' }).status).toBe('stopped')
    // Committed with the Stop: no orchestrator step is needed for the steer to wait for the person after a crash.
    expect(rowOf(f, steer.id)?.state).toBe('held')
    expect(rowOf(f, waiting.id)?.state).toBe('queued')
  })
})

describe('dismissing an uncertain message', () => {
  it('cancels its queued run and its workflow command, with its receipt', async () => {
    const f = fixture()
    const sent = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: f.thread.id, clientRequestId: 'dismissed-run', source: 'gui', prompt: '/workflow ship' })
    if (sent.status !== 'accepted') throw new Error('not accepted')
    const invocationId = randomUUID()
    const { item } = uncertain(f, '/workflow ship', { runId: sent.runId, workflowInvocationId: invocationId })

    expect(f.orch.resolveUncertainQueueItem(f.thread.id, item.id, 'dismiss', 'dismiss-1')).toEqual({ outcome: 'dismissed', replayed: false })
    expect(rowOf(f, item.id)).toBeUndefined()
    expect(f.engine.getRun(sent.runId)?.status).toBe('cancelled')
    expect(f.queue.workflowCancelled(invocationId)).toBe(true)
  })

  it('changes nothing when its side effects fail', async () => {
    const f = fixture()
    const sent = await f.engine.dispatch({ kind: 'send', starter: 'local', threadId: f.thread.id, clientRequestId: 'kept-run', source: 'gui', prompt: 'kept' })
    if (sent.status !== 'accepted') throw new Error('not accepted')
    const { item, token } = uncertain(f, 'kept', { runId: sent.runId })
    const cancel = f.engine.markTerminal.bind(f.engine)
    f.engine.markTerminal = () => { throw new Error('cannot cancel') }
    expect(() => f.orch.resolveUncertainQueueItem(f.thread.id, item.id, 'dismiss', 'dismiss-2')).toThrow('cannot cancel')
    f.engine.markTerminal = cancel
    expect(rowOf(f, item.id)).toEqual({ state: 'uncertain', dispatch_token: token })
    expect(f.engine.getRun(sent.runId)?.status).toBe('queued')
  })
})
