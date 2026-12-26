import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { ScheduledJobStore } from '../src/mms/scheduled/ScheduledJobStore'
import { BotScheduleBook } from '../src/mms/scheduled/botJobs'
import { ScheduledJobService } from '../src/mms/scheduled/ScheduledJobService'
import { AutomationDrafts } from '../src/mms/automations/AutomationDrafts'
import { automationTools, type AutomationToolHost } from '../src/mms/run/mcp/appTools/automations'
import type { AppToolHost } from '../src/mms/run/mcp/appTools/host'
import type { ToolCallContext } from '../src/mms/run/mcp/appTools/types'
import { runNowRefusal } from '../src/mms/scheduled/runNowRefusal'
import { jobRefusal } from '../src/shared/jobMode'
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

function setup(options: { mode?: PermissionMode; modes?: Record<string, PermissionMode> } = {}) {
  const store = new ScheduledJobStore(MousseConfigStore.loadProfile(home))
  const prompts: string[] = []
  const service = new ScheduledJobService({ runIsolated: async (prompt) => { prompts.push(prompt); return { text: 'Done.', silent: false } } }, store)
  ;(service as unknown as { stopped: boolean }).stopped = false
  const book = new BotScheduleBook({ jobs: service, label: () => 'Every minute' })
  const threads = new Map<string, Thread>([
    ['t-pr', { id: 't-pr', name: 'Fix checkout', projectId: 'p1', pullRequest: { number: 712 }, startedAt: '2026-01-01T00:00:00.000Z', permissionMode: options.modes?.['t-pr'] ?? 'accept_edits' } as Thread],
    ['t-new', { id: 't-new', name: 'New chat', projectId: 'p1', pullRequest: { number: 713 } } as Thread],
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
    resume: (id, starter) => service.resumeJob(id, starter),
    updateBotSchedule: (job, patch, starter, editor) => book.update(job, patch, starter, editor),
    projects: () => [{ id: 'p1', name: 'mousse' }],
    thread: (id) => threads.get(id),
    botExists: (id) => id === 'bot_1',
    addBotSchedule: (botId, input) => {
      botSchedules.push({ botId, ...input })
      return service.createJob({ name: input.name, prompt: input.prompt, schedule: input.schedule, tellMe: input.tellMe, bot: { botId, scheduleId: 's1', createdBy: 'owner' } }, { id: `bot-${botId}--s1` })
    },
    threadMode: (id) => options.modes?.[id ?? ''] ?? options.mode ?? 'accept_edits',
    jobRefusal: (mode, job) => jobRefusal(mode, job, (id) => options.modes?.[id ?? ''] ?? options.mode ?? 'accept_edits', threads.get(job.threadId ?? '')),
    reuseThread: (job) => { reused.push(job.id); return { id: `thread-for-${job.id}` } }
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
    const saved = drafts.save(PR_CHECK, { managerThreadId: 'manager' })
    // No project yet: Turn on stays off, and the manager knows what to ask.
    expect(saved.problems).toEqual(['Which project should it run in?'])
    const stored = service.getJob(saved.draftId)!
    expect(stored).toMatchObject({ enabled: false, nextRunAt: null, draft: { draft: true, draftId: saved.draftId, managerThreadId: 'manager' } })
    // In the mode of the chat it is from, even before Turn on.
    expect(stored.permissionMode).toBe('accept_edits')
    expect(() => drafts.turnOn(saved.draftId, 'local')).toThrow('Which project should it run in?')

    expect(drafts.ask({ draftId: saved.draftId, question: 'How often?' }, { managerThreadId: 'manager' })).toEqual({ draftId: saved.draftId })
    // The card shows one question, so the asker is told which open one this took the place of.
    expect(drafts.ask({ draftId: saved.draftId, question: 'Which project?', options: ['mousse', 'other', '', 'x', 'y'] }, { managerThreadId: 'manager' })).toEqual({ draftId: saved.draftId, replaced: 'How often?' })
    expect(service.getJob(saved.draftId)!.draft!.ask).toMatchObject({ question: 'Which project?', options: ['mousse', 'other', 'x', 'y'] })
    drafts.answered(saved.draftId)
    expect(service.getJob(saved.draftId)!.draft!.ask).toBeUndefined()

    expect(drafts.save({ draftId: saved.draftId, project: 'Mousse' }, { managerThreadId: 'manager' }).problems).toEqual([])
    const on = drafts.turnOn(saved.draftId, 'local')
    expect(on).toMatchObject({ enabled: true, state: 'scheduled', projectId: 'p1', createThread: true, tellMe: 'look', permissionMode: 'accept_edits' })
    expect(on.draft).toBeUndefined()
    // A person's creation: no agent label, no end.
    expect(on.createdBy).toBeUndefined()
    expect(on.expiresAt).toBeUndefined()
    expect(Date.parse(on.nextRunAt!)).toBeGreaterThan(Date.now())
    // It stays on through a reload, with no draft left on it.
    const reloaded = new ScheduledJobStore(MousseConfigStore.loadProfile(home)).getJob(on.id)!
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
    expect(() => service.triggerJob(draftId, 'local')).toThrow(/draft/)
    expect(() => service.resumeJob(draftId, 'local')).toThrow(/draft/)
    expect(() => service.updateJob(draftId, { enabled: true })).toThrow(/draft/)
    expect(service.getJob(draftId)!.enabled).toBe(false)
    // Discard deletes it.
    drafts.discard(draftId)
    expect(service.getJob(draftId)).toBeUndefined()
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
    const on = drafts.turnOn(pip.draftId, 'local')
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

  it('updates the clock of a live automation under its existing grant', () => {
    const { drafts, service } = setup()
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1' }, {})
    const before = drafts.turnOn(draftId, 'local')
    const editor = { threadId: 'manager' }
    const trigger = { kind: 'time', schedule: { kind: 'interval', minutes: 1 } }
    expect(drafts.update({ id: draftId, trigger }, editor)).toMatchObject({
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
    drafts.turnOn(draftId, 'local')
    expect(store.queueThreadEvent(draftId, ['review'])).toBe('started')
    expect(drafts.update({ id: draftId, trigger: { kind: 'cli' } }, { threadId: 'manager' })).toMatchObject({ enabled: true, paused: false })
    expect(store.claimDueJobs()).toEqual([])
    expect(service.getJob(draftId)?.pendingEvent).toBeUndefined()
  })

  it('lets an assigned bot edit, pause and resume its schedule, within its grant', () => {
    const { drafts, service } = setup()
    drafts.nextWho({}, { kind: 'bot', botId: 'bot_1' })
    const { draftId } = drafts.save(PR_CHECK, {})
    const job = drafts.turnOn(draftId, 'local')
    const editor = { botId: 'bot_1', ownerBegan: true }
    const other = { botId: 'bot_2', ownerBegan: true }
    const id = job.id
    expect(drafts.list(editor.botId)).toContainEqual(expect.objectContaining({ id }))
    expect(() => drafts.update({ id, prompt: 'Other work' }, other)).toThrow(/own/)
    expect(() => drafts.update({ id, project: 'p1' }, editor)).toThrow(/grant/)
    expect(() => drafts.pause({ id }, other)).toThrow(/own/)
    expect(drafts.update({ id, prompt: 'Review draft PRs.' }, editor)).toMatchObject({ prompt: 'Review draft PRs.', enabled: true, paused: false })
    expect(drafts.pause({ id, until: new Date(Date.now() + 60_000).toISOString() }, editor)).toMatchObject({ paused: true, resumeAt: expect.any(String) })
    expect(() => drafts.update({ id, enabled: true }, other)).toThrow(/own/)
    expect(drafts.update({ id, enabled: true }, editor)).toMatchObject({ enabled: true, paused: false })
    expect(service.getJob(id)).toMatchObject({ resumeAt: undefined })
  })

  it('a bot\'s schedule keeps whether the owner is behind who turned it on and who last worded it', () => {
    const { drafts, service, botSchedules } = setup()
    for (const ownerBegan of [true, false]) {
      drafts.nextWho({}, { kind: 'bot', botId: 'bot_1' })
      const { draftId } = drafts.save(PR_CHECK, {})
      const { id } = drafts.turnOn(draftId, 'local', undefined, ownerBegan)
      expect(botSchedules.at(-1)).toMatchObject({ ownerBegan })
      drafts.update({ id, prompt: `Review draft PRs (${ownerBegan}).` }, { botId: 'bot_1', ownerBegan })
      expect(service.getJob(id)!.bot!.ownerBegan === true).toBe(ownerBegan)
      service.deleteJob(id)
    }
  })

  it('never leaves both the draft and the bot\'s schedule when Turn on cannot remove the draft', () => {
    const { drafts, service } = setup()
    drafts.nextWho({}, { kind: 'bot', botId: 'bot_1' })
    const { draftId } = drafts.save(PR_CHECK, { managerThreadId: 'manager' })
    const remove = (drafts as unknown as { deps: { remove: (id: string) => boolean } }).deps
    const real = remove.remove
    remove.remove = (id) => { if (id === draftId) throw new Error('disk full'); return real(id) }
    expect(() => drafts.turnOn(draftId, 'local')).toThrow(/disk full/)
    expect(service.getJob(draftId)?.draft).toBeDefined()
    expect(service.listJobs().filter((job) => job.bot)).toEqual([])
  })

  it('lets any agent\'s thread change any draft or automation, whoever started its turn; a bot only its own drafts', () => {
    const { drafts, service } = setup()
    const mine = drafts.save({ ...PR_CHECK, project: 'p1' }, { managerThreadId: 'manager' }).draftId
    const persons = drafts.save({ ...PR_CHECK, name: 'Nightly build', project: 'p1' }, {}).draftId
    drafts.turnOn(persons, 'local')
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

  it('starts a draft in the mode of the thread it was written in, and an agent never names another', () => {
    const { drafts, service } = setup({ mode: 'full', modes: { 'chat-1': 'ask' } })
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'p1' }, { originThreadId: 'chat-1' })
    expect(service.getJob(draftId)!.permissionMode).toBe('ask')
    expect(() => drafts.save({ ...PR_CHECK, project: 'p1', permissionMode: 'full' }, { originThreadId: 'chat-1' })).toThrow(/picked by the person/)
    // The person picks another before they turn it on.
    service.updateJob(draftId, { permissionMode: 'full' })
    expect(drafts.turnOn(draftId, 'local')).toMatchObject({ enabled: true, permissionMode: 'full' })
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

  it('let an ordinary chat\'s agent change, pause and turn on automations that may do no more than its own thread', async () => {
    const { drafts, service, reused } = setup({ modes: { 'chat-1': 'accept_edits', 't-pr': 'full' } })
    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: () => undefined, ordinaryThread: (id) => id === 'chat-1' }
    const named = (name: string) => automationTools({ automations: () => tools } as unknown as AppToolHost).find((tool) => tool.name === name)!
    const update = (args: Record<string, unknown>) => named('automation_update').handler(args, ctx('chat-1'))
    const persons = drafts.save({ ...PR_CHECK, name: 'Nightly build', project: 'p1' }, {}).draftId
    drafts.turnOn(persons, 'local')
    expect((await update({ id: persons, prompt: 'Run the full suite.' })).isError).toBeFalsy()
    expect((await named('automation_pause').handler({ id: persons }, ctx('chat-1'))).isError).toBeFalsy()
    expect((await update({ id: persons, enabled: true })).isError).toBeFalsy()
    expect(service.getJob(persons)).toMatchObject({ prompt: 'Run the full suite.', enabled: true, permissionMode: 'accept_edits' })
    const managers = drafts.save({ ...PR_CHECK, name: 'Manager', project: 'p1' }, { managerThreadId: 'manager' }).draftId
    expect((await named('automation_enable').handler({ draftId: managers }, ctx('chat-1'))).isError).toBeFalsy()

    // The person lets its runs do more than the chat may: its agent changes and resumes nothing, and makes no thread for it.
    const looser = { isError: true, text: expect.stringContaining('That thread may do more than this one.') }
    service.updateJob(persons, { permissionMode: 'full' })
    expect(await update({ id: persons, prompt: 'Delete everything.' })).toMatchObject(looser)
    expect(await update({ id: persons, result: { thread: 'reuse' } })).toMatchObject(looser)
    expect(reused).toEqual([])
    expect(service.getJob(persons)).toMatchObject({ prompt: 'Run the full suite.', permissionMode: 'full' })
    expect((await update({ id: persons, name: 'Nightly' })).isError).toBeFalsy()
    expect((await named('automation_pause').handler({ id: persons }, ctx('chat-1'))).isError).toBeFalsy()
    expect(await update({ id: persons, enabled: true })).toMatchObject(looser)
    expect(service.getJob(persons)).toMatchObject({ name: 'Nightly', enabled: false })
    // Nor does it turn on a draft that may.
    const draft = drafts.save({ ...PR_CHECK, name: 'Draft', project: 'p1' }, { managerThreadId: 'manager' }).draftId
    service.updateJob(draft, { permissionMode: 'full' })
    expect(await named('automation_enable').handler({ draftId: draft }, ctx('chat-1'))).toMatchObject(looser)
    expect(service.getJob(draft)).toMatchObject({ enabled: false })
  })

  it('let an agent time the pause of a looser automation only while it is on: a time on a paused one would make it run again', async () => {
    const { drafts, service } = setup({ mode: 'accept_edits' })
    const tools: AutomationToolHost = { drafts, isManagerThread: () => false, botOf: () => undefined, ordinaryThread: () => true }
    const pause = async (args: Record<string, unknown>) => automationTools({ automations: () => tools } as unknown as AppToolHost).find((tool) => tool.name === 'automation_pause')!.handler(args, ctx('chat-1'))
    const job = (permissionMode: PermissionMode) => service.createJob({ name: 'Nightly', prompt: 'Run it.', schedule: { kind: 'interval', minutes: 60 }, projectId: 'p1', permissionMode }).id
    const until = new Date(Date.now() + 60_000).toISOString()
    const looser = job('full')
    // On, it only stops for a while.
    expect((await pause({ id: looser, until })).isError).toBeFalsy()
    expect((await pause({ id: looser })).isError).toBeFalsy()
    expect(service.getJob(looser)).toMatchObject({ enabled: false, state: 'paused' })
    expect(service.getJob(looser)!.resumeAt).toBeUndefined()
    expect(await pause({ id: looser, until })).toMatchObject({ isError: true, text: expect.stringContaining('That thread may do more than this one.') })
    expect(service.getJob(looser)!.resumeAt).toBeUndefined()
    // One that may do no more than the agent takes the time, as it takes a resume.
    const same = job('accept_edits')
    await pause({ id: same })
    expect((await pause({ id: same, until })).isError).toBeFalsy()
    expect(service.getJob(same)!.resumeAt).toBe(until)
  })

  it('let an agent move an automation into no looser thread, and into none whose mode a person can still choose', async () => {
    const wakesOn = (threadId: string) => ({ trigger: { kind: 'thread_event', threadId, events: ['review'] } })
    const world = (modes?: Record<string, PermissionMode>) => {
      const { drafts, service } = setup({ mode: 'accept_edits', ...(modes ? { modes } : {}) })
      const id = service.createJob({ name: 'Nightly', prompt: 'Run it.', schedule: { kind: 'interval', minutes: 60 }, projectId: 'p1', permissionMode: 'accept_edits' }).id
      const move = (threadId: string, permissionMode: PermissionMode) => drafts.update({ id, ...wakesOn(threadId) }, { starter: 'local', threadId: 'chat-1', permissionMode })
      return { service, id, move }
    }
    const looser = world({ 't-pr': 'full' })
    expect(() => looser.move('t-pr', 'accept_edits')).toThrow('That thread may do more than this one.')
    const w = world()
    expect(() => w.move('t-new', 'accept_edits')).toThrow('is chosen with its first message')
    expect(w.service.getJob(w.id)!.threadId).toBeUndefined()
    // Nothing is looser than Full access.
    w.move('t-new', 'full')
    expect(w.service.getJob(w.id)).toMatchObject({ threadId: 't-new' })
    const fixed = world()
    fixed.move('t-pr', 'accept_edits')
    expect(fixed.service.getJob(fixed.id)).toMatchObject({ threadId: 't-pr' })
  })

  it('let a bot turn on own drafts and schedules, or write one and turn it on at once, and keep a draft with problems a draft', async () => {
    const { drafts, service } = setup()
    const tools: AutomationToolHost = { drafts, isManagerThread: (id) => id === 'manager', botOf: (id) => (id === 'bot-thread' ? 'bot_1' : id === 'bot2-thread' ? 'bot_2' : undefined) }
    const enable = automationTools({ automations: () => tools } as unknown as AppToolHost).find((tool) => tool.name === 'automation_enable')!
    expect(enable.available!({ threadId: 'bot-thread' } as never)).toBe(true)
    // A draft the bot wrote, turned on by id: the person's own automation, as their Turn on makes it.
    const { draftId } = drafts.save({ ...PR_CHECK, project: 'mousse' }, { botId: 'bot_1' })
    // Another bot can't turn it on, nor can it turn on the manager's.
    expect(await enable.handler({ draftId }, ctx('bot2-thread'))).toMatchObject({ isError: true, text: `No draft ${draftId}.` })
    const managers = drafts.save({ ...PR_CHECK, project: 'mousse' }, { managerThreadId: 'manager' }).draftId
    expect(await enable.handler({ draftId: managers }, ctx('bot-thread'))).toMatchObject({ isError: true, text: `No draft ${managers}.` })
    expect(service.getJob(managers)).toMatchObject({ enabled: false, draft: { draft: true } })
    const on = JSON.parse((await enable.handler({ draftId }, ctx('bot-thread'))).text) as { id: string; enabled: boolean; problems: string[]; automation: { draft: boolean } }
    expect(on).toMatchObject({ id: draftId, enabled: true, problems: [], automation: { draft: false, enabled: true } })
    const job = service.getJob(draftId)!
    expect(job.draft).toBeUndefined()
    expect(job).toMatchObject({ enabled: true, permissionMode: 'accept_edits' })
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
