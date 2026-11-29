import type { PermissionMode } from '../../../../shared/permissionMode'
import { permissionAboveCeiling, permissionsAfterEdit } from '../../../scheduled/jobPermission'
import type { JobSchedule, ScheduledJob } from '../../../../shared/types'
import { AGENT_JOB_LIMIT_DEFAULTS, type AgentJobLimits } from '../../../../shared/agentJobLimits'
import { isLocalOnlyThread } from '../../../../shared/threadLineage'
import { agentJobExpiry, isActiveAgentJob, isExpired } from '../../../scheduled/agentJobLimits'
import { runNowRefusal } from '../../../scheduled/runNowRefusal'
import { cronProblem, minCronGapMinutes } from '../../../scheduled/computeNextRun'
import { asCreateScheduledJobInput, asScheduledJobPatch } from '../../../protocol/validators'
import type { RunEngine } from '../../RunEngine'
import type { AgentScheduleHost, AppToolHost } from './host'
import { botThreadReach } from './thread'
import { checkedInHandler, CLIENT_REQUEST_ID_SCHEMA, json, McpToolError, type MousseTool, type ToolCallContext } from './types'

/** The prompt `schedule_list` returns is cut to this many characters. */
const PROMPT_LIST_CHARS = 2000
/** Run records `schedule_list` returns per job. */
const RECENT_RUNS = 3
/**
 * The run-store receipt kind that keeps what `schedule_delete` removed (docs/plans/tool-api.md §1.2 "Retry"), under three
 * keys: the delete's own request key, the job (`job:<id>`), and the request key that created it (`created:<key>`). A retry
 * after a restart replays, and a stale retry of the create that made a job removed since does not make it again.
 */
export const SCHEDULE_DELETE_RECEIPT = 'schedule_delete'

/** The schedule's schema with the profile's shortest interval as it is now. */
function scheduleSchema(minMinutes: number) {
  return {
    type: 'object',
    description: `When the job runs. kind "interval": minutes (at least ${minMinutes}). kind "cron": expr with exactly five fields whose minute field is a fixed list such as "0" or "15,45", with runs at least ${minMinutes} minutes apart. kind "once": runAt, an ISO date. kind "manual": no clock; schedule_run starts it.`,
    properties: {
      kind: { type: 'string', enum: ['once', 'interval', 'cron', 'manual'] },
      minutes: { type: 'integer', minimum: minMinutes },
      expr: { type: 'string' },
      runAt: { type: 'string' }
    },
    required: ['kind']
  }
}

const SELECTION_SCHEMA = {
  type: 'object',
  description: 'The provider instance and model every run uses; leave it out for the thread\'s own model (a bound job) or the profile default.',
  properties: { instanceId: { type: 'string' }, model: { type: 'string' } },
  required: ['instanceId', 'model']
}

const WORKSPACE_SCHEMA = {
  type: 'object',
  description: 'Where a per-run thread works: "project" (the project checkout, the default), "newWorktree" (a fresh Git worktree per run, agent mode only) or "worktree" with path (an existing worktree; the job then runs in the thread that owns it). A job bound to a thread runs in that thread\'s own workspace.',
  properties: { kind: { type: 'string', enum: ['project', 'newWorktree', 'worktree'] }, path: { type: 'string' } },
  required: ['kind']
}

const PERMISSION_MODE_SCHEMA = { type: 'string', enum: ['ask', 'edit', 'full'], description: 'The permission mode its runs work in; at most your own. Leave it out for the thread\'s mode.' }
const AGENT_SCHEMA = { type: 'object', description: 'A saved agent does the work instead of a model: { definitionId }.', properties: { definitionId: { type: 'string' } }, required: ['definitionId'] }

/** `args` without the named keys. */
function without(args: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => !keys.includes(key)))
}

function toolRequestId(args: Record<string, unknown>, ctx: ToolCallContext): string {
  if (args.clientRequestId === undefined) return ctx.toolCallId
  if (typeof args.clientRequestId !== 'string' || !args.clientRequestId) throw new Error('clientRequestId must be a non-empty string')
  return args.clientRequestId
}

