/**
 * The automation inbox of another computer, over two real daemons linked by Bridge. The runs stay with the computer
 * that ran them: a window of this computer lists them with its own (labelled, by qualified ids) and resolves,
 * calibrates and undoes there; the owner answers only for automations it lets another computer see.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { NetError } from '../../../../src/shared/net'
import type { AutomationInbox, InboxCounts, InboxRun } from '../../../../src/shared/automationInbox'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

const folders: string[] = []
afterAll(() => { for (const path of folders) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-inbox-')))
  folders.push(path)
  return path
}

let occurrence = 0
/** A failed run of a job of the owner: one open Needs you item for the person. */
function failedRun(jobId: string, projectId?: string): InboxRun {
  occurrence += 1
  return t.owner.automationRuns!.finish({ jobId, jobName: jobId, occurrenceKey: `o${occurrence}`, failed: true, error: 'No access', ...(projectId ? { projectId } : {}) })
}
const open = (runId: string) => t.owner.automationRuns!.get(runId)!.items.some((item) => !item.resolvedAt)
const list = (): Promise<AutomationInbox> => t.dispatch('automations.inbox.list', {})
const counts = (): Promise<InboxCounts> => t.dispatch('automations.inbox.counts', {})

describe('the inbox of another computer', () => {
  it('lists its runs with this computer’s, labelled and by qualified ids, and feeds the project dots', async () => {
    const project = t.owner.projects.openProject(folder())
    const job = t.owner.scheduled.createJob({ name: 'Deps bump', prompt: 'x', schedule: { kind: 'manual' }, projectId: project.id })
    const run = failedRun(job.id, project.id)
    const mine = t.caller.automationRuns!.finish({ jobId: 'local-job', jobName: 'Local', occurrenceKey: 'here-1', failed: true })
    const inbox = await list()
    const listed = inbox.runs.find((entry) => entry.id === t.qualified(run.id))
    expect(listed).toMatchObject({ jobId: t.qualified(job.id), projectId: t.qualified(project.id), computer: { node: t.node } })
    expect(listed!.items[0]!.runId).toBe(t.qualified(run.id))
    // This computer's run is listed as it is, with no computer.
    expect(inbox.runs.find((entry) => entry.id === mine.id)?.computer).toBeUndefined()
    expect(inbox.unavailable).toBeUndefined()
    const dots = await counts()
    expect(dots.byProject[t.qualified(project.id)]).toBe(1)
    expect(dots.remote).toBe(true)
    // Nothing moved: the run is still only the owner's.
    expect(t.caller.automationRuns!.get(run.id)).toBeUndefined()
  }, 60_000)

  it('resolves, undoes, calibrates and removes a note there, by the qualified id', async () => {
    const job = t.owner.scheduled.createJob({ name: 'Nightly', prompt: 'x', schedule: { kind: 'manual' } })
    const run = failedRun(job.id)
    expect((await t.dispatch('automations.inbox.resolve', { runId: t.qualified(run.id) })).resolved).toBe(1)
    expect(open(run.id)).toBe(false)
    // The newest Resolve of any computer is offered for Undo, and undone on its computer.
    expect((await list()).undo?.runId).toBe(t.qualified(run.id))
    await t.dispatch('automations.inbox.undo', { node: t.node })
    expect(open(run.id)).toBe(true)

    await t.dispatch('automations.inbox.calibrate', { runId: t.qualified(run.id), kind: 'noisy' })
    const [note] = t.owner.automationRuns!.tuning(job.id)
    expect(note).toMatchObject({ kind: 'noisy', runId: run.id })
    const listed = (await list()).tuning.find((entry) => entry.id === t.qualified(note!.id))
    expect(listed).toMatchObject({ jobId: t.qualified(job.id), runId: t.qualified(run.id) })
    await t.dispatch('automations.tuning.remove', { noteId: t.qualified(note!.id) })
    expect(t.owner.automationRuns!.tuning(job.id)).toEqual([])
    expect(t.caller.automationRuns!.tuning()).toEqual([])
  }, 60_000)

  it('lists and answers nothing of an automation the owner does not share', async () => {
    const secret = t.owner.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    const project = t.owner.projects.openProject(folder())
    const hidden = t.owner.scheduled.createJob({ name: 'Private', prompt: 'x', schedule: { kind: 'manual' }, threadId: secret.id, projectId: project.id })
    const run = failedRun(hidden.id, project.id)
    const note = t.owner.automationRuns!.calibrate(run.id, 'missed')!
    const inbox = await list()
    expect(inbox.runs.some((entry) => entry.id === t.qualified(run.id))).toBe(false)
    expect(inbox.tuning.some((entry) => entry.id === t.qualified(note.id))).toBe(false)
    expect((await counts()).byProject[t.qualified(project.id)]).toBeUndefined()
    expect((await t.refused(t.dispatch('automations.inbox.resolve', { runId: t.qualified(run.id) }))).code).toBe('run_not_found')
    expect((await t.refused(t.dispatch('automations.inbox.calibrate', { runId: t.qualified(run.id), kind: 'noisy' }))).code).toBe('run_not_found')
    expect((await t.refused(t.dispatch('automations.tuning.remove', { noteId: t.qualified(note.id) }))).code).toBe('note_not_found')
    expect(open(run.id)).toBe(true)
    expect(t.owner.automationRuns!.tuning(hidden.id)).toHaveLength(1)
    // A person on the owner resolved it: Undo from here leaves that Resolve, and undoes nothing older in its place.
    const shared = t.owner.scheduled.createJob({ name: 'Shared', prompt: 'x', schedule: { kind: 'manual' } })
    const older = failedRun(shared.id)
    t.owner.automationRuns!.resolve(older.id)
    t.owner.automationRuns!.resolve(run.id)
    expect((await t.dispatch('automations.inbox.undo', { node: t.node })).runId).toBeUndefined()
    expect(open(run.id)).toBe(false)
    expect(open(older.id)).toBe(false)
  }, 60_000)

  it('says to update Mousse on an owner without the routed inbox, and that an unreachable one cannot be read; this computer’s runs still show', async () => {
    const mine = t.caller.automationRuns!.finish({ jobId: 'local-job', jobName: 'Local', occurrenceKey: 'here-2', failed: true })
    const client = t.client()
    const real = client.versions.bind(client)
    const spy = vi.spyOn(client, 'versions').mockImplementation(async (...args) => {
      const { 'automations.inbox.list': _list, 'automations.inbox.counts': _counts, ...older } = (await real(...args)) ?? {}
      return older
    })
    try {
      const inbox = await list()
      expect(inbox.unavailable).toEqual([{ node: t.node, name: expect.any(String), reason: 'update' }])
      expect(inbox.runs.some((entry) => entry.computer)).toBe(false)
      expect(inbox.runs.some((entry) => entry.id === mine.id)).toBe(true)
      expect(Object.keys((await counts()).byProject).some((id) => id.startsWith(`${t.node}:`))).toBe(false)
    } finally {
      spy.mockRestore()
    }
    const real2 = t.caller.net.session.bind(t.caller.net)
    const offline = vi.spyOn(t.caller.net, 'session').mockImplementation((node) => {
      if (node === t.node) throw new NetError('peer_offline')
      return real2(node)
    })
    try {
      const inbox = await list()
      expect(inbox.unavailable).toEqual([{ node: t.node, name: expect.any(String), reason: 'unreachable' }])
      expect(inbox.runs.some((entry) => entry.id === mine.id)).toBe(true)
    } finally {
      offline.mockRestore()
    }
  }, 60_000)
})
