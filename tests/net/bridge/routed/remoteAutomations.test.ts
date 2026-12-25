/**
 * Automations of another computer, over two real daemons linked by Bridge. An automation is stored and run only by
 * the computer that owns it: a window of the other computer adds and edits it there through the routed rows, and the
 * owner keeps to its own limits for that computer. No provider runs: every automation here runs on demand only.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { writeTriggerPayload } from '../../../../src/mms/scheduled/webhookFiles'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

const folders: string[] = []
afterAll(() => { for (const path of folders) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-automations-')))
  folders.push(path)
  return path
}

const manual = (name: string, extra: Record<string, unknown> = {}) => ({ name, prompt: `Do ${name}`, schedule: { kind: 'manual' }, ...extra })

describe('one owning computer per automation', () => {
  it('adds an automation on the computer that owns it, and only there', async () => {
    const before = t.caller.scheduled.listJobs().length
    const project = t.owner.projects.openProject(folder())
    const created = await t.dispatch('scheduled.create', { node: t.node, input: manual('Remote audit', { projectId: t.qualified(project.id) }) })
    // The window gets the owner's job, named the way this computer names it.
    expect(created.job.id).toBe(t.qualified(created.job.id.split(':')[1]))
    expect(created.job.projectId).toBe(t.qualified(project.id))
    expect(created.jobs).toBeUndefined()
    const stored = t.owner.scheduled.getJob(created.job.id.split(':')[1])
    expect(stored).toMatchObject({ name: 'Remote audit', projectId: project.id })
    expect(t.caller.scheduled.listJobs()).toHaveLength(before)
  }, 60_000)

  it('holds the job to the limit the owner set for this computer', async () => {
    // The owner lets another computer run turns in Auto-accept edits at most (the default).
    const refused = await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('Too wide', { permissionMode: 'full' }) }))
    expect(refused.message).toMatch(/cannot run above/)
    const { job } = await t.dispatch('scheduled.create', { node: t.node, input: manual('Held') })
    expect(t.owner.scheduled.getJob(job.id.split(':')[1])?.permissionCeiling).toBe('accept_edits')
    const wider = await t.refused(t.dispatch('scheduled.update', { id: job.id, patch: { permissionMode: 'full' } }))
    expect(wider.message).toMatch(/cannot run above/)
  }, 60_000)

  it('checks and starts a job a bot made for a device at that device\'s limit, not the ceiling saved with it', async () => {
    // A bot made it in a turn held to a phone at Ask, from a Full access thread.
    const held = t.owner.scheduled.createJob({ name: 'Bot made', prompt: 'x', schedule: { kind: 'manual' }, permissionCeiling: 'full', heldTo: { botId: 'b1', node: 'n_phone', limit: 'ask' } })
    t.owner.scheduled.pauseJob(held.id)
    // Its runs ask for Ask, within this computer's Auto-accept edits: Resume from here is not refused.
    expect((await t.dispatch('scheduled.resume', { id: t.qualified(held.id) })).job).toMatchObject({ enabled: true })
    // A run already queued narrows to it before it starts, as to a job edited narrower.
    expect((t.owner.orchestrator as unknown as { limitedByJob(limit: string, schedule: { jobId: string }): string }).limitedByJob('full', { jobId: held.id })).toBe('ask')
    // Once what was saved can't be read, the same.
    const unreadable = t.owner.scheduled.createJob({ name: 'Bot made, unreadable', prompt: 'x', schedule: { kind: 'manual' }, permissionCeiling: 'full', heldTo: { botId: 'b1', node: 'n_phone', limit: 'full', readOnly: true } })
    expect((t.owner.orchestrator as unknown as { limitedByJob(limit: string, schedule: { jobId: string }): string }).limitedByJob('full', { jobId: unreadable.id })).toBe('ask')
  }, 60_000)

  it('is whoever\'s computer last made, reworded or resumed it; pausing it or turning it off leaves whose it is', async () => {
    const { job } = await t.dispatch('scheduled.create', { node: t.node, input: manual('Whose') })
    const id = job.id.split(':')[1]
    const whose = () => t.owner.scheduled.getJob(id)!.starter
    const here = (method: string, params: unknown) => dispatchMethod(
      { mms: t.owner, connection: { id: 'owner-window', clientType: 'gui', capabilities: new Set(), binding: { profileId: t.owner.profileId, epoch: 1 } }, globalSequence: () => t.owner.protocolSequence() } as never, method, params)
    expect(whose()).toBe(t.callerNode)
    for (const [method, params, owner] of [
      ['scheduled.pause', { id }, t.callerNode],
      ['scheduled.resume', { id }, 'local']
    ] as const) {
      await here(method, params)
      expect(whose(), `${method} here`).toBe(owner)
    }
    await t.dispatch('scheduled.update', { id: job.id, patch: { prompt: 'Something else' } })
    expect(whose(), 'reworded there').toBe(t.callerNode)
    await here('scheduled.update', { id, patch: { enabled: false } })
    expect(whose(), 'turned off here').toBe(t.callerNode)
    await here('scheduled.update', { id, patch: { prompt: 'Back again' } })
    expect(whose(), 'reworded here').toBe('local')
  }, 60_000)

  it('a Run now or Resend from another computer is its; what the clock or a request sets off is still whose the schedule is', async () => {
    const ran = vi.spyOn(t.owner.orchestrator, 'runIsolatedScheduledJob').mockResolvedValue({ status: 'ok', text: 'done' } as never)
    try {
      const { id, occurrenceId } = deliveredRequest('Theirs to press', { starter: 'local' })
      const job = t.qualified(id)
      const whose = async (start: () => unknown) => {
        const before = ran.mock.calls.length
        await start()
        await t.owner.scheduled.tickNow()
        await vi.waitFor(() => expect(t.owner.scheduled.getJob(id)).toMatchObject({ state: 'scheduled' }))
        await vi.waitFor(() => expect(ran.mock.calls.length).toBe(before + 1))
        return ran.mock.calls.at(-1)![1].starter
      }
      const byClock = () => t.owner.scheduled.updateJob(id, { nextRunAt: new Date().toISOString() })
      expect(await whose(() => t.dispatch('scheduled.run', { id: job })), 'Run now').toBe(t.callerNode)
      expect(await whose(byClock), 'the clock, after it').toBe('local')
      expect(await whose(() => t.dispatch('automations.request.resend', { jobId: job, occurrenceId })), 'Resend').toBe(t.callerNode)
      expect(t.owner.scheduled.getJob(id)!.starter, 'the schedule').toBe('local')
      const renamedHere = async () => {
        await t.dispatch('scheduled.run', { id: job })
        await dispatchMethod({ mms: t.owner, connection: { id: 'owner-window', clientType: 'gui', capabilities: new Set(), binding: { profileId: t.owner.profileId, epoch: 1 } }, globalSequence: () => 0 } as never, 'scheduled.update', { id, patch: { name: 'Renamed' } })
      }
      expect(await whose(renamedHere), 'Run now, then renamed here before it starts').toBe(t.callerNode)
      // Run now on a paused one also resumes it, as Resume does: the schedule is theirs too.
      t.owner.scheduled.pauseJob(id)
      expect(await whose(() => t.dispatch('scheduled.run', { id: job })), 'Run now while paused').toBe(t.callerNode)
      expect(await whose(byClock), 'the clock, once resumed').toBe(t.callerNode)
    } finally {
      ran.mockRestore()
    }
  }, 60_000)

  it('never lets another computer give an automation a schedule that runs above its limit', async () => {
    const cron = { kind: 'cron', expr: '* * * * *' }
    // The owner's own window: no device limit applies to a person there.
    const ownerDispatch = (method: string, params: unknown) => dispatchMethod(
      { mms: t.owner, connection: { id: 'owner-window', clientType: 'gui', capabilities: new Set(), binding: { profileId: t.owner.profileId, epoch: 1 } }, globalSequence: () => t.owner.protocolSequence() },
      method,
      params
    )
    // A manual one that is on, in Full access: a clock would make it run in Full access every minute.
    const manualFull = t.owner.scheduled.createJob({ name: 'Manual full', prompt: 'x', schedule: { kind: 'manual' }, permissionMode: 'full', permissionCeiling: 'full' })
    const refused = await t.refused(t.dispatch('scheduled.update', { id: t.qualified(manualFull.id), patch: { schedule: cron } }))
    expect(refused.code).toBe('permission_mode_above_ceiling')
    expect(t.owner.scheduled.getJob(manualFull.id)).toMatchObject({ schedule: { kind: 'manual' }, nextRunAt: null })
    // A finished one, given a new schedule.
    const finished = t.owner.scheduled.createJob({ name: 'Finished full', prompt: 'x', schedule: { kind: 'manual' }, permissionMode: 'full', permissionCeiling: 'full' })
    t.owner.scheduled.updateJob(finished.id, { state: 'completed', nextRunAt: null })
    expect((await t.refused(t.dispatch('scheduled.update', { id: t.qualified(finished.id), patch: { schedule: cron } }))).code).toBe('permission_mode_above_ceiling')
    expect(t.owner.scheduled.getJob(finished.id)).toMatchObject({ schedule: { kind: 'manual' }, state: 'completed', nextRunAt: null })
    // The same edits by a person on the owner are allowed.
    expect((await ownerDispatch('scheduled.update', { id: manualFull.id, patch: { schedule: cron } })).job).toMatchObject({ schedule: cron, enabled: true, nextRunAt: expect.any(String) })
    expect((await ownerDispatch('scheduled.update', { id: finished.id, patch: { schedule: cron } })).job).toMatchObject({ schedule: cron, state: 'scheduled', nextRunAt: expect.any(String) })
    // A job within the limit takes a clock from the other computer.
    const { job: within } = await t.dispatch('scheduled.create', { node: t.node, input: manual('Clock within') })
    expect((await t.dispatch('scheduled.update', { id: within.id, patch: { schedule: cron } })).job).toMatchObject({ schedule: cron, nextRunAt: expect.any(String) })
  }, 60_000)

  it('never reaches a private thread through the pull request an automation wakes on', async () => {
    const secret = t.owner.threads.createThread('Secret PR', undefined, undefined, { started: true, localOnly: true })
    t.owner.threads.updateThreadMeta(secret.id, { pullRequest: { number: 77, url: 'https://example.com/pr/77', host: 'example.com', nameWithOwner: 'o/r', headRefName: 'f', baseRefName: 'main', headRepository: null, isCrossRepository: false, linkedAt: new Date().toISOString() } }, { touch: false })
    const owned = t.owner.scheduled.listJobs().length
    const wakeOn = { threadId: t.qualified(secret.id), events: ['review'] }
    // Without an output thread it would run in the private thread; with a new thread per run it would still name it.
    expect((await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('On its PR', { threadEvent: wakeOn }) }))).code).toBe('thread_not_found')
    expect((await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('On its PR, new thread', { threadEvent: wakeOn, createThread: true }) }))).code).toBe('thread_not_found')
    expect(t.owner.scheduled.listJobs()).toHaveLength(owned)
    // One the owner made that wakes on it stays on the owner: not listed, and not acted on.
    const watching = t.owner.scheduled.createJob({ name: 'Watches secret', prompt: 'x', schedule: { kind: 'manual' }, createThread: true, threadEvent: { threadId: secret.id, number: 77, events: ['review'] } })
    const index = await t.dispatch('automations.list', {})
    expect(index.items.some((item: { id: string }) => item.id === t.qualified(watching.id))).toBe(false)
    expect((await t.refused(t.dispatch('scheduled.update', { id: t.qualified(watching.id), patch: { name: 'Seen' } }))).code).toBe('job_not_found')
  }, 60_000)

  it('refuses what only the owner picks, and what another computer may not see', async () => {
    const saved = await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('Saved agent', { agent: { definitionId: 'agent-1' } }) }))
    expect(saved.code).toBe('job_refused')
    const secret = t.owner.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    const bound = t.owner.scheduled.createJob({ name: 'Private', prompt: 'x', schedule: { kind: 'manual' }, threadId: secret.id })
    expect((await t.refused(t.dispatch('scheduled.update', { id: t.qualified(bound.id), patch: { name: 'Seen' } }))).code).toBe('job_not_found')
    expect((await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('In secret', { threadId: t.qualified(secret.id) }) }))).code).toBe('thread_not_found')
    // A project of this computer is not one of the owner's: one call names one computer.
    const mine = t.caller.projects.openProject(folder())
    expect((await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('Mixed', { projectId: mine.id }) }))).code).toBe('mixed_computers')
  }, 60_000)

  it('fails with "<computer> is offline" while the owner is away, and keeps nothing here', async () => {
    const before = t.caller.scheduled.listJobs().length
    const owned = t.owner.scheduled.listJobs().length
    const refused = await t.whileAway(() => t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('While away') })))
    expect(refused.code).toBe('computer_offline')
    expect(refused.message).toMatch(/ is offline\.$/)
    expect(t.caller.scheduled.listJobs()).toHaveLength(before)
    expect(t.owner.scheduled.listJobs()).toHaveLength(owned)
  }, 60_000)

  it('never falls back to this computer when networking is off', async () => {
    const before = t.caller.scheduled.listJobs().length
    await t.networking(false)
    try {
      const refused = await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('No fallback') }))
      expect(refused.code).toBe('computer_offline')
      await t.networking(true)
      const { job } = await t.dispatch('scheduled.create', { node: t.node, input: manual('Back') })
      await t.networking(false)
      expect((await t.refused(t.dispatch('scheduled.update', { id: job.id, patch: { name: 'Here?' } }))).code).toBe('computer_offline')
    } finally {
      await t.networking(true)
    }
    expect(t.caller.scheduled.listJobs()).toHaveLength(before)
  }, 60_000)
})

/** A request automation of the owner with one delivered request whose body the owner keeps (what Resend replays). */
function deliveredRequest(name: string, extra: Record<string, unknown> = {}): { id: string; occurrenceId: string; body: string } {
  const job = t.owner.scheduled.createJob({ name, prompt: 'Handle {{body.action}}', schedule: { kind: 'manual' }, ...extra })
  t.owner.scheduled.enableWebhook(job.id)
  const occurrenceId = `occ-${job.id.slice(0, 8)}`
  const body = '{"action":"kept-on-the-owner"}'
  writeTriggerPayload(t.owner.getProfileHomeDir(), { occurrenceId, jobId: job.id, receivedAt: new Date().toISOString(), bodyBytes: body.length, body })
  expect(t.owner.scheduled.hasWebhookPayload(job.id, occurrenceId)).toBe(true)
  return { id: job.id, occurrenceId, body }
}

