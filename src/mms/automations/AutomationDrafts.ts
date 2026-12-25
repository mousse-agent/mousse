import type { Starter } from '../../shared/accessByPerson'
import { narrowPermissionMode, isPermissionMode, type PermissionMode } from '../../shared/permissionMode'
import { DEFAULT_TELL_ME, parseTellMe, tellMeOf, type CreateScheduledJobInput, type JobSchedule, type ScheduledJob, type ScheduledJobPatch, type TellMe, type Thread, type ThreadEventKind } from '../../shared/types'
import { asCreateScheduledJobInput } from '../protocol/validators'
import { computeNextRun, cronProblem } from '../scheduled/computeNextRun'
import { botScheduleProblem, botWhenOf } from '../scheduled/botJobs'
import { isExpired } from '../scheduled/agentJobLimits'
import type { SavedDevice } from '../../shared/bots/personal/definition'

/**
 * Automation drafts: what the Automation manager (or a bot) builds from a person's words, in the contract of the v4
 * page (Trigger → Agent → Result). A draft is a stored job that is never enabled and never runs. Turn on makes it an
 * ordinary automation the person created (their permission ceiling, no agent limits, no end); Discard deletes it.
 * The app tools (`automation_*`) and the page's methods (`automations.drafts.*`) both act through this one service.
 */

export type DraftTrigger =
  | { kind: 'time'; schedule: JobSchedule }
  | { kind: 'cli'; name?: string }
  | { kind: 'http' }
  | { kind: 'thread_event'; threadId: string; events: ThreadEventKind[] }

/**
 * Who does the work: the default agent or a bot. The person picks it (the composer's Who, or the draft's card); the
 * manager never does. `saved_agent` is only read back from an automation made before saved agents were removed.
 */
export type DraftWho = { kind: 'default' } | { kind: 'bot'; botId: string }
export type DraftAgent = DraftWho | { kind: 'saved_agent'; id: string }

export interface DraftResult {
  thread: 'new' | 'reuse'
  tellMe: TellMe
  botChat?: string
}

/** One automation in the contract, as `automation_list` returns it. */
export interface AutomationContract {
  id: string
  name: string
  draft: boolean
  enabled: boolean
  paused: boolean
  trigger: DraftTrigger
  agent: DraftAgent
  prompt: string
  project: { id: string; name: string } | null
  result: DraftResult
  permissionMode: PermissionMode | null
  nextRunAt: string | null
  resumeAt?: string
  cliName?: string
  problems?: string[]
  ask?: { question: string; options: string[] }
  /** What "this" meant in the chat it was made from. */
  context?: string
  /** The ordinary chat it was made from. */
  createdFrom?: { threadId: string }
}

/** Who wrote a draft: the manager's hidden thread, a bot, or an agent in an ordinary chat (`originThreadId`). */
export interface DraftWriter {
  managerThreadId?: string
  botId?: string
  originThreadId?: string
}
export interface DraftAuthor extends DraftWriter {
  /** Who the author's work is from. */
  starter: Starter
}

/** Who calls `automation_update` or `automation_pause`: a bot, or any other agent's thread (the manager's included). */
export type AutomationEditor = { starter: Starter } & ({ botId: string; device?: SavedDevice; ownerBegan: boolean } | { threadId: string; permissionMode?: PermissionMode })

/** What the drafts keep beside a job: the chat it was made from and what "this" meant there (`AutomationRuns`). */
export interface DraftMetaPort {
  get(jobId: string): { originThreadId?: string; context?: string } | undefined
  set(jobId: string, meta: { originThreadId?: string; context?: string }): void
  /** A draft turned on as a bot's schedule is a new job: its meta moves with it. */
  move(fromJobId: string, toJobId: string): void
}

export interface AutomationDraftsDeps {
  get(id: string): ScheduledJob | undefined
  list(): ScheduledJob[]
  create(input: CreateScheduledJobInput & { starter: Starter }): ScheduledJob
  update(id: string, patch: Partial<ScheduledJob>): ScheduledJob | null
  remove(id: string): boolean
  pause(id: string, reason?: string, until?: string): ScheduledJob | null
  resume(id: string, starter: Starter): ScheduledJob | null
  updateBotSchedule?(job: ScheduledJob, patch: ScheduledJobPatch, starter: Starter, editor: { device?: SavedDevice; ownerBegan: boolean }): ScheduledJob | null
  projects(): Array<{ id: string; name: string }>
  thread(id: string): Pick<Thread, 'id' | 'projectId' | 'pullRequest' | 'archivedAt' | 'botOwned'> | undefined
  /** Whether the bot exists (and is not deleted). */
  botExists?(botId: string): boolean
  /** Turn on with a bot as Who: the bot's schedule, made the way its own schedules are (`BotScheduleBook.add`). */
  addBotSchedule?(botId: string, input: { schedule: JobSchedule; prompt: string; name: string; tellMe: TellMe; cliName?: string; ownerBegan: boolean; starter: Starter }): ScheduledJob
  /** The mode the person holds for a run on this thread (or the profile's): Turn on holds the draft to it. */
  personCeiling(threadId?: string): PermissionMode
  /** One reusable thread for every run of an automation (Result: reuse). */
  reuseThread(jobId: string, name: string, projectId?: string): { id: string }
  /** The scheduler and the page hear of a change. */
  changed?(): void
  /** A thread's pull request is read while an automation (not a draft) wakes on it: starts or ends its watch. */
  watch?(threadId: string): void
  now?(): Date
  /** Where the context and the chat a draft came from are kept; without it they are not kept. */
  meta?: DraftMetaPort
}

