import { existsSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { cleanupMarkerPath } from '../src/mms/lifecycle/StorageCleanupService'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import type { StorageCleanupReport, StoragePolicy } from '../src/shared/storage'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'
import { archived } from './support/archived'

const DAY = 86_400_000
const inactivePolicy: StoragePolicy = { schemaVersion: 1, worktrees: { inactiveDays: 30, removeMerged: false, trimDays: null, subagentDays: null }, browser: { captureDays: null } }

describe('a worktree retired by a storage rule comes back on demand', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let gui: LocalMmsClient
  let cli: LocalMmsClient
  beforeAll(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    gui = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' }); await gui.connect()
    cli = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'cli' }); await cli.connect()
    // The inactive rule reads ages from the service clock; 40 days ahead makes every fresh thread idle for 40 days.
    mms.storageCleanup.setClockForTests(() => Date.now() + 40 * DAY)
    // Saving the policy arms a scheduled run a minute later, which would retire whatever a test has just
    // restored. Only the manual runs the tests ask for may act.
    const manualRun = mms.storageCleanup.run.bind(mms.storageCleanup)
    vi.spyOn(mms.storageCleanup, 'run').mockImplementation((trigger) => trigger === 'manual' ? manualRun(trigger) : Promise.resolve({} as StorageCleanupReport))
    await gui.request('storage.configure', { policy: inactivePolicy })
  }, 60_000)
  afterAll(async () => {
    vi.restoreAllMocks()
    await gui?.close(); await cli?.close(); await server?.stop(); await mms?.stop(); f?.dispose()
  })

  // Every cleanup run looks at every thread the file has made, retired or not, and each costs it about a tenth
  // of a second, so a file that makes a thread per test gets slower test by test. The tests that only read
  // after the restore retire one thread again and again (`reuse`). A test that writes to the checkout or
  // deletes the thread takes a thread of its own, and a checkout it brought back is removed when it is done,
  // so the next run does not retire that one a second time.
  let shared: string | undefined
  const restored: string[] = []
  afterEach(() => {
    for (const path of restored.splice(0)) if (existsSync(path)) git(f.repo, 'worktree', 'remove', '--force', path)
  })

  async function retiredThread(options: { reuse?: boolean } = {}) {
    const project = mms.projects.openProject(f.repo)
    const threadId = options.reuse && shared ? shared : mms.threads.createThread(`Retired ${Math.random().toString(16).slice(2, 8)}`, project.id).id
    if (options.reuse) shared = threadId
    const { metadata } = await gui.request<{ metadata: { worktreePath: string; generation: number } }>('workspace.restore', { threadId })
    expect(existsSync(metadata.worktreePath)).toBe(true)
    const report = (await gui.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})).report
    expect(report.items.find((entry) => entry.threadId === threadId)).toMatchObject({ rule: 'worktree-inactive', outcome: 'removed' })
    expect(existsSync(metadata.worktreePath)).toBe(false)
    if (!options.reuse) restored.push(metadata.worktreePath)
    return { threadId, worktreePath: metadata.worktreePath, generation: metadata.generation }
  }
  const marker = (threadId: string) => cleanupMarkerPath(mms.threads.lifecycleStore, threadId)

  it('a terminal asked for while cleanup holds the thread is refused with a message that names cleanup', async () => {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread('Cleanup is checking', project.id)
    await gui.request('workspace.restore', { threadId: thread.id })
    const lease = tryAcquireExecutionLease(mms.threads.getThreadDir(thread.id), { source: 'storage-cleanup' })!
    try {
      await expect(gui.request('pty.create', { threadId: thread.id, agentId: 'storage-cleanup-busy' })).rejects.toThrow('Cleanup is checking this thread; try again in a moment')
    } finally { releaseExecutionLeaseHandle(lease) }
  }, 60_000)

  it('storage.cleanup.run is open to a cli client while storage.configure is not', async () => {
    const report = (await cli.request<{ report: StorageCleanupReport }>('storage.cleanup.run', {})).report
    expect(report.trigger).toBe('manual')
    await expect(cli.request('storage.configure', { policy: inactivePolicy })).rejects.toMatchObject({ code: 'handler_error' })
    expect((await cli.request<{ report: StorageCleanupReport | null }>('storage.cleanup.lastReport', {})).report).toMatchObject({ trigger: 'manual' })
  }, 60_000)
})