describe('Keep and Resend on another computer’s automation', () => {
  it('Keep removes the end on the computer that owns it, by its qualified id', async () => {
    const addedBy = t.thread('Added it')
    const expiresAt = new Date(Date.now() + 5 * 86_400_000).toISOString()
    const job = t.owner.scheduled.createJob({ name: 'Agent added', prompt: 'x', schedule: { kind: 'manual' }, createdBy: { threadId: addedBy.id }, expiresAt })
    const before = t.caller.scheduled.listJobs().length
    await t.dispatch('automations.keep', { jobId: t.qualified(job.id) })
    expect(t.owner.scheduled.getJob(job.id)?.expiresAt).toBeUndefined()
    expect(t.caller.scheduled.listJobs()).toHaveLength(before)
  }, 60_000)

  it('Resend asks the owner to replay the request it stored; the body never comes here', async () => {
    const stored = deliveredRequest('Deploy hook')
    try {
      const answer = await t.dispatch('automations.request.resend', { jobId: t.qualified(stored.id), occurrenceId: stored.occurrenceId })
      expect(Object.keys(answer)).toEqual(['occurrenceId'])
      expect(JSON.stringify(answer)).not.toContain('kept-on-the-owner')
      expect(t.owner.scheduled.listWebhookDeliveries(stored.id).find((row) => row.occurrenceId === answer.occurrenceId)).toMatchObject({ resentFrom: stored.occurrenceId })
    } finally {
      t.owner.scheduled.deleteJob(stored.id)
    }
  }, 60_000)

  it('the owner answers neither for an automation it does not share, and holds Resend to this computer’s limit', async () => {
    const secret = t.owner.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString()
    const hidden = t.owner.scheduled.createJob({ name: 'Private', prompt: 'x', schedule: { kind: 'manual' }, createdBy: { threadId: secret.id }, expiresAt })
    expect((await t.refused(t.dispatch('automations.keep', { jobId: t.qualified(hidden.id) }))).code).toBe('job_not_found')
    expect(t.owner.scheduled.getJob(hidden.id)?.expiresAt).toBe(expiresAt)
    const privateRequest = deliveredRequest('Private hook', { threadId: secret.id })
    expect((await t.refused(t.dispatch('automations.request.resend', { jobId: t.qualified(privateRequest.id), occurrenceId: privateRequest.occurrenceId }))).code).toBe('job_not_found')
    // A person on the owner made it in Full access; this computer may run Auto-accept edits at most.
    const full = deliveredRequest('Full hook', { permissionMode: 'full', permissionCeiling: 'full' })
    expect((await t.refused(t.dispatch('automations.request.resend', { jobId: t.qualified(full.id), occurrenceId: full.occurrenceId }))).code).toBe('permission_mode_above_ceiling')
    for (const id of [privateRequest.id, full.id]) expect(t.owner.scheduled.listWebhookDeliveries(id).some((row) => row.resentFrom)).toBe(false)
  }, 60_000)

  it('Keep on an ended automation that would run again holds it to this computer’s limit; moving an end not yet come is only a date', async () => {
    const addedBy = t.thread('Added in full')
    const weekly = { kind: 'cron', expr: '0 3 * * 1' }
    const past = new Date(Date.now() - 60_000).toISOString()
    // A person on the owner let it run in Full access; this computer may run Auto-accept edits at most.
    const ended = t.owner.scheduled.createJob({ name: 'Ended, full', prompt: 'x', schedule: weekly, createdBy: { threadId: addedBy.id }, expiresAt: past, permissionMode: 'full', permissionCeiling: 'full' })
    expect((await t.refused(t.dispatch('automations.keep', { jobId: t.qualified(ended.id) }))).code).toBe('permission_mode_above_ceiling')
    expect(t.owner.scheduled.getJob(ended.id)?.expiresAt).toBe(past)
    const future = new Date(Date.now() + 86_400_000).toISOString()
    const running = t.owner.scheduled.createJob({ name: 'Not ended, full', prompt: 'x', schedule: weekly, createdBy: { threadId: addedBy.id }, expiresAt: future, permissionMode: 'full', permissionCeiling: 'full' })
    await t.dispatch('automations.keep', { jobId: t.qualified(running.id) })
    expect(t.owner.scheduled.getJob(running.id)?.expiresAt).toBeUndefined()
    const within = t.owner.scheduled.createJob({ name: 'Ended, ask', prompt: 'x', schedule: weekly, createdBy: { threadId: addedBy.id }, expiresAt: past, permissionMode: 'ask', permissionCeiling: 'ask' })
    await t.dispatch('automations.keep', { jobId: t.qualified(within.id) })
    expect(t.owner.scheduled.getJob(within.id)).toMatchObject({ enabled: true })
    expect(t.owner.scheduled.getJob(within.id)?.expiresAt).toBeUndefined()
  }, 60_000)

  it('an owner whose Mousse has no Keep or Resend from here is listed as needing an update, and a call says so', async () => {
    const addedBy = t.thread('Added on old')
    const job = t.owner.scheduled.createJob({ name: 'On an old owner', prompt: 'x', schedule: { kind: 'manual' }, createdBy: { threadId: addedBy.id }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    const current = await t.dispatch('automations.list', {})
    expect(current.computers[0].needsUpdateFor).toBeUndefined()
    const client = t.client()
    const real = client.versions.bind(client)
    const spy = vi.spyOn(client, 'versions').mockImplementation(async (...args) => {
      const { 'automations.keep': _keep, 'automations.request.resend': _resend, ...older } = (await real(...args)) ?? {}
      return older
    })
    try {
      const index = await t.dispatch('automations.list', {})
      expect(index.computers[0].needsUpdateFor).toEqual(['keep', 'resend'])
      expect(index.items.find((item: { id: string }) => item.id === t.qualified(job.id)).computer.needsUpdateFor).toEqual(['keep', 'resend'])
      const refused = await t.refused(t.dispatch('automations.keep', { jobId: t.qualified(job.id) }))
      expect(refused.code).toBe('computer_outdated')
      expect(t.owner.scheduled.getJob(job.id)?.expiresAt).toBeDefined()
    } finally {
      spy.mockRestore()
    }
  }, 60_000)
})

describe('the merged list', () => {
  it('keeps an offline computer’s rows from its last copy, waiting with the reason offline', async () => {
    const weekly = t.owner.scheduled.createJob({ name: 'Weekly while away', prompt: 'x', schedule: { kind: 'cron', expr: '0 3 * * 1' } })
    await t.dispatch('automations.list', {})
    const index = await t.whileAway(() => t.dispatch('automations.list', {}))
    const row = index.items.find((item: { id: string }) => item.id === t.qualified(weekly.id))
    expect(row).toMatchObject({ computer: { node: t.node, offline: true, seenAt: expect.any(String) }, active: { state: 'waiting', reason: 'offline' } })
    expect(index.computers[0]).toMatchObject({ offline: true })
    // The copy is on disk: a restart of this computer still lists it while the other is away.
    const remote = t.caller.remoteAutomations as unknown as { cache?: unknown }
    remote.cache = undefined
    const again = await t.whileAway(() => t.dispatch('automations.list', {}))
    expect(again.items.some((item: { id: string }) => item.id === t.qualified(weekly.id))).toBe(true)
  }, 60_000)

  it('keeps nothing of another computer while networking is off', async () => {
    await t.networking(false)
    try {
      const index = await t.dispatch('automations.list', {})
      expect(index.items.some((item: { computer: { local: boolean } }) => !item.computer.local)).toBe(false)
    } finally {
      await t.networking(true)
    }
  }, 60_000)
})