const MAX_NAME = 120
const MAX_QUESTION = 300
const MAX_OPTIONS = 4
const MAX_OPTION = 60
const EVENT_KINDS: readonly ThreadEventKind[] = ['checks_failed', 'checks_passed', 'review', 'comment']

/** What keeps a draft that takes requests off until the person sets up its URL: its secret is shown only to them. */
export const REQUEST_URL_PROBLEM = 'Set up its request URL in Edit details › Request URL.'

export class AutomationDraftError extends Error {}

function fail(message: string): never {
  throw new AutomationDraftError(message)
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} must be an object`)
  return value as Record<string, unknown>
}

function text(value: unknown, name: string, max = 20_000): string {
  if (typeof value !== 'string') fail(`${name} must be a string`)
  return value.trim().slice(0, max)
}

/** A stable CLI name from a name: lowercase words joined by dashes. */
export function cliNameOf(name: string): string {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'automation'
}

function parseTrigger(value: unknown): DraftTrigger {
  const raw = object(value, 'trigger')
  switch (raw.kind) {
    case 'time': {
      const checked = asCreateScheduledJobInput({ name: 'x', prompt: 'x', schedule: raw.schedule })
      if (checked.schedule.kind === 'manual') fail('A time trigger needs a schedule with a clock; use { kind: "cli" } for one you start by hand.')
      return { kind: 'time', schedule: checked.schedule }
    }
    case 'cli':
      return { kind: 'cli', ...(typeof raw.name === 'string' && raw.name.trim() ? { name: cliNameOf(raw.name) } : {}) }
    // A request URL: `webhook` and `request` are the words people and agents also use for it.
    case 'http':
    case 'webhook':
    case 'request':
      return { kind: 'http' }
    case 'thread_event': {
      const events = Array.isArray(raw.events) ? raw.events.filter((event): event is ThreadEventKind => EVENT_KINDS.includes(event as ThreadEventKind)) : []
      if (!events.length) fail(`trigger.events lists one or more of ${EVENT_KINDS.join(', ')}`)
      return { kind: 'thread_event', threadId: text(raw.threadId, 'trigger.threadId', 256), events: [...new Set(events)] }
    }
    default:
      return fail('trigger.kind is time, cli, http (a webhook) or thread_event')
  }
}

function parseResult(value: unknown): DraftResult {
  if (value === undefined || value === null) return { thread: 'new', tellMe: DEFAULT_TELL_ME }
  const raw = object(value, 'result')
  const thread = raw.thread === undefined ? 'new' : raw.thread
  if (thread !== 'new' && thread !== 'reuse') fail('result.thread is new or reuse')
  const tellMe = raw.tellMe === undefined ? DEFAULT_TELL_ME : parseTellMe(raw.tellMe)
  if (!tellMe) fail('result.tellMe is needs_you, look, fyi or every')
  return { thread, tellMe, ...(typeof raw.botChat === 'string' && raw.botChat ? { botChat: raw.botChat } : {}) }
}

/** The fields of a save or an update, read from a tool's arguments. Only what is given is set. */
interface DraftFields {
  name?: string
  trigger?: DraftTrigger
  prompt?: string
  project?: string | null
  result?: DraftResult
  permissionMode?: PermissionMode
  /** What "this" means in the chat the draft was made from; every run's first message carries it. */
  context?: string
}

/** The longest context a draft keeps. */
const MAX_CONTEXT = 1_000

function parseFields(args: Record<string, unknown>): DraftFields {
  const fields: DraftFields = {}
  if (args.name !== undefined) fields.name = text(args.name, 'name', MAX_NAME)
  if (args.trigger !== undefined) fields.trigger = parseTrigger(args.trigger)
  // Who is the person's pick: the manager never chooses it.
  if (args.agent !== undefined) fail('Who does it is picked by the person, not by you: leave agent out.')
  if (args.prompt !== undefined) fields.prompt = text(args.prompt, 'prompt')
  if (args.project !== undefined) fields.project = args.project === null ? null : text(args.project, 'project', 256)
  if (args.result !== undefined) fields.result = parseResult(args.result)
  if (args.permissionMode !== undefined) {
    if (!isPermissionMode(args.permissionMode)) fail('permissionMode is ask, accept_edits, auto or full')
    fields.permissionMode = args.permissionMode
  }
  if (args.context !== undefined && args.context !== null) fields.context = text(args.context, 'context', MAX_CONTEXT)
  return fields
}

/** The automation's Trigger, Agent and Result read back from its job. */
export function contractOf(job: ScheduledJob, projectName: (id: string) => string | undefined, meta?: { originThreadId?: string; context?: string }): AutomationContract {
  const wakesOn = job.trigger?.threadEvent
  const trigger: DraftTrigger = wakesOn
    ? { kind: 'thread_event', threadId: wakesOn.threadId, events: [...wakesOn.events] }
    // A draft that is to take requests is one before its URL is set up too, until a person gives it a clock.
    : job.trigger?.webhook || (job.draft?.request && job.schedule.kind === 'manual') ? { kind: 'http' }
    : job.schedule.kind === 'manual' ? { kind: 'cli', ...(job.cliName ? { name: job.cliName } : {}) }
    : { kind: 'time', schedule: job.schedule }
  const agent: DraftAgent = job.draft?.who
    ? { ...job.draft.who }
    : job.bot ? { kind: 'bot', botId: job.bot.botId }
    : job.agent ? { kind: 'saved_agent', id: job.agent.definitionId }
    : { kind: 'default' }
  const prompt = job.prompt
  const reuse = Boolean(job.draft?.reuseThread || (job.threadId && !wakesOn))
  return {
    id: job.id,
    name: job.name,
    draft: Boolean(job.draft),
    enabled: job.enabled,
    paused: !job.draft && (job.state === 'paused' || !job.enabled),
    trigger,
    agent,
    prompt,
    project: job.projectId ? { id: job.projectId, name: projectName(job.projectId) ?? 'Removed project' } : null,
    result: { thread: reuse ? 'reuse' : 'new', tellMe: tellMeOf(job) },
    permissionMode: job.permissionMode ?? null,
    nextRunAt: job.nextRunAt,
    ...(job.resumeAt ? { resumeAt: job.resumeAt } : {}),
    ...(job.cliName ? { cliName: job.cliName } : {}),
    ...(job.draft ? { problems: job.draft.problems } : {}),
    ...(job.draft?.ask ? { ask: { question: job.draft.ask.question, options: job.draft.ask.options } } : {}),
    ...(meta?.context ? { context: meta.context } : {}),
    ...(meta?.originThreadId ? { createdFrom: { threadId: meta.originThreadId } } : {})
  }
}

export class AutomationDrafts {
  constructor(private readonly deps: AutomationDraftsDeps) {}

  /** The Who the person picked for the next draft each manager writes (`nextWho`): the manager's, or a bot's. */
  private readonly pendingWho = new Map<string, DraftWho>()
  private authorKey = (author: DraftWriter) => (author.botId ? `bot:${author.botId}` : 'manager')

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private projectName = (id: string): string | undefined => this.deps.projects().find((project) => project.id === id)?.name

  private metaOf(jobId: string): { originThreadId?: string; context?: string } | undefined {
    try {
      return this.deps.meta?.get(jobId)
    } catch {
      return undefined
    }
  }

  /** The automation in the contract, with its context and the chat it came from. */
  contract(job: ScheduledJob): AutomationContract {
    return contractOf(job, this.projectName, this.metaOf(job.id))
  }

  /** Keeps a draft's context, and the chat it was made from, beside its job. */
  private keepMeta(jobId: string, fields: DraftFields, author: DraftWriter): void {
    if (!this.deps.meta || (fields.context === undefined && !author.originThreadId)) return
    const current = this.metaOf(jobId) ?? {}
    const origin = current.originThreadId ?? author.originThreadId
    const context = fields.context !== undefined ? fields.context : current.context
    this.deps.meta.set(jobId, { ...(origin ? { originThreadId: origin } : {}), ...(context ? { context } : {}) })
  }

  private draftJob(draftId: string): ScheduledJob {
    const job = this.deps.get(draftId)
    if (!job?.draft) fail(`No draft ${draftId}.`)
    return job
  }

  /** A project named by id or by name (any case); a problem when it is missing or unknown. */
  private resolveProject(project: string | null | undefined, problems: string[]): string | undefined {
    if (!project) {
      problems.push('Which project should it run in?')
      return undefined
    }
    const projects = this.deps.projects()
    const found = projects.find((entry) => entry.id === project) ?? projects.find((entry) => entry.name.toLowerCase() === project.toLowerCase())
    if (!found) problems.push(`There is no project "${project}". Name one of: ${projects.map((entry) => entry.name).join(', ') || 'none yet'}.`)
    return found?.id
  }

  /** A unique CLI name: the asked one, else one from the name, with a number when another automation has it. */
  private uniqueCliName(base: string, ownId: string | undefined): string {
    const taken = new Set(this.deps.list().filter((job) => job.id !== ownId && job.cliName).map((job) => job.cliName!))
    if (!taken.has(base)) return base
    for (let index = 2; ; index += 1) if (!taken.has(`${base}-${index}`)) return `${base}-${index}`
  }

  /**
   * The job a draft's fields make, with what keeps Turn on off. `current` is the job being changed (a draft, or an
   * automation for `update`); its values fill what the fields leave out.
   */
  private build(fields: DraftFields, current: ScheduledJob | undefined, who: DraftWho | undefined = current?.draft?.who): { job: Partial<ScheduledJob> & { name: string; prompt: string; schedule: JobSchedule }; problems: string[]; reuseThread: boolean; request: boolean } {
    const problems: string[] = []
    const before = current ? contractOf(current, this.projectName) : undefined
    const name = fields.name ?? before?.name ?? ''
    const trigger = fields.trigger ?? before?.trigger ?? { kind: 'cli' }
    const prompt = fields.prompt ?? before?.prompt ?? ''
    const result = fields.result ?? before?.result ?? { thread: 'new', tellMe: DEFAULT_TELL_ME }
    // A bot works where its grant lets it; the default agent needs a project.
    const bot = who?.kind === 'bot' ? who.botId : undefined
    const projectId = fields.project !== undefined ? this.resolveProject(fields.project, bot ? [] : problems) : current?.projectId ?? (bot ? undefined : this.resolveProject(undefined, problems))

    if (!name) problems.push('Give it a name.')
    let schedule: JobSchedule = { kind: 'manual' }
    let threadEvent: ScheduledJob['trigger'] | undefined
    let boundThread: string | undefined
    let cliName: string | undefined
    switch (trigger.kind) {
      case 'time': {
        schedule = trigger.schedule
        if (schedule.kind === 'cron') {
          const problem = cronProblem(schedule.expr ?? '')
          if (problem) problems.push(problem)
        }
        if (schedule.kind === 'once' && (!schedule.runAt || Date.parse(schedule.runAt) <= this.now().getTime())) problems.push('The time to run once is in the past.')
        break
      }
      case 'cli':
        cliName = this.uniqueCliName(trigger.name ?? current?.cliName ?? cliNameOf(name), current?.id)
        break
      case 'http':
        // A request URL and its secret are set up by the person (the secret is shown only to them), in Edit details.
        // A bot's is set up once it is on: Turn on makes the bot's own schedule, a new automation with its own URL.
        if (!current?.trigger?.webhook && !bot) problems.push(REQUEST_URL_PROBLEM)
        break
      case 'thread_event': {
        const thread = this.deps.thread(trigger.threadId)
        // The same threads the protocol takes: a bot's own thread is the bot's, never an automation's.
        if (!thread || thread.archivedAt || thread.botOwned) problems.push(`There is no thread ${trigger.threadId}.`)
        else if (!thread.pullRequest) problems.push('That thread has no pull request to watch.')
        else {
          threadEvent = { threadEvent: { threadId: thread.id, number: thread.pullRequest.number, events: trigger.events } }
          boundThread = thread.id
        }
        break
      }
    }

    // A request URL goes only where its secret is deleted with it: in Edit details, by the person. Refused, not saved.
    if (trigger.kind !== 'http' && current?.trigger?.webhook) fail('It still has a request URL. Turn it off in Edit details › Request URL first, or keep it on request.')
    if (bot) {
      if (this.deps.botExists && !this.deps.botExists(bot)) problems.push('That bot is gone. Pick another Who.')
      // Turn on makes a new automation, the bot's, so a draft's request URL (and its secret) would not go with it.
      if (current?.draft && current.trigger?.webhook) problems.push('Turn off its request URL in Edit details › Request URL first. A bot\'s request URL is set up once it is on.')
      // A bot runs on a repeating time (at most once a minute), once, when it is run (Run now, the CLI) or on a request
      // URL. Its runs are its own, in its lane: it does not wake on another thread's pull request.
      if (trigger.kind === 'thread_event') problems.push('A bot does not wake on a pull request. Pick another When, or ask it in its chat to watch one.')
      const when = trigger.kind === 'time' ? botWhenOf(trigger.schedule) : undefined
      const problem = when ? botScheduleProblem(when, prompt || 'x') : undefined
      if (problem) problems.push(problem)
    }
    if (!prompt.trim()) problems.push('Say what it should do.')
    if (result.botChat) problems.push('Sending the result to a bot\'s chat is not available yet. Use the run\'s thread and Tell me.')
    if (result.thread === 'reuse' && trigger.kind === 'thread_event') problems.push('An automation that wakes on a pull request runs on that pull request\'s thread.')

    // The schedule the job will have is checked by the protocol's own rules.
    try {
      asCreateScheduledJobInput({ name: name || 'x', prompt: prompt || 'x', schedule })
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }

    const job: Partial<ScheduledJob> & { name: string; prompt: string; schedule: JobSchedule } = {
      name: name || 'New automation',
      prompt,
      schedule,
      projectId,
      // An automation keeps who it has (a model or a saved agent made before); a draft's Who is its `who`.
      selection: current?.selection,
      agent: current?.agent,
      tellMe: result.tellMe,
      cliName,
      trigger: threadEvent ?? (current?.trigger?.webhook ? { webhook: current.trigger.webhook } : undefined),
      threadId: boundThread ?? (result.thread === 'reuse' ? current?.threadId : undefined),
      createThread: !boundThread && result.thread === 'new' ? true : undefined,
      ...(fields.permissionMode !== undefined ? { permissionMode: fields.permissionMode } : {})
    }
    return { job, problems, reuseThread: result.thread === 'reuse' && !boundThread, request: trigger.kind === 'http' }
  }

  /** `automation_draft_save`: makes or changes a draft. Never enables it. */
  save(args: Record<string, unknown>, author: DraftAuthor): { draftId: string; problems: string[] } {
    const draftId = args.draftId === undefined ? undefined : text(args.draftId, 'draftId', 256)
    const current = draftId ? this.draftJob(draftId) : undefined
    // A bot changes only its own drafts, an ordinary chat only the ones it wrote, and the manager its own and the person's.
    if (current && current.draft!.botId !== author.botId) fail(`No draft ${draftId}.`)
    if (current && author.originThreadId && current.draft!.originThreadId !== author.originThreadId) fail(`No draft ${draftId}.`)
    const fields = parseFields(args)
    const who = current ? current.draft!.who : this.pendingWho.get(this.authorKey(author))
    const { job, problems, reuseThread, request } = this.build(fields, current, who)
    // Held to what the person holds now, and a draft from an ordinary chat to that chat's mode; Turn on holds it again.
    const ceiling = this.ceilingOf(job.threadId, author.originThreadId ?? current?.draft?.originThreadId)
    const permissionMode = job.permissionMode ? narrowPermissionMode(job.permissionMode, ceiling) : current?.permissionMode
    const draft = {
      draft: true as const,
      draftId: current?.id ?? '',
      ...(author.managerThreadId ?? current?.draft?.managerThreadId ? { managerThreadId: author.managerThreadId ?? current?.draft?.managerThreadId } : {}),
      ...(author.botId ? { botId: author.botId } : {}),
      ...(author.originThreadId ?? current?.draft?.originThreadId ? { originThreadId: author.originThreadId ?? current?.draft?.originThreadId } : {}),
      ...(who?.kind === 'bot' ? { who } : {}),
      problems,
      // A new save answers the open question unless it asks again (`automation_ask`).
      ...(reuseThread ? { reuseThread: true as const } : {}),
      // It takes requests: shown as such, and kept off until the person sets up its URL.
      ...(request ? { request: true as const } : {})
    }
    if (current) {
      const updated = this.deps.update(current.id, { ...job, permissionMode, permissionCeiling: ceiling, starter: author.starter, draft: { ...draft, draftId: current.id } })
      if (!updated) fail(`No draft ${draftId}.`)
      this.keepMeta(current.id, fields, author)
      this.deps.changed?.()
      return { draftId: current.id, problems }
    }
    const created = this.deps.create({
      name: job.name,
      prompt: job.prompt,
      schedule: job.schedule,
      ...(job.projectId ? { projectId: job.projectId } : {}),
      ...(job.threadId ? { threadId: job.threadId } : {}),
      ...(job.createThread ? { createThread: true } : {}),
      ...(job.trigger?.threadEvent ? { threadEvent: job.trigger.threadEvent } : {}),
      ...(job.tellMe ? { tellMe: job.tellMe } : {}),
      ...(job.cliName ? { cliName: job.cliName } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      permissionCeiling: ceiling,
      starter: author.starter,
      draft
    })
    // The draft's id is the job's: it is known once the job is stored.
    this.deps.update(created.id, { draft: { ...draft, draftId: created.id } })
    this.keepMeta(created.id, fields, author)
    this.deps.changed?.()
    return { draftId: created.id, problems }
  }

  /**
   * The most a draft's runs may do: what the person holds for its thread (or the profile's mode), and for a draft an
   * agent wrote in an ordinary chat, never more than that chat's own mode: its agent cannot hand a run more than it had.
   */
  private ceilingOf(threadId: string | undefined, originThreadId: string | undefined): PermissionMode {
    return narrowPermissionMode(this.deps.personCeiling(threadId), originThreadId ? this.deps.personCeiling(originThreadId) : undefined)
  }

  /** Why `editor` may not change or pause `job`, or undefined when it may. */
  private editRefusal(job: ScheduledJob, editor: AutomationEditor): string | undefined {
    if ('botId' in editor) return job.draft?.botId === editor.botId || job.bot?.botId === editor.botId ? undefined : 'A bot changes only its own drafts and schedules.'
    return job.bot ? 'Only the assigned bot or a person changes this automation.' : undefined
  }

  /** The person picked Who in the composer: the next drafts this manager writes take it. */
  nextWho(author: DraftWriter, who: DraftWho): void {
    this.pendingWho.set(this.authorKey(author), who.kind === 'bot' ? { kind: 'bot', botId: who.botId } : { kind: 'default' })
  }

  /** The person changed Who on a draft's card. */
  setWho(draftId: string, who: DraftWho): ScheduledJob {
    const job = this.draftJob(draftId)
    const { who: _who, ...rest } = job.draft!
    const draft = who.kind === 'bot' ? { ...rest, who: { kind: 'bot' as const, botId: who.botId } } : rest
    this.deps.update(job.id, { draft })
    this.recheck(job.id)
    this.deps.changed?.()
    return this.deps.get(job.id)!
  }

  /** "Set up by hand": a blank draft the person fills in with Edit details. */
  blank(projectId: string | undefined, starter: Starter): ScheduledJob {
    const { draftId } = this.save({ name: 'New automation', trigger: { kind: 'cli' }, prompt: '', ...(projectId ? { project: projectId } : {}) }, { starter })
    return this.deps.get(draftId)!
  }

  /** `automation_ask`: one open question under the draft, with quick answers. A new one replaces the last, and `replaced` tells the asker which. */
  ask(args: Record<string, unknown>, author: DraftAuthor): { draftId: string; replaced?: string } {
    const draftId = text(args.draftId, 'draftId', 256)
    const job = this.draftJob(draftId)
    if (job.draft!.botId !== author.botId) fail(`No draft ${draftId}.`)
    const question = text(args.question, 'question', MAX_QUESTION)
    if (!question) fail('question must not be empty')
    const options = args.options === undefined ? [] : Array.isArray(args.options) ? args.options : fail('options must be a list of short answers')
    const answers = options.filter((option): option is string => typeof option === 'string' && option.trim() !== '').map((option) => option.trim().slice(0, MAX_OPTION)).slice(0, MAX_OPTIONS)
    this.deps.update(job.id, { draft: { ...job.draft!, ask: { question, options: answers, at: this.now().toISOString() } } })
    this.deps.changed?.()
    return { draftId: job.id, ...(job.draft!.ask ? { replaced: job.draft!.ask.question } : {}) }
  }

  /** The person answered the open question (the answer goes to the manager as a message). */
  answered(draftId: string): void {
    const job = this.draftJob(draftId)
    if (!job.draft!.ask) return
    const { ask: _ask, ...rest } = job.draft!
    this.deps.update(job.id, { draft: rest })
    this.deps.changed?.()
  }

  /** `automation_list`: the profile's automations and drafts, plus the calling bot's own schedules. */
  list(botId?: string): AutomationContract[] {
    return this.deps.list().filter((job) => !job.bot || job.bot.botId === botId).map((job) => this.contract(job))
  }

  /**
   * `automation_update`: changes an automation or a draft and optionally resumes it. A live automation keeps running
   * on its trigger, under a permission ceiling no wider than before or than the agent that changed it.
   */
  update(args: Record<string, unknown>, editor: AutomationEditor): AutomationContract {
    const id = text(args.id, 'id', 256)
    const job = this.deps.get(id)
    if (!job) fail(`No automation ${id}.`)
    const refusal = this.editRefusal(job, editor)
    if (refusal) fail(refusal)
    const fields = parseFields(args)
    if (args.enabled !== undefined && args.enabled !== true) fail('Use enabled: true to resume, or automation_pause to pause.')
    const resume = args.enabled === true && (!job.enabled || job.state === 'paused')
    const changes = Object.keys(fields)
    if (!changes.length && args.enabled !== true) fail('Pass at least one field to change.')
    if (job.draft) {
      if (args.enabled !== undefined) fail('Use automation_enable to turn on a draft.')
      this.save({ ...args, draftId: id }, { ...(job.draft.managerThreadId ? { managerThreadId: job.draft.managerThreadId } : {}), ...(job.draft.botId ? { botId: job.draft.botId } : {}), ...(job.draft.originThreadId ? { originThreadId: job.draft.originThreadId } : {}), starter: editor.starter })
      return this.contract(this.deps.get(id)!)
    }
    if (resume && isExpired(job, this.now())) fail('This automation has ended.')
    let updated: ScheduledJob | null = job
    if (job.bot && 'botId' in editor && (changes.length || (resume && editor.device))) {
      if (fields.project !== undefined || fields.permissionMode !== undefined || fields.result !== undefined) fail('Where the bot runs and what it may do are set by its grant.')
      if (fields.trigger && fields.trigger.kind !== 'time') fail('Only a time trigger can be changed here for a bot.')
      if (!this.deps.updateBotSchedule) fail('Bot schedules are not available now.')
      updated = this.deps.updateBotSchedule(job, { name: fields.name, prompt: fields.prompt, schedule: fields.trigger?.schedule }, editor.starter, { device: editor.device, ownerBegan: editor.ownerBegan })
    } else if ('threadId' in editor && (changes.length || resume)) {
      const patch: Partial<ScheduledJob> = { starter: editor.starter }
      if (changes.length) {
        const { job: next, problems, reuseThread } = this.build(fields, job)
        if (problems.length) fail(problems.join(' '))
        const threadId = reuseThread ? job.threadId ?? this.deps.reuseThread(job.id, next.name, next.projectId).id : next.threadId
        Object.assign(patch, next, { threadId, ...(reuseThread ? { createThread: undefined } : {}) })
        // A queued PR event only authorizes the binding that received it.
        if (JSON.stringify(next.trigger?.threadEvent) !== JSON.stringify(job.trigger?.threadEvent)) patch.pendingEvent = undefined
        const scheduleChanged = JSON.stringify(next.schedule) !== JSON.stringify(job.schedule)
        if (scheduleChanged && job.enabled && job.state !== 'paused' && job.state !== 'running') {
          patch.nextRunAt = computeNextRun(next.schedule)
          patch.state = patch.nextRunAt || next.schedule.kind === 'manual' ? 'scheduled' : 'completed'
        }
      }
      if (resume || changes.some(key => key !== 'name')) {
        const ceiling = narrowPermissionMode(job.permissionCeiling ?? 'ask', editor.permissionMode ?? this.deps.personCeiling(editor.threadId))
        patch.permissionCeiling = ceiling
        patch.permissionMode = narrowPermissionMode(fields.permissionMode ?? job.permissionMode, job.permissionMode, ceiling)
      } else {
        patch.permissionMode = job.permissionMode
      }
      updated = this.deps.update(job.id, patch)
    }
    if (!updated) fail(`No automation ${id}.`)
    this.keepMeta(job.id, fields, {})
    if (resume) {
      updated = this.deps.resume(job.id, editor.starter)
      if (!updated) fail(`No automation ${id}.`)
    }
    for (const threadId of new Set([job.trigger?.threadEvent?.threadId, updated.trigger?.threadEvent?.threadId])) if (threadId) this.deps.watch?.(threadId)
    this.deps.changed?.()
    return this.contract(updated)
  }

  /**
   * `automation_pause`: pauses an automation, optionally until a given time. A run already in progress can finish.
   */
  pause(args: Record<string, unknown>, editor: AutomationEditor): AutomationContract {
    const id = text(args.id, 'id', 256)
    const job = this.deps.get(id)
    if (!job) fail(`No automation ${id}.`)
    const refusal = this.editRefusal(job, editor)
    if (refusal) fail(refusal)
    if (job.draft) fail('A draft does not run; there is nothing to pause.')
    let until: string | undefined
    if (args.until !== undefined) {
      const at = Date.parse(text(args.until, 'until', 64))
      if (!Number.isFinite(at) || at <= this.now().getTime()) fail('until must be a future ISO date and time.')
      until = new Date(at).toISOString()
    }
    if ((!job.enabled || job.state === 'paused') && job.resumeAt === until) return this.contract(job)
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 200) : job.pausedReason
    const paused = this.deps.pause(job.id, reason, until)
    if (!paused) fail(`No automation ${id}.`)
    this.deps.changed?.()
    return this.contract(paused)
  }

  /**
   * Turn on: the person makes the draft an automation of their own, or an agent does (`by`: its thread, whose mode its
   * May is held to as well). Its problems are worked out again first; its May is held to the mode the person holds now;
   * a reused thread is made now. `starter`: whoever turns it on, whose automation it is. `ownerBegan`: the person, or a turn nothing from outside had reached, turns it on.
   */
  turnOn(draftId: string, starter: Starter, by?: { threadId: string }, ownerBegan = true): ScheduledJob {
    const job = this.draftJob(draftId)
    const { problems, reuseThread } = this.build({}, job)
    if (problems.length) {
      this.deps.update(job.id, { draft: { ...job.draft!, problems } })
      this.deps.changed?.()
      fail(problems[0]!)
    }
    // A bot does it: the automation is one of the bot's schedules, run in its lane under its grant (its May).
    const who = job.draft!.who
    if (who?.kind === 'bot') {
      if (!this.deps.addBotSchedule) fail('Bots are not available now.')
      const made = this.deps.addBotSchedule(who.botId, { schedule: job.schedule, prompt: job.prompt, name: job.name, tellMe: tellMeOf(job), ownerBegan, starter, ...(job.cliName ? { cliName: job.cliName } : {}) })
      try {
        this.deps.meta?.move(job.id, made.id)
      } catch {
        // Its context stays behind; the runs still start.
      }
      // The draft goes once the schedule is made; if it cannot, the schedule goes too, so there are never both.
      try {
        this.deps.remove(job.id)
      } catch (error) {
        try {
          this.deps.meta?.move(made.id, job.id)
        } catch {
          // The draft keeps its fields; only its context is lost.
        }
        this.deps.remove(made.id)
        throw error
      }
      this.deps.changed?.()
      return made
    }
    const threadId = reuseThread ? this.deps.reuseThread(job.id, job.name, job.projectId).id : job.threadId
    const ceiling = narrowPermissionMode(this.ceilingOf(threadId, job.draft!.originThreadId), by ? this.deps.personCeiling(by.threadId) : undefined)
    const updated = this.deps.update(job.id, {
      draft: undefined,
      enabled: true,
      starter,
      permissionCeiling: ceiling,
      ...(job.permissionMode ? { permissionMode: narrowPermissionMode(job.permissionMode, ceiling) } : {}),
      ...(reuseThread ? { threadId, createThread: undefined } : {})
    })
    if (!updated) fail(`No draft ${draftId}.`)
    // On now: its pull request is read from now on.
    if (updated.trigger?.threadEvent) this.deps.watch?.(updated.trigger.threadEvent.threadId)
    this.deps.changed?.()
    return updated
  }

  /**
   * `automation_enable`: an agent turns an automation on itself, as if the person pressed Turn on. With only `draftId`,
   * the draft is turned on; with fields (and `draftId` to change one it wrote), the draft is saved first, then turned
   * on. A draft with problems stays a draft and is returned with them, for the agent to fix or ask about. A bot turns on
   * only the drafts it wrote, and whether it holds the permission is its grant's to say, before this is called; any
   * other agent turns on any draft that is not a bot's, held to its own thread's mode (`turnOn`'s `by`).
   */
  enable(args: Record<string, unknown>, author: DraftAuthor, ownerBegan = true): { id: string; enabled: boolean; problems: string[]; automation: AutomationContract } {
    const { draftId: _draftId, ...fields } = args
    let draftId: string
    if (Object.keys(fields).length) {
      draftId = this.save(args, author).draftId
    } else {
      if (args.draftId === undefined) fail('Pass draftId to turn on a draft, or name, trigger and prompt to write one and turn it on.')
      draftId = text(args.draftId, 'draftId', 256)
      // A bot turns on only the drafts it wrote, as it changes only those; a bot's draft is its own.
      if (this.draftJob(draftId).draft!.botId !== author.botId) fail(`No draft ${draftId}.`)
    }
    const draft = this.draftJob(draftId)
    const { problems } = this.build({}, draft)
    if (problems.length) {
      if (JSON.stringify(problems) !== JSON.stringify(draft.draft!.problems)) {
        this.deps.update(draft.id, { draft: { ...draft.draft!, problems } })
        this.deps.changed?.()
      }
      return { id: draft.id, enabled: false, problems, automation: this.contract(this.deps.get(draft.id) ?? draft) }
    }
    const by = author.managerThreadId ?? author.originThreadId
    const on = this.turnOn(draftId, author.starter, by ? { threadId: by } : undefined, ownerBegan)
    return { id: on.id, enabled: true, problems: [], automation: this.contract(on) }
  }

  /** A draft changed by hand (Edit details): what keeps Turn on off is worked out again. */
  recheck(draftId: string): void {
    const job = this.deps.get(draftId)
    if (!job?.draft) return
    // A clock the person gave a request draft replaces its request: On demand afterwards is the CLI, not a request again.
    const { problems, request } = this.build({}, job)
    if (JSON.stringify(problems) === JSON.stringify(job.draft.problems) && request === Boolean(job.draft.request)) return
    const { request: _request, ...rest } = job.draft
    this.deps.update(job.id, { draft: { ...rest, problems, ...(request ? { request: true as const } : {}) } })
  }

  /** Discard: the draft is deleted. */
  discard(draftId: string): void {
    const job = this.draftJob(draftId)
    this.deps.remove(job.id)
    this.deps.changed?.()
  }
}
