/**
 * Where a job's permission mode is: on the job only when it opens a new thread for each run (those threads get it), else
 * on its thread. The store, the protocol, and the one pass over jobs saved when a job could hold its runs below its
 * thread's mode.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import type { PermissionMode } from '../src/shared/permissionMode'
import type { ScheduledJob } from '../src/shared/types'

let home: string
beforeEach(() => { home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-job-mode-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })
const open = () => new ScheduledJobStore(MousseConfigStore.loadProfile(home))
const input = { name: 'Job', prompt: 'work', schedule: { kind: 'manual' } as const }

describe('the store', () => {
  it('keeps a mode on a job that opens a thread for each run, a workflow\'s too, and the profile\'s default when none was picked', () => {
    const store = open()
    expect(store.createJob({ ...input, permissionMode: 'ask' }).permissionMode).toBe('ask')
    expect(store.createJob({ ...input, prompt: '/deploy', permissionMode: 'full' }).permissionMode).toBe('full')
    const plain = store.createJob(input)
    expect(plain.permissionMode).toBe('accept_edits')
    expect(store.updateJob(plain.id, { permissionMode: 'full' })?.permissionMode).toBe('full')
    expect(open().getJob(plain.id)?.permissionMode).toBe('full')
  })

  it('keeps none on a job in a thread or a thread\'s worktree, also when it moves there', () => {
    const store = open()
    expect(store.createJob({ ...input, threadId: 'thread-1', permissionMode: 'ask' })).not.toHaveProperty('permissionMode')
    expect(store.createJob({ ...input, workspace: { kind: 'worktree', path: '/w' }, permissionMode: 'ask' })).not.toHaveProperty('permissionMode')
    const job = store.createJob({ ...input, permissionMode: 'ask' })
    expect(store.updateJob(job.id, { threadId: 'thread-1' })?.permissionMode).toBeUndefined()
  })
})

describe('jobs saved with a mode or a ceiling beside their thread\'s', () => {
  const saved = (jobs: Array<Partial<ScheduledJob> & { name: string; permissionCeiling?: PermissionMode }>): ScheduledJobStore => {
    const store = open()
    for (const job of jobs) store.createJob({ ...input, ...job, permissionMode: undefined })
    const config = (store as unknown as { config: MousseConfigStore }).config
    config.updateScheduledSection({
      jobs: config.getScheduledSection().jobs.map((definition) => {
        const { permissionMode: _settled, ...rest } = definition
        const was = jobs.find((job) => job.name === definition.name)!
        return { ...rest, ...(was.permissionMode ? { permissionMode: was.permissionMode } : {}), ...(was.permissionCeiling ? { permissionCeiling: was.permissionCeiling } : {}) }
      }) as never
    })
    return open()
  }
  const threadMode = (id: string): PermissionMode => id === 'thread-full' ? 'full' : 'ask'
  const byName = (store: ScheduledJobStore) => Object.fromEntries(store.listJobs().map((job) => [job.name, job]))

  it('pauses one in a thread that they held stricter than the thread, says why, and never raises it; the others go on', () => {
    const store = saved([
      { name: 'Mode', threadId: 'thread-full', permissionMode: 'ask', permissionCeiling: 'full' },
      { name: 'Ceiling', threadId: 'thread-full', permissionCeiling: 'accept_edits' },
      { name: 'Same', threadId: 'thread-full', permissionCeiling: 'full' },
      { name: 'Looser', threadId: 'thread-ask', permissionMode: 'full', permissionCeiling: 'full' }
    ])
    expect(store.dropLimits(threadMode)).toBe(4)
    const jobs = byName(open())
    expect(jobs.Mode).toMatchObject({ enabled: false, state: 'paused', pausedReason: "It was held to Ask before acting. Resume it to run it in its thread's mode." })
    expect(jobs.Ceiling).toMatchObject({ enabled: false, state: 'paused', pausedReason: "It was held to Auto-accept edits. Resume it to run it in its thread's mode." })
    expect(jobs.Same).toMatchObject({ enabled: true })
    expect(jobs.Looser).toMatchObject({ enabled: true })
    for (const job of Object.values(jobs)) {
      expect(job.permissionMode).toBeUndefined()
      expect(job).not.toHaveProperty('permissionCeiling')
    }
  })

  it('pauses one a device\'s limit held too, in the same pass, and keeps the stricter mode of the threads it opens', () => {
    const store = saved([
      { name: 'In a thread', threadId: 'thread-full', permissionCeiling: 'ask' },
      { name: 'Opens threads', permissionMode: 'full', permissionCeiling: 'ask' }
    ])
    const config = (store as unknown as { config: MousseConfigStore }).config
    config.updateScheduledSection({ jobs: config.getScheduledSection().jobs.map((job) => ({ ...job, heldTo: { botId: 'b1', node: 'n_phone', limit: 'accept_edits' } })) as never })
    expect(open().dropLimits(threadMode)).toBe(2)
    expect(open().dropLimits(threadMode)).toBe(0)
    const jobs = byName(open())
    for (const job of Object.values(jobs)) {
      expect(job).toMatchObject({ enabled: false, state: 'paused', pausedReason: expect.stringContaining('another device') })
      expect(job).not.toHaveProperty('heldTo')
    }
    expect(jobs['In a thread']!.permissionMode).toBeUndefined()
    expect(jobs['Opens threads']!.permissionMode).toBe('ask')
  })

  it('keeps the strictest of them, and never more than the default for new threads, on one that opens a thread for each run', () => {
    const store = saved([
      { name: 'Ceiling', permissionMode: 'full', permissionCeiling: 'ask' },
      { name: 'Neither' },
      { name: 'Full', permissionMode: 'full', permissionCeiling: 'full' }
    ])
    store.dropLimits(threadMode)
    const jobs = byName(open())
    expect(jobs.Ceiling).toMatchObject({ enabled: true, permissionMode: 'ask' })
    expect(jobs.Neither).toMatchObject({ enabled: true, permissionMode: 'accept_edits' })
    expect(jobs.Full).toMatchObject({ enabled: true, permissionMode: 'accept_edits' })
  })

  it('does it once: a job somebody resumed stays on, and a later start changes nothing', () => {
    const store = saved([{ name: 'Mode', threadId: 'thread-full', permissionMode: 'ask', permissionCeiling: 'full' }])
    store.dropLimits(threadMode)
    const [job] = store.listJobs()
    store.resumeJob(job!.id, 'local')
    expect(open().dropLimits(threadMode)).toBe(0)
    expect(open().getJob(job!.id)).toMatchObject({ enabled: true, state: 'scheduled' })
  })
})

describe('creating and editing a job through the protocol', () => {
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient
  let originalHome: string | undefined

  beforeEach(async () => {
    originalHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint: await server.start(), clientType: 'test' })
    await client.connect()
  })
  afterEach(async () => {
    await client.close().catch(() => undefined)
    await server.stop().catch(() => undefined)
    await mms.stop().catch(() => undefined)
    if (originalHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = originalHome
  })

  const create = (extra: Record<string, unknown>) => client.request<{ job: ScheduledJob }>('scheduled.create', { input: { ...input, ...extra } })
  const update = (id: string, patch: Record<string, unknown>) => client.request<{ job: ScheduledJob }>('scheduled.update', { id, patch })

  it('a person picks and edits any mode of a job that opens a thread for each run', async () => {
    const { job } = await create({ permissionMode: 'full' })
    expect(job.permissionMode).toBe('full')
    expect((await update(job.id, { permissionMode: 'ask' })).job.permissionMode).toBe('ask')
    // An edit of something else leaves it.
    expect((await update(job.id, { prompt: 'other work' })).job.permissionMode).toBe('ask')
  })

  it('refuses a mode for a job in a thread, and the retired ceiling', async () => {
    const thread = mms.threads.createThread('Target')
    const refused = /runs in the thread's permission mode/
    await expect(create({ threadId: thread.id, permissionMode: 'ask' })).rejects.toThrow(refused)
    const { job } = await create({ threadId: thread.id })
    expect(job.permissionMode).toBeUndefined()
    await expect(update(job.id, { permissionMode: 'ask' })).rejects.toThrow(refused)
    await expect(create({ permissionCeiling: 'full' })).rejects.toThrow()
  })
})