function requiredId(args: Record<string, unknown>, name: string): string {
  const value = args[name]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string`)
  return value
}

/**
 * Inputs an agent never sets, with the reason it is told: a trigger from outside (a webhook, a pull request's events)
 * would let input nobody checked start the agent's work, the saved keys its runs read are the person's secrets, and the
 * fields that hold a job to its maker are Mousse's.
 */
const FORBIDDEN_INPUTS: Readonly<Record<string, string>> = {
  trigger: 'Agent-created jobs cannot have a webhook trigger.',
  webhook: 'Agent-created jobs cannot have a webhook trigger.',
  threadEvent: 'Agent-created jobs cannot wake on a pull request\'s events: use wake with pr instead.',
  keys: 'The saved keys a job\'s runs read are chosen by a person.',
  accessCap: 'The access a job may be granted is set by Mousse from your own; you cannot choose it.',
  permissionCeiling: 'The widest mode a job may run in is set by Mousse from your own; choose permissionMode instead.',
  heldTo: 'The widest mode a job may run in is set by Mousse from your own; choose permissionMode instead.',
  createdBy: 'createdBy is set by Mousse.'
}

function refuseForbidden(args: Record<string, unknown>): void {
  for (const [key, reason] of Object.entries(FORBIDDEN_INPUTS)) if (args[key] !== undefined) throw new Error(reason)
}

/**
 * The cadence rules for jobs an agent makes: nothing more often than every `minMinutes` (the profile's
 * `scheduled.agentJobMinIntervalMinutes` as it is now). A cron expression has exactly five fields and a fixed list of
 * minutes that far apart (`*` and steps in the minute field would fire every minute); above an hour, the hours it
 * names must keep its runs that far apart too.
 */
export function scheduleRefusal(schedule: JobSchedule, minMinutes: number): string | undefined {
  if (schedule.kind === 'interval' && (schedule.minutes ?? 0) < minMinutes)
    return `An interval of less than ${minMinutes} minutes is not allowed for an agent's job.`
  if (schedule.kind !== 'cron') return undefined
  const fields = (schedule.expr ?? '').trim().split(/\s+/).filter(Boolean)
  if (fields.length !== 5) return 'A cron expression needs exactly five fields: minute hour day-of-month month day-of-week.'
  if (!/^\d{1,2}(,\d{1,2})*$/.test(fields[0])) return 'The minute field of a cron expression must be a fixed list of minutes such as "0" or "15,45"; "*", ranges and steps are not allowed.'
  const minutes = [...new Set(fields[0].split(',').map(Number))].sort((a, b) => a - b)
  if (minutes.some((minute) => minute > 59)) return 'The minute field of a cron expression must be between 0 and 59.'
  const gaps = minutes.map((minute, index) => (index === 0 ? minutes[0] + 60 - minutes[minutes.length - 1] : minute - minutes[index - 1]))
  if (minutes.length > 1 && Math.min(...gaps) < minMinutes)
    return `The minutes of a cron expression must be at least ${minMinutes} apart.`
  const invalid = cronProblem(schedule.expr ?? '')
  if (invalid) return invalid
  // The minute field alone cannot keep runs an hour or more apart: "0 * * * *" runs every hour.
  if (minMinutes > 60) {
    const gap = minCronGapMinutes(schedule.expr ?? '')
    if (gap !== null && gap < minMinutes) return `A cron expression must not run more often than every ${minMinutes} minutes; this one runs every ${gap}.`
  }
  return undefined
}

/**
 * When an agent's job ends, as the agent asked (`expiresAt`): a time to come, never later than the end it may give. A new
 * job ends at most the profile's lifetime from now; a job that already has an end may be brought forward, never pushed
 * back (only a person extends a job past its lifetime); a job without an end (a person's, or one a person kept) may be
 * given one. Undefined when the call does not name it.
 */
function expiryOf(value: unknown, latest: string | undefined, lifetimeDays: number): string | undefined {
  if (value === undefined) return undefined
  if (value === null) {
    if (latest === undefined) return undefined
    throw new Error('A job\'s end cannot be removed by an agent: only a person keeps a job past its lifetime.')
  }
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(at)) throw new Error('expiresAt must be an ISO date and time.')
  if (at <= Date.now()) throw new Error('expiresAt must be in the future.')
  if (latest !== undefined && at > Date.parse(latest))
    throw new Error(`expiresAt can be at most ${latest}: a job made by an agent lasts ${lifetimeDays} ${lifetimeDays === 1 ? 'day' : 'days'}, and only a person extends it.`)
  return new Date(at).toISOString()
}

/**
 * The job's permission mode and ceiling after an agent changed what it does: the stricter of the stored ceiling and the
 * editor's, with the mode brought down to it, or the mode the agent chose when that is no wider (`permissionsAfterEdit`,
 * an editor that cannot raise a ceiling).
 */
function permissionFieldsAfterAgentEdit(job: ScheduledJob, editor: PermissionMode, patchMode: PermissionMode | null | undefined): Pick<ScheduledJob, 'permissionMode' | 'permissionCeiling'> {
  const edit = permissionsAfterEdit({ stored: job, editor, patchMode, executable: true, canRaise: false })
  if (!edit.ok) throw new Error(edit.error)
  return { permissionMode: edit.permissionMode, permissionCeiling: edit.permissionCeiling }
}

/**
 * `schedule_list`, `schedule_create`, `schedule_update`, `schedule_pause`, `schedule_run` and `schedule_delete`: an
 * agent's hand on the profile's scheduled jobs (docs/run-engine/SPEC.md §15.1). Every agent, a subagent's included, sees
 * and changes every job of the profile, a person's too, across the private line only as every thread tool does; a
 * personal bot sees and changes only the jobs it made ("schedule work in your threads"). A job an agent creates is made
 * at once. It runs no wider than the agent that made or last changed it (its ceiling is that agent's permission mode,
 * recorded on the job, and a change never raises it), cannot be started by input from outside (no webhook or pull
 * request trigger), ends after the profile's lifetime for such jobs unless a person extends it, and counts against a
 * profile-wide cap. The three limits are settings only a person changes (`schedules.jobLimits`, read at every use, so the
 * tool text and checks follow a change at once; no tool writes them). Offered over MCP only, like the other tools that
 * act on the profile.
 */
