/**
 * A job's permission mode is bounded by a ceiling: the mode its creator held when creating or editing it.
 * The daemon sets the ceiling; no request can. These tests cover the helpers, the store, and the protocol
 * (creation, editing, the refused key, and the ceiling given to jobs saved before ceilings existed).
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { isExecutableJobEdit, jobPermissionRequest, permissionAboveCeiling, permissionsAfterEdit } from '../src/mms/scheduled/jobPermission'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import type { PermissionMode } from '../src/shared/permissionMode'
import type { ScheduledJob } from '../src/shared/types'

const MODES: PermissionMode[] = ['ask', 'accept_edits', 'auto', 'full']

describe('what a run of a job asks for', () => {
  it('is the stricter of the job\'s mode and its ceiling, and nothing when the job has neither', () => {
    expect(jobPermissionRequest({})).toBeUndefined()
    expect(jobPermissionRequest({ permissionMode: 'full' })).toBe('full')
    expect(jobPermissionRequest({ permissionCeiling: 'accept_edits' })).toBe('accept_edits')
    for (const mode of MODES) {
      for (const ceiling of MODES) {
        const expected = MODES[Math.min(MODES.indexOf(mode), MODES.indexOf(ceiling))]
        expect(jobPermissionRequest({ permissionMode: mode, permissionCeiling: ceiling })).toBe(expected)
      }
    }
  })

  it('reads a stored value that is not a mode as the strictest mode', () => {
    expect(jobPermissionRequest({ permissionCeiling: 'root' as never })).toBe('ask')
    expect(jobPermissionRequest({ permissionMode: 'full', permissionCeiling: 'root' as never })).toBe('ask')
  })

  it('refuses a mode wider than the ceiling, and nothing else', () => {
    expect(permissionAboveCeiling('full', 'ask')).toMatch(/wider than Ask before acting/)
    expect(permissionAboveCeiling('accept_edits', 'ask')).toBeDefined()
    expect(permissionAboveCeiling('ask', 'full')).toBeUndefined()
    expect(permissionAboveCeiling('full', 'full')).toBeUndefined()
    expect(permissionAboveCeiling(undefined, 'ask')).toBeUndefined()
    expect(permissionAboveCeiling('full', undefined)).toBeUndefined()
  })
})

describe('the permissions of a job after an edit', () => {
  const edit = (options: Omit<Parameters<typeof permissionsAfterEdit>[0], 'canRaise'> & { canRaise?: boolean }) => permissionsAfterEdit({ canRaise: true, ...options })

  it('never raises the ceiling above the editor\'s own', () => {
    for (const stored of MODES) {
      for (const editor of MODES) {
        for (const patchMode of [undefined, null, ...MODES]) {
          for (const executable of [false, true]) {
            const result = edit({ stored: { permissionCeiling: stored }, editor, patchMode, executable })
            if (!result.ok || result.permissionCeiling === undefined) continue
            if (executable || patchMode !== undefined) {
              expect(MODES.indexOf(result.permissionCeiling)).toBeLessThanOrEqual(MODES.indexOf(editor))
            }
            // A mode never exceeds the ceiling it ends up with.
            expect(permissionAboveCeiling(result.permissionMode, result.permissionCeiling)).toBeUndefined()
          }
        }
      }
    }
  })

  it('lowers the ceiling and the mode of a job whose what-it-does is edited by someone holding less', () => {
    expect(edit({ stored: { permissionMode: 'full', permissionCeiling: 'full' }, editor: 'ask', patchMode: undefined, executable: true }))
      .toEqual({ ok: true, permissionMode: 'ask', permissionCeiling: 'ask', changed: true })
    // Holding more than the job's ceiling raises nothing.
    expect(edit({ stored: { permissionCeiling: 'ask' }, editor: 'full', patchMode: undefined, executable: true }))
      .toEqual({ ok: true, permissionMode: undefined, permissionCeiling: 'ask', changed: true })
  })

  it('leaves both fields alone for an edit that changes nothing a run does', () => {
    expect(edit({ stored: { permissionMode: 'full', permissionCeiling: 'full' }, editor: 'ask', patchMode: undefined, executable: false }))
      .toEqual({ ok: true, permissionMode: 'full', permissionCeiling: 'full', changed: false })
  })

  it('takes a mode chosen on purpose up to the editor\'s own, and refuses one above it', () => {
    expect(edit({ stored: { permissionCeiling: 'ask' }, editor: 'full', patchMode: 'full', executable: true }))
      .toEqual({ ok: true, permissionMode: 'full', permissionCeiling: 'full', changed: true })
    expect(edit({ stored: { permissionCeiling: 'full' }, editor: 'accept_edits', patchMode: 'full', executable: true }))
      .toMatchObject({ ok: false, error: expect.stringContaining('wider than Auto-accept edits') })
  })

  it('never lets an agent editor raise a ceiling, whatever mode it chooses', () => {
    // The person-only raise: a stored Ask ceiling becomes Full for an editor holding Full.
    expect(edit({ stored: { permissionCeiling: 'ask' }, editor: 'full', patchMode: 'full', executable: true, canRaise: true })).toMatchObject({ ok: true, permissionCeiling: 'full' })
    // The same edit by an agent: the ceiling stays Ask and the wider mode is refused.
    expect(edit({ stored: { permissionCeiling: 'ask' }, editor: 'full', patchMode: 'full', executable: true, canRaise: false }))
      .toMatchObject({ ok: false, error: expect.stringContaining('wider than Ask before acting') })
    expect(edit({ stored: { permissionCeiling: 'ask' }, editor: 'full', patchMode: 'ask', executable: true, canRaise: false }))
      .toEqual({ ok: true, permissionMode: 'ask', permissionCeiling: 'ask', changed: true })
    for (const stored of MODES) {
      for (const editor of MODES) {
        for (const patchMode of [undefined, null, ...MODES]) {
          for (const executable of [false, true]) {
            const result = edit({ stored: { permissionCeiling: stored }, editor, patchMode, executable, canRaise: false })
            if (!result.ok || result.permissionCeiling === undefined) continue
            expect(MODES.indexOf(result.permissionCeiling)).toBeLessThanOrEqual(MODES.indexOf(stored))
          }
        }
      }
    }
  })

  it('counts what a run does as the fields of an executable edit', () => {
    expect(isExecutableJobEdit({ prompt: 'x' })).toBe(true)
    expect(isExecutableJobEdit({ permissionMode: null })).toBe(true)
    expect(isExecutableJobEdit({ workspace: { kind: 'project' } })).toBe(true)
    expect(isExecutableJobEdit({ name: 'x', enabled: false, repeat: { times: 2 }, schedule: { kind: 'manual' } })).toBe(false)
  })
})

describe('workflow jobs take a permission mode like any job (#338)', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-job-workflow-')) })
  afterEach(() => { rmSync(home, { recursive: true, force: true }) })
  const open = () => new ScheduledJobStore(MousseConfigStore.loadProfile(home))

  it('keeps a mode on a prompt that starts with /, at creation and on an edit, held to its ceiling', () => {
    const store = open()
    const workflow = store.createJob({ name: 'W', prompt: '/deploy', schedule: { kind: 'manual' }, permissionMode: 'accept_edits', permissionCeiling: 'full' })
    expect(workflow).toMatchObject({ permissionMode: 'accept_edits', permissionCeiling: 'full' })
    const plain = store.createJob({ name: 'P', prompt: 'work', schedule: { kind: 'manual' }, permissionMode: 'ask', permissionCeiling: 'ask' })
    expect(store.updateJob(plain.id, { prompt: '/deploy' })).toMatchObject({ prompt: '/deploy', permissionMode: 'ask' })
    expect(() => store.createJob({ name: 'Wide', prompt: '/deploy', schedule: { kind: 'manual' }, permissionMode: 'full', permissionCeiling: 'ask' })).toThrow(/wider than/)
  })
})

describe('the store keeps a job within its ceiling', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-job-ceiling-store-')) })
  afterEach(() => { rmSync(home, { recursive: true, force: true }) })

  const open = () => new ScheduledJobStore(MousseConfigStore.loadProfile(home))
  const input = { name: 'Job', prompt: 'work', schedule: { kind: 'manual' } as const }

  it('stores the mode and the ceiling and refuses a mode above the ceiling', () => {
    const store = open()
    const job = store.createJob({ ...input, permissionMode: 'ask', permissionCeiling: 'accept_edits' })
    expect(open().getJob(job.id)).toMatchObject({ permissionMode: 'ask', permissionCeiling: 'accept_edits' })
    expect(() => store.createJob({ ...input, permissionMode: 'full', permissionCeiling: 'ask' })).toThrow(/wider than Ask before acting/)
    expect(() => store.updateJob(job.id, { permissionMode: 'full' })).toThrow(/wider than Auto-accept edits/)
    // Nothing was stored by the refused calls.
    expect(store.listJobs()).toHaveLength(1)
    expect(store.getJob(job.id)).toMatchObject({ permissionMode: 'ask', permissionCeiling: 'accept_edits' })
  })

  it('stores Auto within an Auto or Full access ceiling, refuses it under Auto-accept edits, and loads a job saved without a mode', () => {
    const store = open()
    const auto = store.createJob({ ...input, permissionMode: 'auto', permissionCeiling: 'full' })
    const old = store.createJob(input)
    const reopened = open()
    expect(reopened.getJob(auto.id)).toMatchObject({ permissionMode: 'auto', permissionCeiling: 'full' })
    expect(jobPermissionRequest(reopened.getJob(auto.id)!)).toBe('auto')
    expect(reopened.getJob(old.id)?.permissionMode).toBeUndefined()
    expect(jobPermissionRequest(reopened.getJob(old.id)!)).toBeUndefined()
    expect(() => store.createJob({ ...input, permissionMode: 'auto', permissionCeiling: 'accept_edits' })).toThrow(/Auto is wider than Auto-accept edits/)
    expect(() => store.updateJob(auto.id, { permissionCeiling: 'auto', permissionMode: 'full' })).toThrow(/wider than Auto\./)
  })

  it('gives a mode with no ceiling the strictest ceiling, and brings the mode down to it', () => {
    const store = open()
    const created = store.createJob({ ...input, permissionMode: 'full' })
    expect(created).toMatchObject({ permissionMode: 'ask', permissionCeiling: 'ask' })
    // A job with neither keeps neither: migration stamps it at the next start.
    const plain = store.createJob(input)
    expect(plain.permissionMode).toBeUndefined()
    expect(plain.permissionCeiling).toBeUndefined()
    // The same for an edit that sets a mode on a job with no ceiling.
    expect(store.updateJob(plain.id, { permissionMode: 'full' })).toMatchObject({ permissionMode: 'ask', permissionCeiling: 'ask' })
  })

  it('works out the permissions of an edit from the job as stored under the lock, so a later edit cannot undo an earlier lowering', () => {
    const store = open()
    const job = store.createJob({ ...input, permissionMode: 'full', permissionCeiling: 'full' })
    const stale = store.getJob(job.id)!
    // Edit one: someone holding Ask changes the prompt, which lowers the ceiling and the mode.
    store.updateJob(job.id, { prompt: 'first' }, { permissions: (current) => permissionsAfterEdit({ stored: current, editor: 'ask', patchMode: undefined, executable: true, canRaise: true }) })
    // Edit two was prepared against the stale job (Full), by an editor holding Full.
    const seen: Array<ScheduledJob['permissionCeiling']> = []
    store.updateJob(job.id, { prompt: 'second' }, {
      permissions: (current) => {
        seen.push(current.permissionCeiling)
        return permissionsAfterEdit({ stored: current, editor: 'full', patchMode: undefined, executable: true, canRaise: true })
      }
    })
    expect(stale.permissionCeiling).toBe('full')
    expect(seen).toEqual(['ask'])
    expect(store.getJob(job.id)).toMatchObject({ prompt: 'second', permissionMode: 'ask', permissionCeiling: 'ask' })
  })

  describe('jobs saved before ceilings existed', () => {
    const seed = (store: ScheduledJobStore): ScheduledJob[] => [
      store.createJob({ ...input, name: 'Bound', threadId: 'thread-ask' }),
      store.createJob({ ...input, name: 'Per run', projectId: 'project-1' }),
      store.createJob({ ...input, name: 'Unknown', threadId: 'thread-missing' }),
      store.createJob({ ...input, name: 'Has one', permissionCeiling: 'full' })
    ]
    const ceilingFor = (job: ScheduledJob): PermissionMode => {
      if (job.threadId === 'thread-ask') return 'ask'
      if (job.threadId === 'thread-missing') throw new Error('thread unreadable')
      return 'accept_edits'
    }

    it('get the thread\'s mode, else the default for threads, else ask, and keep a ceiling they already have', () => {
      const store = open()
      seed(store)
      expect(store.stampMissingPermissionCeilings(ceilingFor)).toBe(3)

      const byName = Object.fromEntries(open().listJobs().map((job) => [job.name, job.permissionCeiling]))
      expect(byName).toEqual({ Bound: 'ask', 'Per run': 'accept_edits', Unknown: 'ask', 'Has one': 'full' })
    })

    it('is safe to run on every start: a second run changes nothing', () => {
      const store = open()
      seed(store)
      store.stampMissingPermissionCeilings(ceilingFor)
      const before = JSON.stringify(open().listJobs())
      expect(open().stampMissingPermissionCeilings(() => 'full')).toBe(0)
      expect(JSON.stringify(open().listJobs())).toBe(before)
    })

    it('treats a ceiling that is not a mode as missing', () => {
      const store = open()
      const job = store.createJob({ ...input, permissionCeiling: 'root' as never })
      expect(store.stampMissingPermissionCeilings(() => 'ask')).toBe(1)
      expect(store.getJob(job.id)?.permissionCeiling).toBe('ask')
    })
  })
})

describe('creating and editing a job through the protocol', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient
  let originalHome: string | undefined

  async function start(): Promise<void> {
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'test' })
    await client.connect()
  }

  async function stop(): Promise<void> {
    await client.close()
    await server.stop()
    await mms.stop()
  }

  beforeEach(async () => {
    originalHome = process.env.MOUSSE_HOME
    home = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-job-ceiling-'))
    process.env.MOUSSE_HOME = home
    await start()
  })

  afterEach(async () => {
    await stop().catch(() => undefined)
    if (originalHome === undefined) delete process.env.MOUSSE_HOME
    else process.env.MOUSSE_HOME = originalHome
    rmSync(home, { recursive: true, force: true })
  })

  const setDefaultMode = async (mode: PermissionMode): Promise<void> => { mms.settings.set({ permissions: { defaultMode: mode } }) }
  const create = (input: Record<string, unknown>) =>
    client.request<{ job: ScheduledJob }>('scheduled.create', { input: { name: 'Job', prompt: 'work', schedule: { kind: 'manual' }, ...input } })
  const update = (id: string, patch: Record<string, unknown>) => client.request<{ job: ScheduledJob }>('scheduled.update', { id, patch })
  const threadWithMode = async (mode: PermissionMode): Promise<string> => {
    const created = await client.request<{ thread: { id: string } }>('threads.create', { name: `thread-${mode}` })
    await client.request('threads.setPermissionMode', { threadId: created.thread.id, mode })
    return created.thread.id
  }

  describe('creation', () => {
    it('gives a job bound to a thread that thread\'s mode as its ceiling, whatever the default is', async () => {
      await setDefaultMode('full')
      const strict = await threadWithMode('ask')
      const middle = await threadWithMode('accept_edits')
      expect((await create({ threadId: strict })).job.permissionCeiling).toBe('ask')
      expect((await create({ threadId: middle })).job.permissionCeiling).toBe('accept_edits')
    })
  })

})
