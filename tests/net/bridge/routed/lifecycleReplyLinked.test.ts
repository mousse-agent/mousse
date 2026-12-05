/**
 * A lifecycle record of another computer's deleted thread, read over a real link. The folder file ids its purge
 * recorded (NTFS has 64-bit ones) are never sent: the network's strict JSON refuses a number above 2^53, and the
 * caller would see an error for a call that worked.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { canonicalJson } from '../../../../src/mms/net/sync/codec'
import type { TaskLifecycleRecord } from '../../../../src/shared/resourceLifecycle'
import { cleanupAll, linked } from './routerFixture'

afterAll(cleanupAll)

describe('another computer’s purge records over a real link', () => {
  let t: Awaited<ReturnType<typeof linked>>
  beforeAll(async () => {
    t = await linked()
  }, 120_000)

  it('arrive without the file ids a purge recorded, even above 2^53', async () => {
    const { threads } = t.owner
    const thread = threads.createThread('Deleted on its own computer')
    threads.saveThreadData(thread.id, {
      ...threads.loadThreadData(thread.id),
      messages: [{ id: 'message', role: 'user', content: 'A conversation to delete', timestamp: new Date().toISOString() }]
    })
    threads.setThreadArchived(thread.id, true)
    // Keep the real purge ledger in progress so it is visible to the computer asking for inventory.
    const projection = vi.spyOn(threads, 'projectPurgedIndex').mockRejectedValueOnce(new Error('Search index projection interrupted'))
    try {
      // Delete answers once the thread is in the trash; the purge that follows stops part way.
      await t.owner.deleteThreadForGood(thread.id, { human: true, discard: true })
      await t.owner.storageCleanup.deletesSettled()
    } finally { projection.mockRestore() }

    // As an NTFS file index can be: the record's own digest covers it, so it is rewritten with the id.
    const path = threads.lifecycleStore.recordPath(thread.id)
    const record = JSON.parse(readFileSync(path, 'utf8')) as TaskLifecycleRecord
    expect(record.state).toBe('purge-started')
    const purge = record.purge!
    const withIds = purge.items.filter((item) => item.rootIdentity)
    expect(withIds.length).toBeGreaterThan(0)
    for (const item of withIds) item.rootIdentity!.ino = 2 ** 60
    const original = {
      schemaVersion: purge.schemaVersion,
      taskId: purge.taskId,
      generation: purge.generation,
      digest: '',
      items: purge.items.map((item) => ({ ...item, status: 'pending', ...(item.discardState ? { discardState: 'pending' } : {}) })),
      ownedTaskIds: purge.ownedTaskIds,
      blockers: purge.blockers,
      retained: purge.retained,
      exclusiveBytes: purge.exclusiveBytes,
      ...(purge.keepWork ? { keepWork: true } : {}),
      ...(purge.chatOnly ? { chatOnly: true } : {})
    }
    purge.digest = createHash('sha256').update(JSON.stringify(original)).digest('hex')
    writeFileSync(path, JSON.stringify(record))
    // The id is too big for the network's JSON: sent as it is, the reply could not be.
    expect(() => canonicalJson(threads.lifecycleStore.require(thread.id))).toThrow('Unsafe JSON number')

    const reply = await t.dispatch('threads.inventory', { threadId: t.qualified(thread.id) })
    expect(reply.lifecycle).toMatchObject({ taskId: t.qualified(thread.id), state: 'purge-started' })
    expect(reply.lifecycle.purge.items.length).toBe(purge.items.length)
    for (const item of reply.lifecycle.purge.items) expect(item).not.toHaveProperty('rootIdentity')
    expect(() => canonicalJson(reply)).not.toThrow()
  }, 90_000)
})