/** A private thread's job runs only in a private thread, never in new threads that are shared. */
const PRIVATE_JOB_REFUSAL = 'This is a private thread: a job that makes a new thread for each run would share that thread with the user\'s other devices. Give threadId (a private thread) so the job runs there.'

export function scheduleTools(host: AppToolHost, engine: RunEngine): MousseTool[] {
  // The profile hands its scheduled jobs over after the registry is built: every use reads them then.
  const schedules = new Proxy({} as AgentScheduleHost, {
    get: (_target, key) => {
      const current = host.schedules
      if (!current) throw new McpToolError('mousse_scope_denied', 'Scheduled jobs are not available in this profile.')
      const value = (current as unknown as Record<PropertyKey, unknown>)[key]
      return typeof value === 'function' ? value.bind(current) : value
    }
  })
  const limitsNow = (): AgentJobLimits => (host.schedules ? host.schedules.jobLimits() : AGENT_JOB_LIMIT_DEFAULTS)
  const projectOf = (job: Pick<ScheduledJob, 'projectId' | 'threadId'>): string | undefined =>
    job.projectId ?? (job.threadId ? host.threadMeta?.(job.threadId)?.projectId : undefined)
  /**
   * The thread a job is filed under when the caller makes it: its own thread's. A personal bot's are the bot's ("schedule
   * work in your threads"), whichever of its turns made them: they are filed under its chat thread.
   */
  const ownerOf = (ctx: ToolCallContext): string => (ctx.turn.bot ? host.botHomeOf?.(ctx.caller.threadId) ?? ctx.caller.threadId : ctx.caller.threadId)
  /** Whether `threadId` is a private thread, or one below a private thread. */
  const privateThread = (threadId: string | undefined): boolean => {
    if (!threadId) return false
    const thread = host.threadMeta?.(threadId)
    if (!thread) return false
    return isLocalOnlyThread(thread, thread.lineage?.rootThreadId ? host.listThreads?.() ?? [] : undefined)
  }
  /** A job of a private thread: bound to one, or made by one. */
  const privateJob = (job: ScheduledJob): boolean => privateThread(job.threadId) || privateThread(job.createdBy?.threadId)
  /**
   * The jobs an agent sees: every job of the profile (a bot's schedules are never among them), except across the private
   * line: a shared thread's agent never sees a private thread's job. A personal bot sees only the ones it made.
   */
  const visible = (job: ScheduledJob, ctx: ToolCallContext): boolean => {
    if (ctx.turn.bot) return job.createdBy?.threadId === ownerOf(ctx)
    return !privateJob(job) || privateThread(ctx.caller.threadId)
  }
  /** The jobs an agent changes: those it sees, and from a private thread only private threads' jobs. */
  const changeable = (job: ScheduledJob, ctx: ToolCallContext): boolean => {
    if (!visible(job, ctx)) return false
    return ctx.turn.bot !== undefined || !privateThread(ctx.caller.threadId) || privateJob(job)
  }
  /** Jobs this tool set removed, by job id and by request key, so a repeat or a retry is answered rather than refused. */
  type Removal = { removedBy: string; job: { id: string; name: string } }
  const removal = (key: string): Removal | undefined => {
    const receipt = engine.store.getReceipt(`${SCHEDULE_DELETE_RECEIPT}:${key}`)
    return receipt?.commandKind === SCHEDULE_DELETE_RECEIPT ? (receipt.result as Removal) : undefined
  }
  const remember = (key: string, entry: Removal): void => {
    const clientRequestId = `${SCHEDULE_DELETE_RECEIPT}:${key}`
    if (engine.store.getReceipt(clientRequestId)) return
    engine.store.putReceipt({ clientRequestId, threadId: entry.removedBy, commandKind: SCHEDULE_DELETE_RECEIPT, status: 'accepted', result: entry, createdAt: new Date().toISOString() })
  }
  const findChangeable = (id: string, ctx: ToolCallContext): ScheduledJob => {
    const job = schedules.get(id)
    // A job the caller may not see is refused the same way whether it exists or not.
    if (!job || !visible(job, ctx)) throw new McpToolError('mousse_scope_denied', `No scheduled job ${id}. schedule_list shows the jobs you can change.`)
    if (!changeable(job, ctx)) throw new McpToolError('mousse_scope_denied', 'This is a private thread: its agents cannot change a job of a thread that is shared with the user\'s other devices.')
    return job
  }
  /** Every change an agent makes is an `agent.action` event on its own thread, with a row in its transcript. */
  const record = (ctx: ToolCallContext, action: string, job: Pick<ScheduledJob, 'id' | 'name'>, summaryText: string, target: { threadId: string; runId?: string } = { threadId: ctx.caller.threadId, runId: ctx.caller.runId }): void => {
    try {
      host.recordAgentAction?.(
        target,
        { kind: 'agent', threadId: ctx.caller.threadId, runId: ctx.caller.runId, toolCallId: ctx.toolCallId },
        action,
        { jobId: job.id, jobName: job.name.slice(0, 120), summary: summaryText }
      )
    } catch (error) {
      console.warn('a scheduled-job change by an agent could not be recorded', { jobId: job.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  /** A change to a job another agent's thread made shows in that thread too, by whom. */
  const recordForMaker = (ctx: ToolCallContext, action: string, job: ScheduledJob, summaryText: string): void => {
    const maker = job.createdBy?.threadId
    if (maker && maker !== ctx.caller.threadId && maker !== ownerOf(ctx)) record(ctx, action, job, `${summaryText}, which this thread made; by thread ${ctx.caller.threadId}`, { threadId: maker })
  }
  /** A thread a job may be bound to: any thread of the profile the caller may reach; never a bot's, never an archived one. */
  const checkTarget = (threadId: string, ctx: ToolCallContext): void => {
    // A personal bot binds a job to one of its owner's threads it may reach (`botThreadReach`), never its own.
    if (ctx.turn.bot) {
      const reach = botThreadReach(host, engine, ctx.caller.threadId, threadId)
      if ('refused' in reach) throw new McpToolError('mousse_scope_denied', reach.refused)
    }
    const thread = host.threadMeta?.(threadId)
    const callerPrivate = privateThread(ctx.caller.threadId)
    const targetPrivate = privateThread(threadId)
    // A private thread is refused the same way whether it exists or not.
    if (!thread || (targetPrivate && !callerPrivate)) throw new Error(`Thread ${threadId} was not found.`)
    if (callerPrivate && !targetPrivate) throw new McpToolError('mousse_scope_denied', 'This is a private thread: its agents cannot bind a job to a thread that is shared with the user\'s other devices.')
    if (thread.archivedAt) throw new Error(`Thread ${threadId} is archived; a job cannot be bound to it.`)
    let role: string | undefined
    try {
      role = host.botRole?.(threadId)
    } catch {
      role = undefined
    }
    if (role) throw new McpToolError('mousse_scope_denied', `Thread ${threadId} belongs to a bot; a job cannot be bound to it.`)
  }
  /** A project the job may run in: one of the profile's. */
  const checkProject = (projectId: unknown): string => {
    if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('projectId must be one of the profile\'s projects (thread_list).')
    const id = projectId.trim()
    if (!host.listProjects?.().some((project) => project.id === id)) throw new Error(`There is no project ${id}.`)
    return id
  }
  const summary = (job: ScheduledJob, ctx: ToolCallContext) => ({
    id: job.id,
    name: job.name,
    prompt: job.prompt.length > PROMPT_LIST_CHARS ? job.prompt.slice(0, PROMPT_LIST_CHARS) : job.prompt,
    ...(job.prompt.length > PROMPT_LIST_CHARS ? { promptTruncated: true } : {}),
    schedule: job.schedule,
    enabled: job.enabled,
    state: job.state,
    nextRunAt: job.nextRunAt,
    lastRunAt: job.lastRunAt ?? null,
    lastStatus: job.lastStatus ?? null,
    ...(job.lastError ? { lastError: job.lastError } : {}),
    threadId: job.threadId ?? null,
    projectId: job.projectId ?? null,
    selection: job.selection ?? null,
    workspace: job.workspace ?? null,
    ...(job.agent ? { agent: job.agent } : {}),
    ...(job.createThread ? { createThread: true } : {}),
    ...(job.repeat ? { repeat: job.repeat } : {}),
    createdByAgent: Boolean(job.createdBy),
    createdByYou: job.createdBy?.threadId === ownerOf(ctx),
    ...(job.createdBy && job.createdBy.threadId !== ownerOf(ctx) ? { createdByThread: job.createdBy.threadId } : {}),
    ...(job.expiresAt ? { expiresAt: job.expiresAt } : {}),
    ...(job.pausedReason ? { pausedReason: job.pausedReason } : {}),
    ...(job.permissionMode ? { permissionMode: job.permissionMode } : {}),
    ...(job.permissionCeiling ? { permissionCeiling: job.permissionCeiling } : {}),
    ...(job.trigger?.webhook ? { webhook: true } : {}),
    ...(job.pendingOccurrence ? { pendingRun: job.pendingOccurrence.state } : job.state === 'running' ? { pendingRun: 'running' } : {}),
    recentRuns: (job.runHistory ?? []).slice(-RECENT_RUNS).reverse().map((record) => ({
      runAt: record.runAt,
      status: record.status,
      ...(record.error ? { error: record.error } : {})
    }))
  })

  /** The profile-wide cap on active agent-made jobs, counted from the saved jobs so a restart does not reset it. */
  const assertRoomForAnotherJob = (): void => {
    const active = schedules.list().filter(isActiveAgentJob).length
    const { maxActive } = limitsNow()
    if (active >= maxActive)
      throw new Error(`The profile already has ${active} active jobs made by agents (the limit is ${maxActive}). Pause one with schedule_pause, wait for one to end, or ask the user.`)
  }
  /** Resumes a paused job; one an agent made counts against the cap again, so it needs room. */
  const resume = (job: ScheduledJob): ScheduledJob => {
    if (job.createdBy && !isActiveAgentJob(job)) assertRoomForAnotherJob()
    const resumed = schedules.resume(job.id)
    if (!resumed) throw new Error(`Job ${job.id} no longer exists.`)
    return resumed
  }

  const common = {
    access: 'managesOthers' as const,
    // The central check reads this as a listing. Which jobs the caller may touch is the handler's decision (`visible`,
    // `changeable`), and the thread it binds one to is checked there too (`checkTarget`).
    target: () => ({}),
    authorize: checkedInHandler('the handlers check every job and thread they reach (visible, changeable, checkTarget)'),
    offered: () => false,
    listed: () => host.schedules !== undefined,
    available: () => (host.schedules ? true as const : 'Scheduled jobs are not available in this profile.')
  }

  return [
    {
      ...common,
      name: 'schedule_list',
      description:
        'List the profile\'s scheduled jobs: the ones people made, yours, and those other agents made (createdByThread names the thread that made one). Each job shows its cadence, state, when it ends, last runs and the limits its runs have. You may change any of them with the other schedule_* tools.',
      botDescription: 'List the scheduled jobs you made for your owner, with their cadence, state, when each ends, last runs and the limits its runs have.',
      inputSchema: { type: 'object', properties: {} },
      class: 'read',
      handler: (_args, ctx) => {
        const jobs = schedules.list().filter((job) => visible(job, ctx)).map((job) => summary(job, ctx))
        return json({ jobs })
      }
    },
    {
      ...common,
      name: 'schedule_create',
      // Read at every listing: the tool is built once, and a person may change the limits at any time.
      get description() {
        const limits = limitsNow()
        return `Create a scheduled job that runs a prompt later or on a cadence, as a turn in a thread; it is made at once and outlives this run. It runs no wider than you do: permissionMode may be at most your own mode. Leave threadId out for a new thread per run (in projectId, else your thread's project), or bind it to any thread. You may pick a model (selection), a saved agent (agent), a workspace (an existing worktree too), a prompt that starts with "/" (a workflow), a number of runs (repeat) and an earlier end (expiresAt). Not allowed: a webhook or pull request trigger, an interval under ${limits.minIntervalMinutes} minutes. The profile allows ${limits.maxActive} active jobs made by agents in all, and a job ends ${limits.lifetimeDays} days after it is made unless a person extends it. A person sets these limits; you cannot change them. The job is labelled as made by an agent and each change you make is recorded in your thread. Use schedule_run to start it at once.`
      },
      // A personal bot ("schedule work in your threads"): its owner allowed its jobs once, and it names where they run.
      get botDescription() {
        const limits = limitsNow()
        return `Create a scheduled job for your owner that runs a prompt later or on a cadence, as Mousse's Scheduled jobs do: a turn in one of your owner's threads (threadId) or a new thread per run in one of their projects (projectId). Use it when your owner asks for work in their threads on a schedule; for something only you do at a time, use bot_schedule_add. Your owner allowed this, so nothing asks first. Its runs work in Full access (or no wider than the device your owner wrote from). Not allowed: a webhook or pull request trigger, an interval under ${limits.minIntervalMinutes} minutes. The profile allows ${limits.maxActive} active jobs made by agents in all, and a job ends ${limits.lifetimeDays} days after it is made unless your owner extends it. You see and change only the jobs you made. Use schedule_run to start it at once.`
      },
      get botInputSchema() {
        const schema = this.inputSchema as { properties: Record<string, unknown> }
        return {
          ...schema,
          properties: {
            ...schema.properties,
            threadId: { type: 'string', description: 'Run in this thread of your owner\'s (thread_list).' },
            projectId: { type: 'string', description: 'Or a new thread per run in this project of your owner\'s (thread_list\'s projects).' }
          }
        }
      },
      get inputSchema() {
        return {
          type: 'object',
          properties: {
            name: { type: 'string' },
            prompt: { type: 'string', description: 'What the run is asked to do, written for an agent that has none of this conversation. A prompt that starts with "/" runs that workflow.' },
            schedule: scheduleSchema(limitsNow().minIntervalMinutes),
            selection: SELECTION_SCHEMA,
            agent: AGENT_SCHEMA,
            workspace: WORKSPACE_SCHEMA,
            permissionMode: PERMISSION_MODE_SCHEMA,
            threadId: { type: 'string', description: 'Run in this thread (thread_list); a new thread per run when omitted.' },
            projectId: { type: 'string', description: 'For a new thread per run: this project (thread_list\'s projects) instead of your thread\'s.' },
            createThread: { type: 'boolean', description: 'With threadId: true makes a new thread per run in that thread\'s project instead of running in it.' },
            repeat: { type: 'object', properties: { times: { type: 'integer', minimum: 1 } }, description: 'Stop after this many runs.' },
            expiresAt: { type: 'string', description: `When the job ends, an ISO date and time; at most ${limitsNow().lifetimeDays} days from now (the default).` },
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
          },
          required: ['name', 'prompt', 'schedule']
        }
      },
      class: 'mutation',
      handler: (args, ctx) => {
        refuseForbidden(args)
        const bot = Boolean(ctx.turn.bot)
        const owner = ownerOf(ctx)
        const requestKey = `schedule_create:${owner}:${toolRequestId(args, ctx)}`
        // A retry of a call that already made its job returns that job and changes nothing, however many jobs exist.
        const earlier = schedules.list().find((job) => job.createdBy?.requestId === requestKey)
        if (earlier) return json({ job: summary(earlier, ctx), replayed: true })
        // The job this key made was removed since: a stale retry says so and does not make it again.
        const gone = removal(`created:${requestKey}`)
        if (gone) return json({ job: gone.job, replayed: true, removed: true, note: 'This call already made this job, and it was removed since; nothing was made. Use a new clientRequestId to make a new one.' })
        const limits = limitsNow()
        const maxEnd = agentJobExpiry(limits.lifetimeDays)
        const expiresAt = expiryOf(args.expiresAt, maxEnd, limits.lifetimeDays) ?? maxEnd
        const input = asCreateScheduledJobInput(without(args, 'clientRequestId', 'expiresAt'))
        const refusal = scheduleRefusal(input.schedule, limits.minIntervalMinutes)
        if (refusal) throw new Error(refusal)
        const caller = host.threadMeta?.(ctx.caller.threadId)
        if (!caller) throw new Error(`Thread ${ctx.caller.threadId} was not found.`)
        const namedProject = input.projectId !== undefined ? checkProject(input.projectId) : undefined
        if (input.threadId) checkTarget(input.threadId, ctx)
        const perRun = !input.threadId || input.createThread === true
        if (perRun && privateThread(ctx.caller.threadId) && input.workspace?.kind !== 'worktree') throw new Error(PRIVATE_JOB_REFUSAL)
        if (bot && !input.threadId && !namedProject)
          throw new Error('Name where its runs happen: threadId (one of your owner\'s threads) for a turn there, or projectId (one of their projects) for a new thread per run.')
        const projectId = namedProject ?? (input.threadId ? host.threadMeta?.(input.threadId)?.projectId : bot ? undefined : caller.projectId)
        const candidate = { ...(input.threadId ? { threadId: input.threadId } : {}), ...(projectId ? { projectId } : {}), ...(input.selection ? { selection: input.selection } : {}), ...(input.workspace ? { workspace: input.workspace } : {}) }
        const checked = schedules.validate(candidate)
        // A `worktree` workspace names the thread that owns it: the job runs there, and that thread is checked like any.
        if (checked.threadId && checked.threadId !== input.threadId) checkTarget(checked.threadId, ctx)
        const held = schedules.limits(ctx.caller)
        const tooWide = permissionAboveCeiling(input.permissionMode, held.permissionCeiling)
        if (tooWide) throw new Error(tooWide)
        const job = {
          name: input.name,
          prompt: input.prompt,
          schedule: input.schedule,
          ...candidate,
          ...(checked.threadId ? { threadId: checked.threadId } : {}),
          ...(checked.selection ? { selection: checked.selection } : {}),
          ...(input.createThread !== undefined ? { createThread: input.createThread } : {}),
          ...(input.agent ? { agent: input.agent } : {}),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          ...(input.tellMe ? { tellMe: input.tellMe } : {}),
          ...(input.repeat ? { repeat: input.repeat } : {}),
          createdBy: { threadId: owner, runId: ctx.caller.runId, requestId: requestKey },
          permissionCeiling: held.permissionCeiling,
          ...(held.heldTo ? { heldTo: held.heldTo } : {})
        }
        // Counted from the saved jobs, right before the job is saved, with nothing awaited in between.
        assertRoomForAnotherJob()
        const created = schedules.create({ ...job, expiresAt })
        record(ctx, 'scheduled_job_created', created, `created scheduled job "${created.name}" (${created.id})`)
        return json({ job: summary(created, ctx) })
      }
    },
    {
      ...common,
      name: 'schedule_update',
      description:
        'Change any scheduled job of the profile (schedule_list), a person\'s too. Pass jobId and only the fields to change; null clears model, saved agent, workspace, thread, project, permission mode or repeat back to the default. enabled: true resumes a paused job, false pauses it. The rules of schedule_create hold: a change can raise the job\'s permission mode up to your own, never its ceiling, and never wider than yours; expiresAt may bring its end forward, never past the end it has (only a person extends a job).',
      botDescription: 'Change a scheduled job you made. Pass jobId and only the fields to change; null clears model, workspace or thread back to the default. enabled: true resumes it, false pauses it. Its runs never get wider access than your owner gave you; only your owner extends a job past its end.',
      get inputSchema() {
        return {
          type: 'object',
          properties: {
            jobId: { type: 'string' },
            name: { type: 'string' },
            prompt: { type: 'string' },
            schedule: scheduleSchema(limitsNow().minIntervalMinutes),
            enabled: { type: 'boolean', description: 'true resumes the job, false pauses it.' },
            selection: { ...SELECTION_SCHEMA, type: ['object', 'null'] },
            agent: { ...AGENT_SCHEMA, type: ['object', 'null'] },
            workspace: { ...WORKSPACE_SCHEMA, type: ['object', 'null'] },
            permissionMode: { ...PERMISSION_MODE_SCHEMA, type: ['string', 'null'] },
            threadId: { type: ['string', 'null'], description: 'A thread to run in (thread_list); null for a new thread per run.' },
            projectId: { type: ['string', 'null'], description: 'The project of a new thread per run.' },
            createThread: { type: 'boolean' },
            repeat: { type: ['object', 'null'], properties: { times: { type: 'integer', minimum: 1 } } },
            expiresAt: { type: 'string', description: 'An earlier end, as an ISO date and time.' }
          },
          required: ['jobId']
        }
      },
      class: 'mutation',
      handler: (args, ctx) => {
        refuseForbidden(args)
        const job = findChangeable(requiredId(args, 'jobId'), ctx)
        const expiresAt = expiryOf(args.expiresAt, job.expiresAt, limitsNow().lifetimeDays)
        const { enabled, ...patch } = asScheduledJobPatch(without(args, 'jobId', 'expiresAt'))
        if (Object.keys(patch).length === 0 && enabled === undefined && expiresAt === undefined) throw new Error('Pass at least one field to change.')
        if (patch.schedule) {
          const refusal = scheduleRefusal(patch.schedule, limitsNow().minIntervalMinutes)
          if (refusal) throw new Error(refusal)
        }
        if (job.trigger?.webhook && patch.schedule?.kind === 'once') throw new Error('A job with a webhook cannot become a one-time job.')
        if (job.trigger?.threadEvent && patch.schedule && patch.schedule.kind !== 'manual') throw new Error('It wakes on its pull request, so it has no clock.')
        const namedProject = typeof patch.projectId === 'string' ? checkProject(patch.projectId) : undefined
        if (typeof patch.threadId === 'string') checkTarget(patch.threadId, ctx)
        // The thread the job is bound to follows the project it belongs to; a cleared thread keeps the project it had.
        let projectId = patch.projectId === null ? undefined : namedProject ?? job.projectId
        if (typeof patch.threadId === 'string' && namedProject === undefined) projectId = host.threadMeta?.(patch.threadId)?.projectId
        else if (patch.threadId === null && namedProject === undefined && patch.projectId === undefined) projectId = projectOf(job)
        const threadAfter = patch.threadId === undefined ? job.threadId : patch.threadId ?? undefined
        const perRunAfter = !threadAfter || (patch.createThread ?? job.createThread) === true
        const workspaceAfter = patch.workspace === undefined ? job.workspace : patch.workspace ?? undefined
        if (perRunAfter && privateThread(ctx.caller.threadId) && workspaceAfter?.kind !== 'worktree') throw new Error(PRIVATE_JOB_REFUSAL)
        const merged = {
          threadId: threadAfter,
          projectId,
          selection: patch.selection === undefined ? job.selection : patch.selection ?? undefined,
          workspace: workspaceAfter
        }
        const touchesOptions = ['selection', 'workspace', 'threadId', 'projectId'].some((key) => (patch as Record<string, unknown>)[key] !== undefined)
        const checked = touchesOptions ? schedules.validate(merged) : {}
        if (checked.threadId && checked.threadId !== threadAfter) checkTarget(checked.threadId, ctx)
        const executable = Object.keys(patch).some((key) => key !== 'name')
        const held = executable ? schedules.limits(ctx.caller) : undefined
        const changes: Partial<ScheduledJob> = {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.prompt !== undefined ? { prompt: patch.prompt.trim() } : {}),
          ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
          ...(patch.threadId !== undefined || checked.threadId ? { threadId: checked.threadId ?? threadAfter } : {}),
          ...(patch.threadId !== undefined || patch.projectId !== undefined ? { projectId } : {}),
          ...(patch.createThread !== undefined ? { createThread: patch.createThread } : {}),
          ...(patch.selection !== undefined ? { selection: patch.selection === null ? undefined : checked.selection ?? patch.selection } : {}),
          ...(patch.agent !== undefined ? { agent: patch.agent ?? undefined } : {}),
          ...(patch.workspace !== undefined ? { workspace: patch.workspace ?? undefined } : {}),
          ...(patch.tellMe !== undefined ? { tellMe: patch.tellMe } : {}),
          ...(patch.repeat === null ? { repeat: undefined } : patch.repeat !== undefined ? { repeat: { times: patch.repeat.times, completed: job.repeat?.completed ?? 0 } } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          // Whatever mode the job could run in before, its ceiling is now no wider than this caller's: the narrower of what
          // it had and what this caller holds. A mode the caller chose is kept when it is no wider than that.
          ...(held ? permissionFieldsAfterAgentEdit(job, held.permissionCeiling, patch.permissionMode) : {})
        }
        let updated = Object.keys(changes).length ? schedules.update(job.id, changes) : job
        if (!updated) throw new Error(`Job ${job.id} no longer exists.`)
        if (enabled === true && (!updated.enabled || updated.state === 'paused')) updated = resume(updated)
        if (enabled === false && updated.enabled && updated.state !== 'paused') updated = schedules.pause(job.id, 'Paused by an agent') ?? updated
        const changed = [...Object.keys(patch), ...(enabled !== undefined ? ['enabled'] : []), ...(expiresAt !== undefined ? ['expiresAt'] : [])].join(', ')
        const text = `changed ${changed} of scheduled job "${updated.name}" (${updated.id})`
        record(ctx, 'scheduled_job_updated', updated, text)
        recordForMaker(ctx, 'scheduled_job_updated', updated, text)
        return json({ job: summary(updated, ctx) })
      }
    },
    {
      ...common,
      name: 'schedule_pause',
      description:
        'Pause any scheduled job of the profile, so it starts no further runs. A run in progress finishes. schedule_update with enabled: true, or schedule_run, resumes it.',
      botDescription: 'Pause a scheduled job you made, so it starts no further runs. A run in progress finishes.',
      inputSchema: {
        type: 'object',
        properties: { jobId: { type: 'string' }, reason: { type: 'string', description: 'Shown next to the paused job.' } },
        required: ['jobId']
      },
      class: 'mutation',
      handler: (args, ctx) => {
        const job = findChangeable(requiredId(args, 'jobId'), ctx)
        if (args.reason !== undefined && typeof args.reason !== 'string') throw new Error('reason must be a string')
        const reason = `Paused by an agent${typeof args.reason === 'string' && args.reason.trim() ? `: ${args.reason.trim()}` : ''}`.slice(0, 512)
        const paused = schedules.pause(job.id, reason)
        if (!paused) throw new Error(`Job ${job.id} no longer exists.`)
        const text = `paused scheduled job "${paused.name}" (${paused.id})`
        record(ctx, 'scheduled_job_paused', paused, text)
        recordForMaker(ctx, 'scheduled_job_paused', paused, text)
        return json({ job: summary(paused, ctx) })
      }
    },
    {
      ...common,
      name: 'schedule_run',
      description:
        'Start any scheduled job of the profile now, as Run now does; a paused job is resumed first. It starts within seconds, runs under the limits recorded on the job, and is refused while the job is running or waits in a queue, or once it has ended (only a person extends it). The result is in the job\'s run history: read it with schedule_list.',
      botDescription: 'Start a scheduled job you made now, as Run now does; a paused one is resumed first. It is refused while the job is running or waits in a queue, or once it has ended.',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
      class: 'mutation',
      handler: (args, ctx) => {
        let job = findChangeable(requiredId(args, 'jobId'), ctx)
        // A finished job (a one-time job that ran, a job that ran out of runs or time) is not brought back.
        if (job.state === 'completed' || isExpired(job)) return { text: `Job ${job.name} has ended; only a person extends or recreates it.`, isError: true }
        if (!job.enabled || job.state === 'paused') job = resume(job)
        const refusal = runNowRefusal(job)
        if (refusal) return { text: refusal, isError: true }
        const started = schedules.trigger(job.id)
        if (!started) throw new Error(`Job ${job.id} no longer exists.`)
        // Run now starts within seconds: the scheduler ticks now instead of at the next minute.
        schedules.wake()
        const text = `started scheduled job "${started.name}" (${started.id})`
        record(ctx, 'scheduled_job_run', started, text)
        recordForMaker(ctx, 'scheduled_job_run', started, text)
        return json({ job: summary(started, ctx), started: true })
      }
    },
    {
      ...common,
      name: 'schedule_delete',
      description:
        'Remove any scheduled job of the profile for good, a person\'s too: it leaves Automations and schedule_list and starts no further runs. A run that already started, or already waits in its thread\'s queue, still runs and finishes in that thread; its result is not recorded on any job. A job bound to your thread can remove itself when its work is done. The removal is recorded in your thread with the job\'s name, and in the thread that made it. A repeat for a job already removed, or a retry with the same clientRequestId, says it is gone and changes nothing.',
      botDescription: 'Remove a scheduled job you made for good: it starts no further runs. A run that already started still finishes. A retry with the same clientRequestId says it is gone and changes nothing.',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' }, clientRequestId: CLIENT_REQUEST_ID_SCHEMA }, required: ['jobId'] },
      class: 'mutation',
      handler: (args, ctx) => {
        const id = requiredId(args, 'jobId')
        const requestKey = `schedule_delete:${ctx.caller.threadId}:${toolRequestId(args, ctx)}`
        const replay = removal(requestKey)
        if (replay) return json({ removed: true, alreadyRemoved: true, replayed: true, job: replay.job })
        const job = schedules.get(id)
        if (!job) {
          // A job removed before through these tools is gone, not refused; anything else is refused whether it exists or not.
          const earlier = removal(`job:${id}`)
          if (earlier) return json({ removed: true, alreadyRemoved: true, job: earlier.job })
        }
        if (!job || !visible(job, ctx)) throw new McpToolError('mousse_scope_denied', `No scheduled job ${id}. schedule_list shows the jobs you can remove.`)
        findChangeable(id, ctx)
        const entry = { removedBy: ctx.caller.threadId, job: { id: job.id, name: job.name } }
        // The deletion Automations' Delete makes. False: someone removed it in between, which is the same outcome.
        if (!schedules.remove(job.id)) return json({ removed: true, alreadyRemoved: true, job: entry.job })
        remember(`job:${job.id}`, entry)
        remember(requestKey, entry)
        if (job.createdBy?.requestId) remember(`created:${job.createdBy.requestId}`, entry)
        const summaryText = `removed scheduled job "${job.name}" (${job.id})`
        record(ctx, 'scheduled_job_deleted', job, summaryText)
        recordForMaker(ctx, 'scheduled_job_deleted', job, summaryText)
        const started = job.state === 'running' || job.pendingOccurrence !== undefined
        return json({
          removed: true,
          job: entry.job,
          ...(started ? { runInProgress: 'A run of this job had started or was waiting in its thread\'s queue; it still runs and finishes there, and its result is not recorded on any job.' } : {})
        })
      }
    }
  ]
}
