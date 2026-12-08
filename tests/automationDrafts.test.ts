import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import { BotScheduleBook } from '../src/mms/scheduled/botJobs'
import { ScheduledJobService } from '../src/mms/scheduled/ScheduledJobService'
import { AutomationDrafts, cliNameOf, REQUEST_URL_PROBLEM, type AutomationDraftsDeps } from '../src/mms/automations/AutomationDrafts'
import { buildAutomationIndex } from '../src/mms/automations/AutomationIndex'
import { automationManagerWorkspace } from '../src/mms/automations/automationManager'
import { automationTools, type AutomationToolHost } from '../src/mms/run/mcp/appTools/automations'
import type { AppToolHost } from '../src/mms/run/mcp/appTools/host'
import type { ToolCallContext } from '../src/mms/run/mcp/appTools/types'
import { resolveRunTarget } from '../src/cli/commands/automation'
import { runNowRefusal } from '../src/mms/scheduled/runNowRefusal'
import type { PermissionMode } from '../src/shared/permissionMode'
import type { Thread } from '../src/shared/types'

let home: string
let previousHome: string | undefined

beforeEach(() => {
  previousHome = process.env.MOUSSE_HOME
  home = mkdtempSync(join(tmpdir(), 'mousse-drafts-'))
  process.env.MOUSSE_HOME = home
})
afterEach(() => {
  if (previousHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

function setup(options: { ceiling?: PermissionMode } = {}) {
  const store = new ScheduledJobStore(MousseConfigStore.load(home))
  const prompts: string[] = []
  const service = new ScheduledJobService({ runIsolated: async (prompt) => { prompts.push(prompt); return { text: 'Done.', silent: false } } }, store)
  ;(service as unknown as { stopped: boolean }).stopped = false
  const book = new BotScheduleBook({ jobs: service, label: () => 'Every minute' })
  const threads = new Map<string, Thread>([
    ['t-pr', { id: 't-pr', name: 'Fix checkout', projectId: 'p1', pullRequest: { number: 712 } } as Thread],
    ['t-bot', { id: 't-bot', name: 'Bot chat', projectId: 'p1', pullRequest: { number: 9 }, botOwned: true } as Thread]
  ])
  const reused: string[] = []
  const botSchedules: Array<{ botId: string; prompt: string; name: string }> = []
  const drafts = new AutomationDrafts({
    get: (id) => service.getJob(id),
    list: () => service.listJobs(),
    create: (input) => service.createJob(input),
    update: (id, patch) => service.updateJob(id, patch),
    remove: (id) => service.deleteJob(id),
    pause: (id, reason, until) => service.pauseJob(id, reason, until),
    resume: (id) => service.resumeJob(id),
    updateBotSchedule: (job, patch, device) => book.update(job, patch, { device }),
    projects: () => [{ id: 'p1', name: 'mousse' }],
    thread: (id) => threads.get(id),
    botExists: (id) => id === 'bot_1',
    addBotSchedule: (botId, input) => {
      botSchedules.push({ botId, ...input })
      return service.createJob({ name: input.name, prompt: input.prompt, schedule: input.schedule, tellMe: input.tellMe, bot: { botId, scheduleId: 's1', createdBy: 'owner' } }, { id: `bot-${botId}--s1` })
    },
    personCeiling: () => options.ceiling ?? 'accept_edits',
    reuseThread: (jobId) => { reused.push(jobId); return { id: `thread-for-${jobId}` } }
  })
  const tick = () => (service as unknown as { tickOwned: () => Promise<void> }).tickOwned()
  const settle = () => Promise.all([...(service as unknown as { inFlight: Map<string, Promise<void>> }).inFlight.values()])
  return { store, service, drafts, prompts, tick, settle, reused, botSchedules }
}

const PR_CHECK = {
  name: 'PR check',
  trigger: { kind: 'time', schedule: { kind: 'cron', expr: '0 5 * * 4' } },
  prompt: 'Review open PRs and comment on risky ones.',
  result: { thread: 'new', tellMe: 'news' }
}

describe('automation drafts', () => {
  it('saves a draft with its problems, asks one question, and turns on as the person\'s own automation', () => {
    const { drafts, service } = setup()
    const saved = drafts.save({ ...PR_CHECK, permissionMode: 'full' }, { managerThreadId: 'manager' })
    // No project yet: Turn on stays off, and the manager knows what to ask.
    expect(saved.problems).toEqual(['Which project should it run in?'])
    const stored = service.getJob(saved.draftId)!
    expect(stored).toMatchObject({ enabled: false, nextRunAt: null, draft: { draft: true, draftId: saved.draftId, managerThreadId: 'manager' } })
    // Held to what the person holds, even before Turn on.
    expect(stored.permissionMode).toBe('accept_edits')
    expect(() => drafts.turnOn(saved.draftId)).toThrow('Which project should it run in?')

    drafts.ask({ draftId: saved.draftId, question: 'Which project?', options: ['mousse', 'other', '', 'x', 'y'] }, { managerThreadId: 'manager' })
    expect(service.getJob(saved.draftId)!.draft!.ask).toMatchObject({ question: 'Which project?', options: ['mousse', 'other', 'x', 'y'] })
    drafts.answered(saved.draftId)
    expect(service.getJob(saved.draftId)!.draft!.ask).toBeUndefined()

    expect(drafts.save({ draftId: saved.draftId, project: 'Mousse' }, { managerThreadId: 'manager' }).problems).toEqual([])
    const on = drafts.turnOn(saved.draftId)
    expect(on).toMatchObject({ enabled: true, state: 'scheduled', projectId: 'p1', createThread: true, tellMe: 'look', permissionCeiling: 'accept_edits', permissionMode: 'accept_edits' })
    expect(on.draft).toBeUndefined()
    // A person's creation: no agent label, no end.
    expect(on.createdBy).toBeUndefined()
    expect(on.expiresAt).toBeUndefined()
    expect(Date.parse(on.nextRunAt!)).toBeGreaterThan(Date.now())
    // It stays on through a reload, with no draft left on it.
    const reloaded = new ScheduledJobStore(MousseConfigStore.load(home)).getJob(on.id)!
    expect(reloaded.draft).toBeUndefined()
    expect(reloaded.enabled).toBe(true)
  })

  it('never runs a draft: not when due, not by Run now, not by Resume or enabling it', async () => {
    const { drafts, service, store, prompts, tick, settle } = setup()
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1', trigger: { kind: 'time', schedule: { kind: 'interval', minutes: 1 } } }, { managerThreadId: 'manager' })
    // Even a draft whose next run is somehow due is not claimed.
    store.updateJob(draftId, { nextRunAt: new Date(Date.now() - 60_000).toISOString() })
    await tick()
    await settle()
    expect(prompts).toEqual([])
    expect(runNowRefusal(service.getJob(draftId)!)).toMatch(/is a draft/)
    expect(() => service.triggerJob(draftId)).toThrow(/draft/)
    expect(() => service.resumeJob(draftId)).toThrow(/draft/)
    expect(() => service.updateJob(draftId, { enabled: true })).toThrow(/draft/)
    expect(service.getJob(draftId)!.enabled).toBe(false)
    // Discard deletes it.
    drafts.discard(draftId)
    expect(service.getJob(draftId)).toBeUndefined()
  })

  it('lists drafts in their own section of the index, never in Needs you', () => {
    const { drafts, service } = setup()
    const { draftId } = drafts.save(PR_CHECK, { managerThreadId: 'manager' })
    drafts.ask({ draftId, question: 'Skip draft PRs?', options: ['Yes', 'No'] }, { managerThreadId: 'manager' })
    const index = buildAutomationIndex({ jobs: () => service.listJobs(), thread: () => undefined, threads: () => [], projectName: () => 'mousse', threadMode: () => 'ask', computerName: 'Desk', timeZone: 'UTC' })
    const item = index.items.find((entry) => entry.id === draftId)!
    // The card shows what each run is asked to do, and how much it may do, before Turn on.
    expect(item).toMatchObject({ paused: false, may: 'ask', draft: { draftId, managerThreadId: 'manager', prompt: PR_CHECK.prompt, problems: ['Which project should it run in?'], ask: { question: 'Skip draft PRs?', options: ['Yes', 'No'] } }, result: { thread: 'new' } })
    expect(item.attention).toBeUndefined()
    expect(item.next).toBeUndefined()
  })

  it('maps a CLI trigger to a manual job with a stable name that `automation run` finds', () => {
    const { drafts, service } = setup()
    const first = drafts.save({ ...PR_CHECK, name: 'Deploy preview', project: 'p1', trigger: { kind: 'cli' } }, {})
    const second = drafts.save({ ...PR_CHECK, name: 'Deploy preview!', project: 'p1', trigger: { kind: 'cli' } }, {})
    const a = service.getJob(first.draftId)!
    const b = service.getJob(second.draftId)!
    expect(a).toMatchObject({ schedule: { kind: 'manual' }, cliName: 'deploy-preview' })
    expect(b.cliName).toBe('deploy-preview-2')
    drafts.turnOn(first.draftId)
    expect(service.getJob(first.draftId)!.cliName).toBe('deploy-preview')
    expect(resolveRunTarget(service.listJobs(), 'deploy-preview')).toBe(a.id)
    expect(resolveRunTarget(service.listJobs(), a.id.slice(0, 8))).toBe(a.id)
    expect(resolveRunTarget(service.listJobs(), 'nope')).toBeUndefined()
    expect(cliNameOf('  PR check: Thursday!  ')).toBe('pr-check-thursday')
  })

  it('keeps the trigger it was given, through the tool, the list and the page', async () => {
    const { drafts, service } = setup()
    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: () => undefined }
    const all = automationTools({ automations: () => tools } as unknown as AppToolHost)
    const save = all.find((tool) => tool.name === 'automation_draft_save')
    const update = all.find((tool) => tool.name === 'automation_update')
    const ctx = { caller: { threadId: 'manager', runId: 'r1' }, turn: { threadId: 'manager' }, toolCallId: 'c1' } as unknown as ToolCallContext
    const index = () => buildAutomationIndex({ jobs: () => service.listJobs(), thread: () => undefined, threads: () => [], projectName: () => 'mousse', threadMode: () => 'ask', computerName: 'Desk', timeZone: 'UTC' })
    const rows: Array<{ trigger: Record<string, unknown>; contract: Record<string, unknown>; page: string; urlProblem: boolean }> = [
      { trigger: { kind: 'http' }, contract: { kind: 'http' }, page: 'request', urlProblem: true },
      { trigger: { kind: 'webhook' }, contract: { kind: 'http' }, page: 'request', urlProblem: true },
      { trigger: { kind: 'request' }, contract: { kind: 'http' }, page: 'request', urlProblem: true },
      { trigger: { kind: 'cli', name: 'Ship it' }, contract: { kind: 'cli', name: 'ship-it' }, page: 'on_demand', urlProblem: false },
      { trigger: PR_CHECK.trigger, contract: PR_CHECK.trigger, page: 'time', urlProblem: false }
    ]
    for (const row of rows) {
      const saved = JSON.parse((await save!.handler({ ...PR_CHECK, project: 'p1', trigger: row.trigger }, ctx)).text) as { draftId: string; problems: string[] }
      const listed = drafts.list().find((entry) => entry.id === saved.draftId)!
      expect(listed.trigger, JSON.stringify(row.trigger)).toEqual(row.contract)
      expect(listed.cliName, JSON.stringify(row.trigger)).toBe(row.contract.kind === 'cli' ? 'ship-it' : undefined)
      expect(index().items.find((entry) => entry.id === saved.draftId)!.trigger, JSON.stringify(row.trigger)).toBe(row.page)
      expect(saved.problems.includes(REQUEST_URL_PROBLEM), JSON.stringify(row.trigger)).toBe(row.urlProblem)
    }

    // A CLI draft changed to a webhook loses its CLI name and keeps the webhook on a later save that leaves the trigger out.
    const cli = drafts.save({ ...PR_CHECK, project: 'p1', trigger: { kind: 'cli' } }, { managerThreadId: 'manager' })
    const changed = (JSON.parse((await update!.handler({ id: cli.draftId, trigger: { kind: 'webhook' } }, ctx)).text) as { automation: { trigger: unknown; cliName?: string } }).automation
    expect(changed).toMatchObject({ trigger: { kind: 'http' } })
    expect(changed.cliName).toBeUndefined()
    drafts.save({ draftId: cli.draftId, name: 'Renamed' }, { managerThreadId: 'manager' })
    expect(drafts.contract(service.getJob(cli.draftId)!).trigger).toEqual({ kind: 'http' })
    expect(() => drafts.turnOn(cli.draftId)).toThrow(/request URL/)

    // Once it has a URL, another trigger waits for the person to turn the URL off (its secret goes with it).
    const secrets = new Map<string, string>()
    service.setWebhookSecrets({ write: (ref, value) => { secrets.set(ref, value) }, delete: (ref) => { secrets.delete(ref) } })
    service.enableWebhook(cli.draftId)
    drafts.recheck(cli.draftId)
    expect(service.getJob(cli.draftId)!.draft!.problems).toEqual([])
    // Refused, and nothing of it is saved: the URL stays, with no CLI name.
    expect(() => drafts.save({ draftId: cli.draftId, trigger: { kind: 'cli' } }, { managerThreadId: 'manager' })).toThrow(/still has a request URL/)
    expect(service.getJob(cli.draftId)).toMatchObject({ trigger: { webhook: { scheme: 'mousse' } }, schedule: { kind: 'manual' } })
    expect(service.getJob(cli.draftId)!.cliName).toBeUndefined()
  })

  it('a clock the person gives a request draft replaces its request: On demand afterwards is the CLI', () => {
    const { drafts, service } = setup()
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1', trigger: { kind: 'webhook' } }, { managerThreadId: 'manager' })
    // Edit details saves the schedule through the protocol, then the draft is re-checked.
    service.updateJob(draftId, { schedule: { kind: 'interval', minutes: 60 } })
    drafts.recheck(draftId)
    service.updateJob(draftId, { schedule: { kind: 'manual' } })
    drafts.recheck(draftId)
    const job = service.getJob(draftId)!
    expect(drafts.contract(job).trigger).toMatchObject({ kind: 'cli' })
    expect(job.draft).toMatchObject({ problems: [] })
    expect(job.draft!.request).toBeUndefined()
  })

  it('takes Who from the person, never the manager: a bot\'s draft turns on as the bot\'s own schedule', () => {
    const { drafts, service, botSchedules } = setup()
    expect(() => drafts.save({ ...PR_CHECK, agent: { kind: 'bot', botId: 'bot_1' } }, { managerThreadId: 'manager' })).toThrow(/picked by the person/)
    // The person picked Pip in the composer: the manager's next draft is Pip's, and needs no project.
    drafts.nextWho({}, { kind: 'bot', botId: 'bot_1' })
    const pip = drafts.save(PR_CHECK, { managerThreadId: 'manager' })
    expect(pip.problems).toEqual([])
    expect(drafts.list().find((entry) => entry.id === pip.draftId)!.agent).toEqual({ kind: 'bot', botId: 'bot_1' })
    // A bot runs on any When but a pull request: once, when it is run, or on a request URL keep Turn on on.
    for (const trigger of [{ kind: 'cli' }, { kind: 'http' }, { kind: 'time', schedule: { kind: 'once', runAt: '2099-01-01T09:00:00.000Z' } }])
      expect(drafts.save({ draftId: pip.draftId, trigger }, { managerThreadId: 'manager' }).problems).toEqual([])
    expect(drafts.save({ draftId: pip.draftId, trigger: { kind: 'thread_event', threadId: 't-pr', events: ['review'] } }, { managerThreadId: 'manager' }).problems).toContainEqual(expect.stringMatching(/does not wake on a pull request/))
    drafts.save({ draftId: pip.draftId, trigger: PR_CHECK.trigger }, { managerThreadId: 'manager' })
    const on = drafts.turnOn(pip.draftId)
    expect(botSchedules).toEqual([expect.objectContaining({ botId: 'bot_1', name: 'PR check', prompt: PR_CHECK.prompt })])
    expect(on.bot).toMatchObject({ botId: 'bot_1' })
    expect(service.getJob(pip.draftId)).toBeUndefined()
    // Changing Who on the card back to the default agent asks for a project again.
    drafts.nextWho({}, { kind: 'default' })
    const plain = drafts.save(PR_CHECK, { managerThreadId: 'manager' })
    drafts.setWho(plain.draftId, { kind: 'bot', botId: 'bot_1' })
    expect(service.getJob(plain.draftId)!.draft).toMatchObject({ who: { kind: 'bot', botId: 'bot_1' }, problems: [] })
    drafts.setWho(plain.draftId, { kind: 'default' })
    expect(service.getJob(plain.draftId)!.draft!.problems).toEqual(['Which project should it run in?'])
  })

  it('turns a bot\'s CLI draft on as the bot\'s on-demand automation, with the name `automation run` finds', () => {
    const { drafts, service, botSchedules } = setup()
    drafts.nextWho({}, { kind: 'bot', botId: 'bot_1' })
    const pip = drafts.save({ ...PR_CHECK, name: 'Deploy preview', trigger: { kind: 'cli' } }, { managerThreadId: 'manager' })
    expect(pip.problems).toEqual([])
    const on = drafts.turnOn(pip.draftId)
    expect(botSchedules).toEqual([expect.objectContaining({ botId: 'bot_1', schedule: { kind: 'manual' }, cliName: 'deploy-preview' })])
    expect(on.bot).toMatchObject({ botId: 'bot_1' })
    expect(service.getJob(pip.draftId)).toBeUndefined()
  })

  it('reads the rest of the contract: a pull request event and one reused thread', () => {
    const { drafts, service, reused } = setup()
    const event = drafts.save({ ...PR_CHECK, project: 'p1', trigger: { kind: 'thread_event', threadId: 't-pr', events: ['review'] } }, {})
    expect(event.problems).toEqual([])
    expect(service.getJob(event.draftId)).toMatchObject({ schedule: { kind: 'manual' }, threadId: 't-pr', trigger: { threadEvent: { threadId: 't-pr', number: 712, events: ['review'] } } })
    const reuse = drafts.save({ ...PR_CHECK, project: 'p1', result: { thread: 'reuse', tellMe: 'problems' } }, {})
    const on = drafts.turnOn(reuse.draftId)
    expect(reused).toEqual([reuse.draftId])
    expect(on).toMatchObject({ threadId: `thread-for-${reuse.draftId}`, tellMe: 'needs_you' })
    expect(on.createThread).toBeUndefined()
    expect(drafts.list().find((entry) => entry.id === reuse.draftId)).toMatchObject({ draft: false, result: { thread: 'reuse', tellMe: 'needs_you' } })
  })

  it('updates the clock of a live automation under its existing grant', () => {
    const { drafts, service } = setup({ ceiling: 'auto' })
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1', permissionMode: 'accept_edits' }, {})
    const before = drafts.turnOn(draftId)
    const editor = { threadId: 'manager' }
    const trigger = { kind: 'time', schedule: { kind: 'interval', minutes: 1 } }
    expect(drafts.update({ id: draftId, trigger, permissionMode: 'full' }, editor)).toMatchObject({
      trigger, enabled: true, paused: false, permissionMode: 'accept_edits'
    })
    expect(service.getJob(draftId)?.nextRunAt).not.toBe(before.nextRunAt)
    expect(() => drafts.update({ id: draftId, project: 'elsewhere' }, editor)).toThrow(/no project "elsewhere"/)
    expect(service.getJob(draftId)?.enabled).toBe(true)
  })

  it('drops a queued PR event when a live edit replaces the trigger', () => {
    const { drafts, service, store } = setup()
    const trigger = { kind: 'thread_event', threadId: 't-pr', events: ['review'] }
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1', trigger }, {})
    drafts.turnOn(draftId)
    expect(store.queueThreadEvent(draftId, ['review'])).toBe('started')
    expect(drafts.update({ id: draftId, trigger: { kind: 'cli' } }, { threadId: 'manager' })).toMatchObject({ enabled: true, paused: false })
    expect(store.claimDueJobs()).toEqual([])
    expect(service.getJob(draftId)?.pendingEvent).toBeUndefined()
  })

  it('keeps a timed pause when the prompt or context changes, then resumes on time', () => {
    const { drafts, service, store } = setup()
    const meta = new Map<string, { originThreadId?: string; context?: string }>()
    ;(drafts as unknown as { deps: AutomationDraftsDeps }).deps.meta = { get: (id) => meta.get(id), set: (id, value) => { meta.set(id, value) }, move: () => {} }
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1', context: 'PR #712' }, {})
    drafts.turnOn(draftId)
    const editor = { threadId: 'manager' }
    const tomorrow = new Date(Date.now() + 86_400_000)
    expect(drafts.pause({ id: draftId, reason: 'Away', until: tomorrow.toISOString() }, editor)).toMatchObject({ paused: true, resumeAt: tomorrow.toISOString() })
    expect(drafts.update({ id: draftId, prompt: 'Review open PRs.', context: 'PR #713' }, editor)).toMatchObject({ context: 'PR #713', paused: true, resumeAt: tomorrow.toISOString() })
    expect(store.claimDueJobs(new Date(tomorrow.getTime() - 1))).toEqual([])
    expect(service.getJob(draftId)).toMatchObject({ enabled: false, pausedReason: 'Away' })
    store.claimDueJobs(tomorrow)
    expect(service.getJob(draftId)).toMatchObject({ enabled: true, resumeAt: undefined })
    expect(drafts.update({ id: draftId, context: 'PR #714' }, editor)).toMatchObject({ context: 'PR #714', enabled: true, paused: false })
  })

  it('lets an assigned bot edit, pause and resume its schedule, within its grant', () => {
    const { drafts, service } = setup()
    drafts.nextWho({}, { kind: 'bot', botId: 'bot_1' })
    const { draftId } = drafts.save(PR_CHECK, {})
    const job = drafts.turnOn(draftId)
    const editor = { botId: 'bot_1', device: { limit: 'ask' as const, node: 'phone' } }
    const other = { botId: 'bot_2' }
    const id = job.id
    expect(drafts.list(editor.botId)).toContainEqual(expect.objectContaining({ id }))
    expect(() => drafts.update({ id, prompt: 'Other work' }, other)).toThrow(/own/)
    expect(() => drafts.update({ id, project: 'p1' }, editor)).toThrow(/grant/)
    expect(() => drafts.pause({ id }, other)).toThrow(/own/)
    expect(drafts.update({ id, prompt: 'Review draft PRs.' }, editor)).toMatchObject({ prompt: 'Review draft PRs.', enabled: true, paused: false })
    expect(drafts.pause({ id, until: new Date(Date.now() + 60_000).toISOString() }, editor)).toMatchObject({ paused: true, resumeAt: expect.any(String) })
    expect(() => drafts.update({ id, enabled: true }, other)).toThrow(/own/)
    expect(drafts.update({ id, enabled: true }, editor)).toMatchObject({ enabled: true, paused: false })
    expect(service.getJob(id)).toMatchObject({ resumeAt: undefined, bot: { device: editor.device } })
  })

  it('never leaves both the draft and the bot\'s schedule when Turn on cannot remove the draft', () => {
    const { drafts, service } = setup()
    drafts.nextWho({}, { kind: 'bot', botId: 'bot_1' })
    const { draftId } = drafts.save(PR_CHECK, { managerThreadId: 'manager' })
    const remove = (drafts as unknown as { deps: { remove: (id: string) => boolean } }).deps
    const real = remove.remove
    remove.remove = (id) => { if (id === draftId) throw new Error('disk full'); return real(id) }
    expect(() => drafts.turnOn(draftId)).toThrow(/disk full/)
    expect(service.getJob(draftId)?.draft).toBeDefined()
    expect(service.listJobs().filter((job) => job.bot)).toEqual([])
  })

  it('never watches a bot\'s own thread', () => {
    const { drafts } = setup()
    const saved = drafts.save({ ...PR_CHECK, project: 'p1', trigger: { kind: 'thread_event', threadId: 't-bot', events: ['review'] } }, { managerThreadId: 'manager' })
    expect(saved.problems).toContain('There is no thread t-bot.')
  })

  it('lets any agent\'s thread change any draft or automation, whoever started its turn; a bot only its own drafts', () => {
    const { drafts, service } = setup()
    const mine = drafts.save({ ...PR_CHECK, project: 'p1' }, { managerThreadId: 'manager' }).draftId
    const persons = drafts.save({ ...PR_CHECK, name: 'Nightly build', project: 'p1', permissionMode: 'accept_edits' }, {}).draftId
    drafts.turnOn(persons)
    const botDraft = drafts.save({ ...PR_CHECK, name: 'Bot idea', project: 'p1' }, { botId: 'bot_1' }).draftId
    expect(drafts.update({ id: mine, name: 'PR check weekly' }, { threadId: 'manager' }).name).toBe('PR check weekly')
    expect(drafts.update({ id: persons, prompt: 'Check the nightly build.' }, { threadId: 'chat-1' })).toMatchObject({ prompt: 'Check the nightly build.', enabled: true, paused: false })
    const bot = { botId: 'bot_1' }
    expect(drafts.update({ id: botDraft, name: 'Bot idea 2' }, bot).name).toBe('Bot idea 2')
    expect(() => drafts.update({ id: persons, prompt: 'x' }, bot)).toThrow(/own drafts and schedules/)
    expect(() => drafts.update({ id: mine, prompt: 'x' }, bot)).toThrow(/own drafts and schedules/)
    expect(() => drafts.pause({ id: persons }, bot)).toThrow(/own drafts and schedules/)
    expect(service.getJob(persons)).toMatchObject({ enabled: true, prompt: 'Check the nightly build.' })
  })

  it('holds a draft from an ordinary chat to that chat’s mode, not the profile’s', () => {
    const store = setup({ ceiling: 'full' })
    // The person holds Full access elsewhere; the chat the agent wrote it in runs in Ask before acting.
    ;(store.drafts as unknown as { deps: { personCeiling: (threadId?: string) => string } }).deps.personCeiling = (threadId) => (threadId === 'chat-1' ? 'ask' : 'full')
    const asked = store.drafts.save({ ...PR_CHECK, project: 'p1', permissionMode: 'full' }, { originThreadId: 'chat-1' })
    expect(store.service.getJob(asked.draftId)).toMatchObject({ permissionMode: 'ask', permissionCeiling: 'ask' })
    const unasked = store.drafts.save({ ...PR_CHECK, name: 'Other', project: 'p1' }, { originThreadId: 'chat-1' })
    expect(store.service.getJob(unasked.draftId)!.permissionCeiling).toBe('ask')
    // Turn on holds it there too; a manager's draft takes what the person holds.
    expect(store.drafts.turnOn(unasked.draftId)).toMatchObject({ permissionCeiling: 'ask' })
    const managers = store.drafts.save({ ...PR_CHECK, name: 'Manager', project: 'p1' }, { managerThreadId: 'manager' })
    expect(store.drafts.turnOn(managers.draftId)).toMatchObject({ permissionCeiling: 'full' })
  })
})

describe('the automation tools', () => {
  const ctx = (threadId: string) => ({ caller: { threadId, runId: 'r1' }, turn: { threadId }, toolCallId: 'c1' }) as unknown as ToolCallContext

  it('work for the manager\'s thread, an ordinary chat and a bot, and nowhere else', async () => {
    const { drafts } = setup()
    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: (id) => (id === 'bot-thread' ? 'bot_1' : undefined), ordinaryThread: (id) => id === 'chat-1' }
    const list = automationTools({ automations: () => tools } as unknown as AppToolHost)
    expect(list.map((tool) => tool.name)).toEqual(['automation_draft_save', 'automation_enable', 'automation_ask', 'automation_list', 'automation_update', 'automation_pause', 'run_report'])
    const save = list[0]!
    expect(save.available!({ threadId: 'other' } as never)).toMatch(/not available in this thread/)
    for (const threadId of ['manager', 'chat-1', 'bot-thread']) expect(save.available!({ threadId } as never)).toBe(true)
    // A question under a draft is the manager's and a bot's: a chat's agent asks in its reply.
    const ask = list.find((tool) => tool.name === 'automation_ask')!
    expect(ask.available!({ threadId: 'chat-1' } as never)).toMatch(/ask the person in your reply/)
    const result = JSON.parse((await save.handler({ ...PR_CHECK, project: 'mousse' }, ctx('manager'))).text) as { draftId: string; problems: string[] }
    expect(result.problems).toEqual([])
    // A bot writes its own drafts; it cannot change the manager's.
    expect((await save.handler({ ...PR_CHECK, draftId: result.draftId }, ctx('bot-thread'))).isError).toBe(true)
    const botDraft = JSON.parse((await save.handler(PR_CHECK, ctx('bot-thread'))).text) as { draftId: string }
    expect(drafts.list().find((entry) => entry.id === botDraft.draftId)).toMatchObject({ draft: true })
    await expect(Promise.resolve().then(() => save.handler(PR_CHECK, ctx('other')))).rejects.toThrow(/not available in this thread/)
    // A shape the tool cannot read is an error the agent reads, not a crash.
    expect((await save.handler({ ...PR_CHECK, trigger: { kind: 'weekly' } }, ctx('manager'))).isError).toBe(true)
  })

  it('let an ordinary chat\'s agent change, pause and turn on automations, held to its own thread\'s mode', async () => {
    const { drafts, service } = setup({ ceiling: 'full' })
    ;(drafts as unknown as { deps: { personCeiling: (threadId?: string) => string } }).deps.personCeiling = (threadId) => (threadId === 'chat-1' ? 'accept_edits' : 'full')
    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: () => undefined, ordinaryThread: (id) => id === 'chat-1' }
    const named = (name: string) => automationTools({ automations: () => tools } as unknown as AppToolHost).find((tool) => tool.name === name)!
    const persons = drafts.save({ ...PR_CHECK, name: 'Nightly build', project: 'p1' }, {}).draftId
    drafts.turnOn(persons)
    expect((await named('automation_update').handler({ id: persons, prompt: 'Run the full suite.' }, ctx('chat-1'))).isError).toBeFalsy()
    expect(service.getJob(persons)).toMatchObject({ prompt: 'Run the full suite.', enabled: true, permissionCeiling: 'accept_edits' })
    expect((await named('automation_pause').handler({ id: persons }, ctx('chat-1'))).isError).toBeFalsy()
    expect(service.getJob(persons)).toMatchObject({ enabled: false })
    expect((await named('automation_update').handler({ id: persons, enabled: true }, ctx('chat-1'))).isError).toBeFalsy()
    expect(service.getJob(persons)).toMatchObject({ enabled: true })
    // The manager's draft, turned on from the chat: no wider than the chat's own mode.
    const managers = drafts.save({ ...PR_CHECK, name: 'Manager', project: 'p1', permissionMode: 'full' }, { managerThreadId: 'manager' }).draftId
    const on = JSON.parse((await named('automation_enable').handler({ draftId: managers }, ctx('chat-1'))).text) as { enabled: boolean }
    expect(on.enabled).toBe(true)
    expect(service.getJob(managers)).toMatchObject({ enabled: true, permissionCeiling: 'accept_edits', permissionMode: 'accept_edits' })
  })

  it.each([
    ['moves the resume time', 1, 2, false],
    ['clears the resume time', 1, undefined, false],
    ['keeps an identical timed pause', 1, 1, true],
    ['keeps a repeated indefinite pause', undefined, undefined, true]
  ] as const)('%s when pausing an already paused automation', async (_name, oldDays, newDays, unchanged) => {
    const { drafts, service } = setup()
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1' }, {})
    drafts.turnOn(draftId)
    const now = Date.now()
    const dateIn = (days: number | undefined) => days === undefined ? undefined : new Date(now + days * 86_400_000).toISOString()
    const pausedAt = new Date(now - 60_000).toISOString()
    service.pauseJob(draftId, 'Away', dateIn(oldDays))
    service.updateJob(draftId, { pausedAt })

    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: () => undefined }
    const pause = automationTools({ automations: () => tools } as unknown as AppToolHost).find((tool) => tool.name === 'automation_pause')!
    const until = dateIn(newDays)
    const result = await pause.handler({ id: draftId, ...(until ? { until } : {}) }, ctx('manager'))
    expect(result.isError).toBeFalsy()
    const saved = service.getJob(draftId)!
    expect(saved).toMatchObject({ enabled: false, state: 'paused', pausedReason: 'Away' })
    expect(saved.resumeAt).toBe(until)
    if (unchanged) expect(saved.pausedAt).toBe(pausedAt)
  })

  it('let a bot turn on own drafts and schedules, or write one and turn it on at once, and keep a draft with problems a draft', async () => {
    const { drafts, service } = setup()
    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: (id) => (id === 'bot-thread' ? 'bot_1' : id === 'bot2-thread' ? 'bot_2' : undefined) }
    const enable = automationTools({ automations: () => tools } as unknown as AppToolHost).find((tool) => tool.name === 'automation_enable')!
    expect(enable.available!({ threadId: 'bot-thread' } as never)).toBe(true)
    // A draft the bot wrote, turned on by id: the person's own automation, as their Turn on makes it.
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'mousse', permissionMode: 'full' }, { botId: 'bot_1' })
    // Another bot can't turn it on, nor can it turn on the manager's.
    expect(await enable.handler({ draftId }, ctx('bot2-thread'))).toMatchObject({ isError: true, text: `No draft ${draftId}.` })
    const managers = drafts.save({ ...PR_CHECK, project: 'mousse' }, { managerThreadId: 'manager' }).draftId
    expect(await enable.handler({ draftId: managers }, ctx('bot-thread'))).toMatchObject({ isError: true, text: `No draft ${managers}.` })
    expect(service.getJob(managers)).toMatchObject({ enabled: false, draft: { draft: true } })
    const on = JSON.parse((await enable.handler({ draftId }, ctx('bot-thread'))).text) as { id: string; enabled: boolean; problems: string[]; automation: { draft: boolean } }
    expect(on).toMatchObject({ id: draftId, enabled: true, problems: [], automation: { draft: false, enabled: true } })
    const job = service.getJob(draftId)!
    expect(job.draft).toBeUndefined()
    expect(job).toMatchObject({ enabled: true, permissionCeiling: 'accept_edits', permissionMode: 'accept_edits' })
    expect(job.nextRunAt).not.toBeNull()

    // Fields and no draft: written and turned on in one call.
    const made = JSON.parse((await enable.handler({ ...PR_CHECK, name: 'Morning digest', project: 'mousse' }, ctx('bot-thread'))).text) as { id: string; enabled: boolean }
    expect(made.enabled).toBe(true)
    expect(service.getJob(made.id)).toMatchObject({ name: 'Morning digest', enabled: true })
    expect(service.getJob(made.id)!.draft).toBeUndefined()

    // What keeps Turn on off keeps it a draft: the bot reads why, and nothing runs.
    const held = JSON.parse((await enable.handler({ ...PR_CHECK, name: 'No project' }, ctx('bot-thread'))).text) as { id: string; enabled: boolean; problems: string[] }
    expect(held).toMatchObject({ enabled: false, problems: ['Which project should it run in?'] })
    expect(service.getJob(held.id)).toMatchObject({ enabled: false, draft: { draft: true, botId: 'bot_1', problems: ['Which project should it run in?'] } })
    // Nothing to turn on: said in words.
    expect(await enable.handler({}, ctx('bot-thread'))).toMatchObject({ isError: true, text: expect.stringMatching(/^Pass draftId/) })
  })
})

