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
    await t.dispatch('automations.inbox.undo', { runId: t.qualified(run.id) })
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
    expect((await list()).undo?.runId).not.toBe(t.qualified(run.id))
    for (const runId of [run.id, older.id]) expect((await t.dispatch('automations.inbox.undo', { runId: t.qualified(runId) })).runId).toBeUndefined()
    expect(open(run.id)).toBe(false)
    expect(open(older.id)).toBe(false)
    // Still hidden once its thread is in the trash: the thread's own record says it was private.
    await t.owner.trashThread(secret.id)
    expect(t.owner.threads.getThread(secret.id)).toBeUndefined()
    expect((await list()).runs.some((entry) => entry.id === t.qualified(run.id))).toBe(false)
    expect((await t.refused(t.dispatch('automations.inbox.calibrate', { runId: t.qualified(run.id), kind: 'noisy' }))).code).toBe('run_not_found')
  }, 60_000)

  it('keeps what an automation made from a private chat came from on the owner, and the rest of its entry is shown', async () => {
    const secret = t.owner.threads.createThread('Private chat', undefined, undefined, { started: true, localOnly: true })
    const open = t.owner.threads.createThread('Open chat', undefined, undefined, { started: true })
    const fromSecret = t.owner.scheduled.createJob({ name: 'From a private chat', prompt: 'x', schedule: { kind: 'manual' } })
    const fromOpen = t.owner.scheduled.createJob({ name: 'From an open chat', prompt: 'x', schedule: { kind: 'manual' } })
    t.owner.automationRuns!.setMeta(fromSecret.id, { originThreadId: secret.id, context: 'the salary spreadsheet in that chat' })
    t.owner.automationRuns!.setMeta(fromOpen.id, { originThreadId: open.id, context: 'the flaky login test' })
    failedRun(fromSecret.id)
    failedRun(fromOpen.id)
    const inbox = await list()
    const meta = (jobId: string) => inbox.meta.find((entry) => entry.jobId === t.qualified(jobId))
    expect(meta(fromSecret.id)).toEqual({ jobId: t.qualified(fromSecret.id) })
    expect(JSON.stringify(inbox)).not.toContain('salary spreadsheet')
    expect(meta(fromOpen.id)).toMatchObject({ originThreadId: t.qualified(open.id), context: 'the flaky login test' })
  }, 60_000)

  it('reads the inbox and its dots for another computer without bringing the owner\'s bot runs up to date there', async () => {
    const sync = vi.spyOn(t.owner, 'syncBotRuns')
    try {
      await list()
      await counts()
      expect(sync).not.toHaveBeenCalled()
      // The owner's own read still does.
      t.owner.automationInbox()
      expect(sync).toHaveBeenCalledTimes(1)
    } finally {
      sync.mockRestore()
    }
  }, 60_000)

  it('shows a shared automation’s notes and usage only for runs it may see', async () => {
    const job = t.owner.scheduled.createJob({ name: 'Mixed', prompt: 'x', schedule: { kind: 'manual' } })
    // A run of a shared automation that ran in a private thread (a bot's run, say).
    const secret = t.owner.threads.createThread('Private run', undefined, undefined, { started: true, localOnly: true })
    occurrence += 1
    const key = `o${occurrence}`
    t.owner.automationRuns!.begin({ jobId: job.id, jobName: 'Mixed', occurrenceKey: key, threadId: secret.id })
    expect(t.owner.automationRuns!.addUsage({ threadId: secret.id }, { model: 'm', input: 500, output: 500, cacheRead: 0, cacheWrite: 0 })).toBe(true)
    const hiddenRun = t.owner.automationRuns!.finish({ jobId: job.id, occurrenceKey: key, failed: false })
    const seen = failedRun(job.id)
    const hiddenNote = t.owner.automationRuns!.calibrate(hiddenRun.id, 'noisy')!
    const seenNote = t.owner.automationRuns!.calibrate(seen.id, 'missed')!
    const inbox = await list()
    expect(inbox.tuning.filter((note) => note.jobId === t.qualified(job.id)).map((note) => note.id)).toEqual([t.qualified(seenNote.id)])
    expect(inbox.month.byJob[t.qualified(job.id)]?.tokens ?? 0).toBe(0)
    expect((await t.refused(t.dispatch('automations.tuning.remove', { noteId: t.qualified(hiddenNote.id) }))).code).toBe('note_not_found')
    expect(t.owner.automationRuns!.tuning(job.id)).toHaveLength(2)
  }, 60_000)

  it('offers the newest Resolve of either computer, and Undo of an older offer leaves a newer Resolve', async () => {
    const job = t.owner.scheduled.createJob({ name: 'Order', prompt: 'x', schedule: { kind: 'manual' } })
    const there = failedRun(job.id)
    const here = t.caller.automationRuns!.finish({ jobId: 'local-order', jobName: 'Local', occurrenceKey: 'here-order', failed: true })
    await t.dispatch('automations.inbox.resolve', { runId: t.qualified(there.id) })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await t.dispatch('automations.inbox.resolve', { runId: here.id })
    expect((await list()).undo?.runId).toBe(here.id)
    // A window still offering the owner's older Resolve, after a newer one there: nothing is undone.
    const later = failedRun(job.id)
    t.owner.automationRuns!.resolve(later.id)
    expect((await t.dispatch('automations.inbox.undo', { runId: t.qualified(there.id) })).runId).toBeUndefined()
    expect(open(there.id)).toBe(false)
    expect(open(later.id)).toBe(false)
    await t.dispatch('automations.inbox.undo', { runId: here.id })
    expect(t.caller.automationRuns!.get(here.id)!.items.some((item) => !item.resolvedAt)).toBe(true)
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
