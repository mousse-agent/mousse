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
import { NetError } from '../../../../src/shared/net'
import { writeTriggerPayload } from '../../../../src/mms/scheduled/webhookFiles'
import { qualifyAutomationIndex, RemoteAutomations } from '../../../../src/mms/bridge/routed/remoteAutomations'
import type { NodeId } from '../../../../src/shared/net'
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

/** The owner as if its link went: every session with it is gone. */
async function whileOffline<T>(work: () => Promise<T>): Promise<T> {
  const real = t.caller.net.session.bind(t.caller.net)
  const spy = vi.spyOn(t.caller.net, 'session').mockImplementation((node) => {
    if (node === t.node) throw new NetError('peer_offline')
    return real(node)
  })
  try {
    return await work()
  } finally {
    spy.mockRestore()
  }
}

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

  it('edits it there by its qualified id', async () => {
    const { job } = await t.dispatch('scheduled.create', { node: t.node, input: manual('To rename') })
    const renamed = await t.dispatch('scheduled.update', { id: job.id, patch: { name: 'Renamed there' } })
    expect(renamed.job).toMatchObject({ id: job.id, name: 'Renamed there' })
    expect(t.owner.scheduled.getJob(job.id.split(':')[1])?.name).toBe('Renamed there')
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

  it('never runs or resumes an automation above the limit the owner set for this computer', async () => {
    // A person on the owner made it in Full access; this computer may run Auto-accept edits at most.
    const full = t.owner.scheduled.createJob({ name: 'Owner full', prompt: 'x', schedule: { kind: 'manual' }, permissionMode: 'full', permissionCeiling: 'full' })
    const run = await t.refused(t.dispatch('scheduled.run', { id: t.qualified(full.id) }))
    expect(run).toMatchObject({ code: 'permission_mode_above_ceiling', message: expect.stringMatching(/Full access/) })
    t.owner.scheduled.pauseJob(full.id)
    expect((await t.refused(t.dispatch('scheduled.resume', { id: t.qualified(full.id) }))).code).toBe('permission_mode_above_ceiling')
    // Turning it on through an edit is a Resume too.
    expect((await t.refused(t.dispatch('scheduled.update', { id: t.qualified(full.id), patch: { enabled: true } }))).code).toBe('permission_mode_above_ceiling')
    expect((await t.refused(t.dispatch('scheduled.update', { id: t.qualified(full.id), patch: { name: 'Renamed', enabled: true } }))).code).toBe('permission_mode_above_ceiling')
    expect(t.owner.scheduled.getJob(full.id)).toMatchObject({ name: 'Owner full', enabled: false, state: 'paused' })
    expect(t.owner.scheduled.getJob(full.id)?.runHistory ?? []).toHaveLength(0)
    // Made while this computer could run Full access (in a Full access thread), then its limit was lowered.
    const fullThread = t.thread('Full here')
    t.owner.threads.updateThreadMeta(fullThread.id, { permissionMode: 'full' }, { touch: false })
    await t.owner.net.request('bridge.policy', { node: t.callerNode, maxPermissionMode: 'full' })
    let made: { id: string }
    try {
      made = (await t.dispatch('scheduled.create', { node: t.node, input: manual('Was allowed', { permissionMode: 'full', threadId: t.qualified(fullThread.id) }) })).job
      await t.dispatch('scheduled.pause', { id: made.id })
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, maxPermissionMode: 'accept_edits' })
    }
    expect((await t.refused(t.dispatch('scheduled.resume', { id: made.id }))).code).toBe('permission_mode_above_ceiling')
    expect((await t.refused(t.dispatch('scheduled.run', { id: made.id }))).code).toBe('permission_mode_above_ceiling')
    // One within the limit resumes as before.
    const { job: held } = await t.dispatch('scheduled.create', { node: t.node, input: manual('Within') })
    await t.dispatch('scheduled.pause', { id: held.id })
    expect((await t.dispatch('scheduled.resume', { id: held.id })).job).toMatchObject({ enabled: true })
    await t.dispatch('scheduled.pause', { id: held.id })
    expect((await t.dispatch('scheduled.update', { id: held.id, patch: { enabled: true } })).job).toMatchObject({ enabled: true, state: 'scheduled' })
    // An edit that lowers the mode within the limit may turn it on in the same change.
    const lowered = (await t.dispatch('scheduled.update', { id: t.qualified(full.id), patch: { enabled: true, permissionMode: 'ask' } })).job
    expect(lowered).toMatchObject({ enabled: true, permissionMode: 'ask' })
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
    const refused = await whileOffline(() => t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('While away') })))
    expect(refused.code).toBe('computer_offline')
    expect(refused.message).toMatch(/ is offline\.$/)
    expect(t.caller.scheduled.listJobs()).toHaveLength(before)
    expect(t.owner.scheduled.listJobs()).toHaveLength(owned)
  }, 60_000)

  it('never falls back to this computer when routing is off', async () => {
    const before = t.caller.scheduled.listJobs().length
    t.routing(false)
    try {
      const refused = await t.refused(t.dispatch('scheduled.create', { node: t.node, input: manual('No fallback') }))
      expect(refused.code).toBe('computer_offline')
      const { job } = await (async () => { t.routing(true); try { return await t.dispatch('scheduled.create', { node: t.node, input: manual('Back') }) } finally { t.routing(false) } })()
      expect((await t.refused(t.dispatch('scheduled.update', { id: job.id, patch: { name: 'Here?' } }))).code).toBe('computer_offline')
    } finally {
      t.routing(true)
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

  it('a job of this computer is kept here, as before', async () => {
    const addedBy = t.caller.threads.createThread('Here')
    const job = t.caller.scheduled.createJob({ name: 'Mine, added', prompt: 'x', schedule: { kind: 'manual' }, createdBy: { threadId: addedBy.id }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    await t.dispatch('automations.keep', { jobId: job.id })
    expect(t.caller.scheduled.getJob(job.id)?.expiresAt).toBeUndefined()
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

describe('which actions another computer needs an update for', () => {
  const node = 'n_other' as NodeId
  const index = { items: [], computer: { name: 'Other', timeZone: 'UTC' }, unavailable: [], generatedAt: '' }
  /** A computer that answers its list at once but never says its versions. */
  const silent = (seen: AbortSignal[], readDeadlineMs = 200) => new RemoteAutomations({
    client: {
      call: async () => index,
      versionsOrRefusal: (_node: NodeId, signal?: AbortSignal) => { if (signal) seen.push(signal); return new Promise<never>(() => undefined) }
    },
    computers: () => [{ node, name: 'Other' }],
    online: () => true,
    enabled: () => true,
    self: () => undefined,
    cacheFile: join(folder(), 'other-computers.json'),
    readDeadlineMs
  })

  it('stops waiting for the versions at the list’s deadline and marks nothing', async () => {
    const seen: AbortSignal[] = []
    const [part] = await silent(seen).read()
    expect(part!.computer).toMatchObject({ node, local: false })
    expect(part!.computer.needsUpdateFor).toBeUndefined()
    expect(part!.computer.offline).toBeUndefined()
    // The lookup was told the wait is over, so nothing keeps waiting on the session or its versions.
    expect(seen).toHaveLength(1)
    expect(seen[0]!.aborted).toBe(true)
  }, 10_000)

  it('stops waiting when the caller cancels', async () => {
    const seen: AbortSignal[] = []
    const cancel = new AbortController()
    // The deadline is far off: only the cancel can end the wait.
    const reading = silent(seen, 60_000).read(cancel.signal)
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    cancel.abort()
    const [part] = await reading
    expect(part!.computer.needsUpdateFor).toBeUndefined()
    expect(seen[0]!.aborted).toBe(true)
  }, 10_000)
})

describe('a job another computer lists', () => {
  it('names the thread that made it here by its plain id when an agent here made it, and qualifies any other', () => {
    const OWNER = 'nod_2krtd6ys9dh640r0dyjtj9vrr4'
    const SELF = 'nod_1a4cd1v08sdk6g5ds021e4qk34'
    const { jobs } = qualifyAutomationIndex(OWNER, SELF, {
      items: [],
      jobs: [
        { id: 'job-1', createdBy: { threadId: `${SELF}:thread-1`, node: SELF } },
        { id: 'job-2', createdBy: { threadId: 'thread-2' } }
      ]
    } as never)
    expect(jobs.map((job) => [job.id, job.createdBy?.threadId])).toEqual([
      [`${OWNER}:job-1`, 'thread-1'],
      [`${OWNER}:job-2`, `${OWNER}:thread-2`]
    ])
  })
})

describe('the merged list', () => {
  it('lists the other computer’s automations after this one’s, with its computer and zone', async () => {
    const weekly = t.owner.scheduled.createJob({ name: 'Deps bump', prompt: 'bump', schedule: { kind: 'cron', expr: '0 3 * * 1' } })
    const secret = t.owner.threads.createThread('Hidden', undefined, undefined, { started: true, localOnly: true })
    const hidden = t.owner.scheduled.createJob({ name: 'Hidden', prompt: 'x', schedule: { kind: 'manual' }, threadId: secret.id })
    const mine = t.caller.scheduled.createJob({ name: 'Mine', prompt: 'x', schedule: { kind: 'manual' } })
    const index = await t.dispatch('automations.list', {})
    const row = index.items.find((item: { id: string }) => item.id === t.qualified(weekly.id))
    expect(row).toMatchObject({
      key: `job:${t.qualified(weekly.id)}`,
      link: { kind: 'job', jobId: t.qualified(weekly.id) },
      computer: { node: t.node, local: false, timeZone: expect.any(String) },
      next: { at: expect.any(String) }
    })
    expect(row.computer.offline).toBeUndefined()
    // This computer's rows come first and say so.
    expect(index.items.find((item: { id: string }) => item.id === mine.id)).toMatchObject({ computer: { local: true } })
    // A private thread's automation stays on its computer.
    expect(index.items.some((item: { id: string }) => item.id === t.qualified(hidden.id))).toBe(false)
    expect(index.computers).toEqual([expect.objectContaining({ node: t.node, local: false })])
    // The record that edits it, named the same way.
    expect(index.remoteJobs.find((job: { id: string }) => job.id === t.qualified(weekly.id))).toMatchObject({ name: 'Deps bump' })
    // The CLI gets this computer's list only.
    const cli = await t.dispatch('automations.list', {}, t.connection('cli-1', 'cli'))
    expect(cli.items.some((item: { computer: { local: boolean } }) => !item.computer.local)).toBe(false)
  }, 60_000)

  it('keeps an offline computer’s rows from its last copy, waiting with the reason offline', async () => {
    const weekly = t.owner.scheduled.createJob({ name: 'Weekly while away', prompt: 'x', schedule: { kind: 'cron', expr: '0 3 * * 1' } })
    await t.dispatch('automations.list', {})
    const index = await whileOffline(() => t.dispatch('automations.list', {}))
    const row = index.items.find((item: { id: string }) => item.id === t.qualified(weekly.id))
    expect(row).toMatchObject({ computer: { node: t.node, offline: true, seenAt: expect.any(String) }, active: { state: 'waiting', reason: 'offline' } })
    expect(index.computers[0]).toMatchObject({ offline: true })
    // The copy is on disk: a restart of this computer still lists it while the other is away.
    const remote = t.caller.remoteAutomations as unknown as { cache?: unknown }
    remote.cache = undefined
    const again = await whileOffline(() => t.dispatch('automations.list', {}))
    expect(again.items.some((item: { id: string }) => item.id === t.qualified(weekly.id))).toBe(true)
  }, 60_000)

  it('asks a computer it shows offline: one that answers lists its rows as they are now', async () => {
    const fresh = t.owner.scheduled.createJob({ name: 'Made just now', prompt: 'x', schedule: { kind: 'manual' } })
    vi.spyOn(t.router, 'isOnline').mockReturnValue(false)
    const index = await t.dispatch('automations.list', {})
    const row = index.items.find((item: { id: string }) => item.id === t.qualified(fresh.id))
    expect(row).toMatchObject({ computer: { node: t.node, local: false } })
    expect(row.computer.offline).toBeUndefined()
    vi.restoreAllMocks()
  }, 60_000)

  it('keeps nothing of another computer while routing is off', async () => {
    t.routing(false)
    try {
      const index = await t.dispatch('automations.list', {})
      expect(index.items.some((item: { computer: { local: boolean } }) => !item.computer.local)).toBe(false)
    } finally {
      t.routing(true)
    }
  }, 60_000)
})