describe('the tool list', () => {
  it('offers the schedule tools once the profile hands its jobs over after the list was built, and the automation tools to the manager and a person\'s chat', async () => {
    const { createAppToolRegistry } = await import('../src/mms/run/mcp/appTools')
    const { fakeAppToolHost } = await import('./run/appToolsFixture')
    const { drafts } = setup()
    const host = fakeAppToolHost().host
    host.agentAccess = () => ({ level: 'manage', projectIds: [] })
    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: () => undefined, ordinaryThread: (id) => id === 'chat' }
    host.automations = () => tools
    const { registry } = createAppToolRegistry({ host, engine: { delegations: { getLineage: () => undefined } } as never })
    const names = (threadId: string) => registry.listForThread(threadId, 'manage').map((tool) => tool.name)
    expect(names('t1')).not.toContain('schedule_list')
    host.schedules = { jobLimits: () => ({ minIntervalMinutes: 1 }) } as AppToolHost['schedules']
    expect(names('t1')).toEqual(expect.arrayContaining(['schedule_list', 'schedule_create', 'schedule_update', 'schedule_pause', 'schedule_run']))
    expect(names('t1')).not.toContain('automation_draft_save')
    expect(names('manager')).toEqual(expect.arrayContaining(['automation_draft_save', 'automation_ask', 'automation_list', 'automation_update', 'automation_pause']))
    // A person's chat gets them too (#2385); automation_ask stays the manager's and bots'.
    expect(names('chat')).toEqual(expect.arrayContaining(['automation_draft_save', 'automation_list', 'automation_update', 'automation_pause']))
    expect(names('chat')).not.toContain('automation_ask')
  })
})

describe("the Automation manager's workspace", () => {
  it("is the picked project, else the profile's own manager folder", () => {
    const dir = mkdtempSync(join(tmpdir(), 'manager-ws-'))
    try {
      expect(automationManagerWorkspace(dir, dir)).toBe(dir)
      const own = join(dir, 'automation-manager')
      expect(automationManagerWorkspace(dir, undefined)).toBe(own)
      expect(existsSync(own)).toBe(true)
      // A project that is gone (or on another computer) falls back too.
      expect(automationManagerWorkspace(dir, join(dir, 'missing'))).toBe(own)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
