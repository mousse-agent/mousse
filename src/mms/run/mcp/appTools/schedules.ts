import { readStarter, type Starter } from '../../../../shared/accessByPerson'
import type { PermissionMode } from '../../../../shared/permissionMode'
import { permissionAboveCeiling, permissionsAfterEdit } from '../../../scheduled/jobPermission'
import type { JobSchedule, ScheduledJob } from '../../../../shared/types'
import { AGENT_JOB_LIMIT_DEFAULTS, type AgentJobLimits } from '../../../../shared/agentJobLimits'
import { isIncognitoThread, isLocalOnlyThread } from '../../../../shared/threadLineage'
import { INCOGNITO_AUTOMATION_REFUSAL } from '../../../lifecycle/IncognitoThreadReaper'
import { isExpired } from '../../../scheduled/agentJobLimits'
import { runNowRefusal } from '../../../scheduled/runNowRefusal'
import { computeNextRun, cronProblem, minCronGapMinutes } from '../../../scheduled/computeNextRun'
import { asCreateScheduledJobInput, asScheduledJobPatch } from '../../../protocol/validators'
import type { RunEngine } from '../../RunEngine'
import type { AgentScheduleHost, AppToolHost } from './host'
import { botThreadReach } from './thread'
import { checkedInHandler, CLIENT_REQUEST_ID_SCHEMA, json, McpToolError, type MousseTool, type ToolCallContext, type ToolOutcome } from './types'
import { isQualifiedId, parseQualifiedId } from '../../../../shared/threadRef'
import type { AgentActor } from '../../types'
import { RemoteThreadRefusal } from '../../../orchestrator/RemoteLaunchedThreads'
import { remoteRefusal } from './refusal'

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
    description: `When the job runs. kind "interval": minutes (at least ${minMinutes}). kind "cron": expr with exactly five fields with runs at least ${minMinutes} minutes apart. kind "once": runAt, an ISO date. kind "manual": no clock; schedule_run starts it.`,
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
  createdBy: 'createdBy is set by Mousse.',
  starter: 'starter is set by Mousse.'
}

function refuseForbidden(args: Record<string, unknown>): void {
  for (const [key, reason] of Object.entries(FORBIDDEN_INPUTS)) if (args[key] !== undefined) throw new Error(reason)
}

/**
 * The cadence rules for jobs an agent makes: nothing more often than every `minMinutes` (the profile's
 * `scheduled.agentJobMinIntervalMinutes` as it is now). A cron expression has exactly five fields and uses a fixed
 * list of minutes that far apart when the minimum is above a minute. Above an hour, the hours it
 * names must keep its runs that far apart too.
 */
export function scheduleRefusal(schedule: JobSchedule, minMinutes: number): string | undefined {
  if (schedule.kind === 'interval' && (schedule.minutes ?? 0) < minMinutes)
    return `An interval of less than ${minMinutes} minutes is not allowed for an agent's job.`
  if (schedule.kind !== 'cron') return undefined
  const fields = (schedule.expr ?? '').trim().split(/\s+/).filter(Boolean)
  if (fields.length !== 5) return 'A cron expression needs exactly five fields: minute hour day-of-month month day-of-week.'
  if (minMinutes === 1) return cronProblem(schedule.expr ?? '')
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

/** The optional end of a job. Null clears an existing end. */
function expiryOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(at)) throw new Error('expiresAt must be an ISO date and time.')
  if (at <= Date.now()) throw new Error('expiresAt must be in the future.')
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
 * request trigger), and has an end only when one is set. A person sets the minimum cadence, which the tools read at
 * each call. Offered over MCP only.
 */
/** A private thread's job runs only in a private thread, never in new threads that are shared. */
const PRIVATE_JOB_REFUSAL = 'This is a private thread: a job that makes a new thread for each run would share that thread with the user\'s other devices. Give threadId (a private thread) so the job runs there.'

/**
 * Who acts on the jobs: an agent's turn here, or an agent on another of the user's computers, which this computer's
 * routed API hands over (`OrchestratorService.scheduleForRemoteAgent`). The tools apply the same rules to both.
 */
export interface JobCaller {
  /** The key its jobs are filed under (`createdBy.threadId`): its thread here, a personal bot's chat thread, or for another computer's agent its thread there, qualified. */
  owner: string
  /** The thread that acts, named in records and delete receipts. */
  threadId: string
  runId: string
  bot: boolean
  /** The computer the agent runs on when it is not this one; recorded on the jobs it makes. */
  node?: string
  /** A private thread's agent. Another computer's agent never is: a private thread does not reach other computers. */
  private: boolean
  /** What a job it makes or changes may run in. */
  limits(): { permissionCeiling: PermissionMode; heldTo?: ScheduledJob['heldTo'] }
  /** Checks beyond this tool set's own on a thread a job is bound to, or that a started job runs in. */
  checkThread?(threadId: string, why: 'bind' | 'run'): void
  /** For another computer's agent: whether this computer shares the job with that computer at all (`jobSharedWithComputers`). */
  shares?(job: ScheduledJob): boolean
  /**
   * For another computer's agent: a check before a job starts running (Run now, a resume, an edit that gives it a next
   * run), with the job as it will run: never wider than this computer lets that device run (`refuseAboveDeviceLimit`).
   */
  checkStart?(job: ScheduledJob): void
  /** Records a change in the caller's own thread here; nothing for another computer's agent, whose own tool result is its record. */
  record(action: string, job: Pick<ScheduledJob, 'id' | 'name'>, summaryText: string): void
  /** Who a record in the thread that made a job names. */
  actor: AgentActor
  /** The key of this call, from its clientRequestId. */
  requestId(args: Record<string, unknown>): string
}

/** Where `runScheduleTool` puts the caller in the call's context: the handlers read it instead of a turn here. */
const JOB_CALLER = Symbol('jobCaller')

/**
 * Runs one schedule tool for a caller that is not a turn here (another computer's agent): the same handler, the same
 * rules. Throws what the agent should fix, as a call here does.
 */
export async function runScheduleTool(host: AppToolHost, engine: RunEngine, name: string, args: Record<string, unknown>, caller: JobCaller): Promise<ToolOutcome> {
  const tool = scheduleTools(host, engine).find((entry) => entry.name === name)
  if (!tool) throw new Error(`${name} is not a schedule tool.`)
  return tool.handler(args, { [JOB_CALLER]: caller } as unknown as ToolCallContext)
}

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
    // A thread of another computer (a job an agent there made) is not private: a private thread reaches no other computer.
    if (!threadId || isQualifiedId(threadId)) return false
    const thread = host.threadMeta?.(threadId)
    if (!thread) return false
    return isLocalOnlyThread(thread, thread.lineage?.rootThreadId ? host.listThreads?.() ?? [] : undefined)
  }
  /** Whether `threadId` is an incognito chat or a thread it owns: deleted when the person leaves it (`Thread.incognito`). */
  const incognitoThread = (threadId: string | undefined): boolean => {
    if (!threadId || isQualifiedId(threadId)) return false
    if (host.incognitoThread) return host.incognitoThread(threadId)
    const thread = host.threadMeta?.(threadId)
    return Boolean(thread && isIncognitoThread(thread, thread.lineage?.rootThreadId ? host.listThreads?.() ?? [] : undefined))
  }
  /**
   * An incognito chat, and every thread it owns, makes and changes no job, here or on another computer: a job outlives
   * the chat, and a prompt it writes would keep its words. Another computer's agent (`runScheduleTool`) has no caller here.
   */
  const refuseIncognito = (ctx: { caller?: { threadId?: string } }): void => {
    if (incognitoThread(ctx.caller?.threadId)) throw new McpToolError('mousse_scope_denied', INCOGNITO_AUTOMATION_REFUSAL)
  }
  /** A job of a private thread: bound to one, waking on one's pull request, or made by one. */
  const privateJob = (job: ScheduledJob): boolean =>
    privateThread(job.threadId) || privateThread(job.trigger?.threadEvent?.threadId) || privateThread(job.createdBy?.threadId)
  /**
   * The jobs an agent sees: every job of the profile (a bot's schedules are never among them), except across the private
   * line: a shared thread's agent never sees a private thread's job. A personal bot sees only the ones it made.
   */
  const visible = (job: ScheduledJob, who: JobCaller): boolean => {
    if (who.bot) return job.createdBy?.threadId === who.owner
    // Another computer's agent sees only what this computer shares with that computer (no draft, nothing of a private thread).
    if (who.shares && !who.shares(job)) return false
    return !privateJob(job) || who.private
  }
  /** The jobs an agent changes: those it sees, and from a private thread only private threads' jobs. */
  const changeable = (job: ScheduledJob, who: JobCaller): boolean => {
    if (!visible(job, who)) return false
    return who.bot || !who.private || privateJob(job)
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
  const findChangeable = (id: string, who: JobCaller): ScheduledJob => {
    const job = schedules.get(id)
    // A job the caller may not see is refused the same way whether it exists or not.
    if (!job || !visible(job, who)) throw new McpToolError('mousse_scope_denied', `No scheduled job ${id}. schedule_list shows the jobs you can change.`)
    if (!changeable(job, who)) throw new McpToolError('mousse_scope_denied', 'This is a private thread: its agents cannot change a job of a thread that is shared with the user\'s other devices.')
    return job
  }
  /** Every change an agent makes is an `agent.action` event on a thread here, with a row in its transcript. */
  const recordAt = (target: { threadId: string; runId?: string }, actor: AgentActor, action: string, job: Pick<ScheduledJob, 'id' | 'name'>, summaryText: string): void => {
    try {
      host.recordAgentAction?.(target, actor, action, { jobId: job.id, jobName: job.name.slice(0, 120), summary: summaryText })
    } catch (error) {
      console.warn('a scheduled-job change by an agent could not be recorded', { jobId: job.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  const record = (who: JobCaller, action: string, job: Pick<ScheduledJob, 'id' | 'name'>, summaryText: string): void => who.record(action, job, summaryText)
  /**
   * A change to a job another agent's thread here made shows in that thread too, by whom. A job an agent on another
   * computer made has no thread here to show it in.
   */
  const recordForMaker = (who: JobCaller, action: string, job: ScheduledJob, summaryText: string): void => {
    const maker = job.createdBy?.threadId
    if (maker && !job.createdBy?.node && !isQualifiedId(maker) && maker !== who.threadId && maker !== who.owner)
      recordAt({ threadId: maker }, who.actor, action, job, `${summaryText}, which this thread made; by thread ${who.threadId}`)
  }
  /**
   * A schedule tool on the jobs of another of the user's computers (`computer`, or a job's qualified id): that computer
   * runs its own tool for this agent, with the rules an agent has there (`OrchestratorService.scheduleForRemoteAgent`).
   * `RemoteThreadsHost.computerFor` decides which computer may be named, as for thread_list with computer (a private
   * thread reaches none). A personal bot keeps to the jobs it made here.
   */
  const onComputer = async (ctx: ToolCallContext, ref: string, method: string, params: Record<string, unknown>, idem?: string): Promise<ToolOutcome> => {
    if ((ctx as unknown as { [JOB_CALLER]?: JobCaller })[JOB_CALLER]) throw new Error('A job is made on the computer that keeps it: name its thread or project there without a computer.')
    if (ctx.turn.bot) throw new McpToolError('mousse_scope_denied', 'Your schedules are the jobs you made on this computer: schedule work on another computer by starting a thread there with thread_create.')
    const remote = host.remoteThreads
    if (!remote?.schedules) return remoteRefusal('remote_unavailable', 'Jobs on other computers need Mousse to be connected to your other computers (Settings → Devices).')
    const found = remote.computerFor(ctx.caller.threadId, ref)
    if (!found.ok) return remoteRefusal(found.code, found.message, { ...(found.computer ? { computer: found.computer } : {}), ...(found.computers ? { computers: found.computers } : {}) })
    const actor: AgentActor = { kind: 'agent', threadId: ctx.caller.threadId, runId: ctx.caller.runId, toolCallId: ctx.toolCallId }
    let plain: Record<string, unknown>
    try {
      plain = idsThere(params, found.node)
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), isError: true }
    }
    try {
      const result = await remote.schedules({ node: found.node, computer: found.computer }, method, plain, { actor, ...(idem ? { idem } : {}) })
      if (result.status === 'uncertain') return json({ ok: false, status: 'uncertain', computer: result.computer, message: result.message })
      return json({ ...result.value, computer: found.computer })
    } catch (error) {
      if (error instanceof RemoteThreadRefusal) return remoteRefusal(error.code, error.message, error.computer ? { computer: error.computer } : {})
      throw error
    }
  }
  /**
   * The thread and project a job names there, as that computer names them: one qualified with it, plain; a plain one is
   * taken as it is (thread_list with computer lists them qualified, and a plain id names one there). One of a third
   * computer is refused.
   */
  const idsThere = (params: Record<string, unknown>, node: string): Record<string, unknown> => {
    const fields = ['input', 'patch'].find((key) => params[key] && typeof params[key] === 'object')
    const target = (fields ? params[fields] : params) as Record<string, unknown>
    const out = { ...target }
    for (const key of ['threadId', 'projectId']) {
      if (typeof out[key] !== 'string') continue
      const ref = parseQualifiedId(out[key] as string)
      if (!ref) continue
      if (ref.node !== node) throw new Error(`${key} ${String(out[key])} is on another computer than the job: a job runs on the computer that keeps it.`)
      out[key] = ref.id
    }
    return fields ? { ...params, [fields]: out } : out
  }
  /** The computer a call names: `computer`, or one a qualified thread, project or job id names that is not this one. */
  const computerNamed = (args: Record<string, unknown>, ...idKeys: string[]): string | undefined => {
    if (typeof args.computer === 'string' && args.computer.trim()) return args.computer.trim()
    const self = host.remoteThreads?.self?.()
    for (const key of idKeys) {
      const ref = typeof args[key] === 'string' ? parseQualifiedId(args[key] as string) : null
      if (ref && ref.node !== self) return ref.node
    }
    return undefined
  }
  /** The ids a call names here as this computer keeps them: one qualified with this computer, plain (a copied link carries it). */
  const idsHere = (args: Record<string, unknown>, ...keys: string[]): Record<string, unknown> => {
    const self = host.remoteThreads?.self?.()
    const out = { ...args }
    for (const key of keys) {
      const ref = typeof out[key] === 'string' ? parseQualifiedId(out[key] as string) : null
      if (ref && self && ref.node === self) out[key] = ref.id
    }
    return out
  }
  const jobIdHere = (args: Record<string, unknown>): Record<string, unknown> => idsHere(args, 'jobId')
  /** The plain id of a job there, from its qualified id. */
  const jobThere = (args: Record<string, unknown>): string => parseQualifiedId(String(args.jobId))?.id ?? String(args.jobId)

  /** The caller of a call here (a turn's agent or a personal bot), or the one `runScheduleTool` names. */
  const callerOf = (ctx: ToolCallContext): JobCaller => {
    const given = (ctx as unknown as { [JOB_CALLER]?: JobCaller })[JOB_CALLER]
    if (given) return given
    const actor: AgentActor = { kind: 'agent', threadId: ctx.caller.threadId, runId: ctx.caller.runId, toolCallId: ctx.toolCallId }
    return {
      owner: ownerOf(ctx),
      threadId: ctx.caller.threadId,
      runId: ctx.caller.runId,
      bot: Boolean(ctx.turn.bot),
      private: privateThread(ctx.caller.threadId),
      limits: () => schedules.limits(ctx.caller),
      // A personal bot binds a job to one of its owner's threads it may reach (`botThreadReach`), never its own.
      ...(ctx.turn.bot ? {
        checkThread: (threadId: string, why: 'bind' | 'run') => {
          if (why !== 'bind') return
          const reach = botThreadReach(host, engine, ctx.caller.threadId, threadId)
          if ('refused' in reach) throw new McpToolError('mousse_scope_denied', reach.refused)
        }
      } : {}),
      record: (action, job, summaryText) => recordAt({ threadId: ctx.caller.threadId, runId: ctx.caller.runId }, actor, action, job, summaryText),
      actor,
      requestId: (args) => toolRequestId(args, ctx)
    }
  }
  /** A thread a job may be bound to: any thread of the profile the caller may reach; never a bot's, never an archived one. */
  const checkTarget = (threadId: string, who: JobCaller): void => {
    who.checkThread?.(threadId, 'bind')
    const thread = host.threadMeta?.(threadId)
    const callerPrivate = who.private
    const targetPrivate = privateThread(threadId)
    // A private thread is refused the same way whether it exists or not.
    if (!thread || (targetPrivate && !callerPrivate)) throw new Error(`Thread ${threadId} was not found.`)
    if (callerPrivate && !targetPrivate) throw new McpToolError('mousse_scope_denied', 'This is a private thread: its agents cannot bind a job to a thread that is shared with the user\'s other devices.')
    if (incognitoThread(threadId)) throw new McpToolError('mousse_scope_denied', `Thread ${threadId} is an incognito chat, deleted when the person leaves it; a job cannot be bound to it.`)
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
  const summary = (job: ScheduledJob, who: JobCaller) => ({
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
    createdByYou: job.createdBy?.threadId === who.owner,
    ...(job.createdBy && job.createdBy.threadId !== who.owner ? { createdByThread: job.createdBy.threadId } : {}),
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

  /** Who a caller's jobs and changes are from: its computer when that is another one, else whoever started its run. */
  const starterOf = (who: JobCaller): Starter => who.node ? readStarter(who.node) : engine.store.starterOf(who.runId)
  const resume = (job: ScheduledJob, who: JobCaller): ScheduledJob => {
    const resumed = schedules.resume(job.id, starterOf(who))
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
        'List the profile\'s scheduled jobs: the ones people made, yours, and those other agents made (createdByThread names the thread that made one). Each job shows its cadence, state, when it ends, last runs and the limits its runs have. You may change any of them with the other schedule_* tools. computer (a name or id from computer_list) lists the jobs of another of the user\'s computers instead, as an agent there sees them, with qualified ids (<computer id>:<job id>) the other schedule tools take.',
      botDescription: 'List the scheduled jobs you made for your owner, with their cadence, state, when each ends, last runs and the limits its runs have.',
      inputSchema: { type: 'object', properties: { computer: { type: 'string', description: 'Another of the user\'s computers (computer_list): list its jobs instead.' } } },
      class: 'read',
      handler: (args, ctx) => {
        const there = computerNamed(args)
        if (there) return onComputer(ctx, there, 'scheduled.list', {})
        const who = callerOf(ctx)
        const jobs = schedules.list().filter((job) => visible(job, who)).map((job) => summary(job, who))
        return json({ jobs })
      }
    },
    {
      ...common,
      name: 'schedule_create',
      // Read at every listing: the tool is built once, and a person may change the limits at any time.
      get description() {
        const limits = limitsNow()
        return `Create a scheduled job that runs a prompt later or on a cadence, as a turn in a thread; it is made at once and outlives this run. It runs no wider than you do: permissionMode may be at most your own mode. Leave threadId out for a new thread per run (in projectId, else your thread's project), or bind it to any thread. You may pick a model (selection), a saved agent (agent), a workspace (an existing worktree too), a prompt that starts with "/" (a workflow), a number of runs (repeat) and an optional end (expiresAt). Not allowed: a webhook or pull request trigger, an interval under ${limits.minIntervalMinutes} minutes. A person sets the minimum interval. Set expiresAt if the job should end at a specific time. The job is labelled as made by an agent and each change you make is recorded in your thread. Use schedule_run to start it at once. computer (a name or id from computer_list), or a qualified threadId or projectId of another of the user's computers, makes the job there: it runs on that computer, under the same rules an agent there has, no wider than the limit that computer set for this one, and names a thread or project there (a new thread per run needs projectId). Its id comes back qualified (<computer id>:<job id>).`
      },
      // A personal bot ("schedule work in your threads"): its owner allowed its jobs once, and it names where they run.
      get botDescription() {
        const limits = limitsNow()
        return `Create a scheduled job for your owner that runs a prompt later or on a cadence, as Mousse's Scheduled jobs do: a turn in one of your owner's threads (threadId) or a new thread per run in one of their projects (projectId). Use it when your owner asks for work in their threads on a schedule; for something only you do at a time, use bot_schedule_add. Your owner allowed this, so nothing asks first. Its runs work in Full access (or no wider than the device your owner wrote from). Not allowed: a webhook or pull request trigger, an interval under ${limits.minIntervalMinutes} minutes. Set expiresAt if the job should end at a specific time. You see and change only the jobs you made. Use schedule_run to start it at once.`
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
            expiresAt: { type: 'string', description: 'An optional end, as an ISO date and time.' },
            computer: { type: 'string', description: 'Another of the user\'s computers (computer_list): the job is made and runs there.' },
            clientRequestId: CLIENT_REQUEST_ID_SCHEMA
          },
          required: ['name', 'prompt', 'schedule']
        }
      },
      class: 'mutation',
      handler: (given, ctx) => {
        refuseForbidden(given)
        refuseIncognito(ctx)
        const there = computerNamed(given, 'threadId', 'projectId')
        if (there) {
          const key = toolRequestId(given, ctx)
          return onComputer(ctx, there, 'scheduled.create', { input: { ...without(given, 'computer'), clientRequestId: key } }, `schedule_create:${ctx.caller.threadId}:${key}`)
        }
        const args = idsHere(without(given, 'computer'), 'threadId', 'projectId')
        const who = callerOf(ctx)
        const bot = who.bot
        const owner = who.owner
        const requestKey = `schedule_create:${owner}:${who.requestId(args)}`
        // A retry of a call that already made its job returns that job and changes nothing, however many jobs exist.
        const earlier = schedules.list().find((job) => job.createdBy?.requestId === requestKey)
        if (earlier) return json({ job: summary(earlier, who), replayed: true })
        // The job this key made was removed since: a stale retry says so and does not make it again.
        const gone = removal(`created:${requestKey}`)
        if (gone) return json({ job: gone.job, replayed: true, removed: true, note: 'This call already made this job, and it was removed since; nothing was made. Use a new clientRequestId to make a new one.' })
        const limits = limitsNow()
        const expiresAt = expiryOf(args.expiresAt) ?? undefined
        const input = asCreateScheduledJobInput(without(args, 'clientRequestId', 'expiresAt'))
        const refusal = scheduleRefusal(input.schedule, limits.minIntervalMinutes)
        if (refusal) throw new Error(refusal)
        // Another computer's agent has no thread here: its job names where it runs.
        const caller = who.node ? undefined : host.threadMeta?.(who.threadId)
        if (!who.node && !caller) throw new Error(`Thread ${who.threadId} was not found.`)
        const namedProject = input.projectId !== undefined ? checkProject(input.projectId) : undefined
        if (input.threadId) checkTarget(input.threadId, who)
        const perRun = !input.threadId || input.createThread === true
        if (perRun && who.private && input.workspace?.kind !== 'worktree') throw new Error(PRIVATE_JOB_REFUSAL)
        if (bot && !input.threadId && !namedProject)
          throw new Error('Name where its runs happen: threadId (one of your owner\'s threads) for a turn there, or projectId (one of their projects) for a new thread per run.')
        if (who.node && !input.threadId && !namedProject)
          throw new Error('Name where its runs happen on that computer: threadId (one of its threads) for a turn there, or projectId (one of its projects) for a new thread per run.')
        const projectId = namedProject ?? (input.threadId ? host.threadMeta?.(input.threadId)?.projectId : bot || who.node ? undefined : caller!.projectId)
        const candidate = { ...(input.threadId ? { threadId: input.threadId } : {}), ...(projectId ? { projectId } : {}), ...(input.selection ? { selection: input.selection } : {}), ...(input.workspace ? { workspace: input.workspace } : {}) }
        const checked = schedules.validate(candidate)
        // A `worktree` workspace names the thread that owns it: the job runs there, and that thread is checked like any.
        if (checked.threadId && checked.threadId !== input.threadId) checkTarget(checked.threadId, who)
        const held = who.limits()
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
          createdBy: { threadId: owner, runId: who.runId, requestId: requestKey, ...(who.node ? { node: who.node } : {}) },
          permissionCeiling: held.permissionCeiling,
          starter: starterOf(who),
          ...(held.heldTo ? { heldTo: held.heldTo } : {})
        }
        const created = schedules.create({ ...job, expiresAt })
        record(who, 'scheduled_job_created', created, `created scheduled job "${created.name}" (${created.id})`)
        return json({ job: summary(created, who) })
      }
    },
    {
      ...common,
      name: 'schedule_update',
      description:
        'Change any scheduled job of the profile (schedule_list), a person\'s too; a job of another of the user\'s computers by its qualified id, there. Pass jobId and only the fields to change; null clears model, saved agent, workspace, thread, project, permission mode or repeat back to the default. enabled: true resumes a paused job, false pauses it. The rules of schedule_create hold: a change can raise the job\'s permission mode up to your own, never its ceiling, and never wider than yours. Use expiresAt to set or move the end, or null to clear it.',
      botDescription: 'Change a scheduled job you made. Pass jobId and only the fields to change; null clears model, workspace or thread back to the default. enabled: true resumes it, false pauses it. Its runs never get wider access than your owner gave you. Use expiresAt to set or move the end, or null to clear it.',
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
            expiresAt: { type: ['string', 'null'], description: 'An end as an ISO date and time, or null to clear it.' }
          },
          required: ['jobId']
        }
      },
      class: 'mutation',
      handler: (given, ctx) => {
        refuseForbidden(given)
        refuseIncognito(ctx)
        const there = computerNamed(given, 'jobId')
        if (there) return onComputer(ctx, there, 'scheduled.update', { id: jobThere(given), patch: without(given, 'jobId', 'computer') }, `schedule_update:${ctx.caller.threadId}:${toolRequestId(given, ctx)}`)
        const args = idsHere(without(given, 'computer'), 'jobId', 'threadId', 'projectId')
        const who = callerOf(ctx)
        const job = findChangeable(requiredId(args, 'jobId'), who)
        const expiresAt = expiryOf(args.expiresAt)
        const { enabled, ...patch } = asScheduledJobPatch(without(args, 'jobId', 'expiresAt'))
        if (Object.keys(patch).length === 0 && enabled === undefined && expiresAt === undefined) throw new Error('Pass at least one field to change.')
        if (patch.schedule) {
          const refusal = scheduleRefusal(patch.schedule, limitsNow().minIntervalMinutes)
          if (refusal) throw new Error(refusal)
        }
        if (job.trigger?.webhook && patch.schedule?.kind === 'once') throw new Error('A job with a webhook cannot become a one-time job.')
        if (job.trigger?.threadEvent && patch.schedule && patch.schedule.kind !== 'manual') throw new Error('It wakes on its pull request, so it has no clock.')
        const namedProject = typeof patch.projectId === 'string' ? checkProject(patch.projectId) : undefined
        if (typeof patch.threadId === 'string') checkTarget(patch.threadId, who)
        // The thread the job is bound to follows the project it belongs to; a cleared thread keeps the project it had.
        let projectId = patch.projectId === null ? undefined : namedProject ?? job.projectId
        if (typeof patch.threadId === 'string' && namedProject === undefined) projectId = host.threadMeta?.(patch.threadId)?.projectId
        else if (patch.threadId === null && namedProject === undefined && patch.projectId === undefined) projectId = projectOf(job)
        const threadAfter = patch.threadId === undefined ? job.threadId : patch.threadId ?? undefined
        const perRunAfter = !threadAfter || (patch.createThread ?? job.createThread) === true
        const workspaceAfter = patch.workspace === undefined ? job.workspace : patch.workspace ?? undefined
        if (perRunAfter && who.private && workspaceAfter?.kind !== 'worktree') throw new Error(PRIVATE_JOB_REFUSAL)
        const merged = {
          threadId: threadAfter,
          projectId,
          selection: patch.selection === undefined ? job.selection : patch.selection ?? undefined,
          workspace: workspaceAfter
        }
        const touchesOptions = ['selection', 'workspace', 'threadId', 'projectId'].some((key) => (patch as Record<string, unknown>)[key] !== undefined)
        const checked = touchesOptions ? schedules.validate(merged) : {}
        if (checked.threadId && checked.threadId !== threadAfter) checkTarget(checked.threadId, who)
        const executable = expiresAt !== undefined || Object.keys(patch).some((key) => key !== 'name')
        const resumes = enabled === true && (!job.enabled || job.state === 'paused')
        // What it sends to the thread it stays bound to changes, or it starts sending again: the caller's reach to that
        // thread holds, as for schedule_run.
        const boundAfter = checked.threadId ?? threadAfter
        if (boundAfter && (executable || resumes)) who.checkThread?.(boundAfter, 'run')
        const held = executable ? who.limits() : undefined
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
          ...(expiresAt !== undefined ? { expiresAt: expiresAt ?? undefined } : {}),
          // Whatever mode the job could run in before, its ceiling is now no wider than this caller's: the narrower of what
          // it had and what this caller holds. A mode the caller chose is kept when it is no wider than that.
          ...(held ? permissionFieldsAfterAgentEdit(job, held.permissionCeiling, patch.permissionMode) : {})
        }
        // Turned on, or given a next run it did not have: it starts running, so it is checked as it will run, before anything is saved.
        const startsRunning = resumes || (patch.schedule !== undefined && job.enabled && job.state !== 'paused' && !job.nextRunAt && computeNextRun(patch.schedule) !== null)
        if (startsRunning) who.checkStart?.({ ...job, ...changes, threadId: boundAfter })
        let updated = Object.keys(changes).length ? schedules.update(job.id, { ...changes, starter: starterOf(who) }) : job
        if (!updated) throw new Error(`Job ${job.id} no longer exists.`)
        if (enabled === true && (!updated.enabled || updated.state === 'paused')) updated = resume(updated, who)
        if (enabled === false && updated.enabled && updated.state !== 'paused') updated = schedules.pause(job.id, 'Paused by an agent') ?? updated
        const changed = [...Object.keys(patch), ...(enabled !== undefined ? ['enabled'] : []), ...(expiresAt !== undefined ? ['expiresAt'] : [])].join(', ')
        const text = `changed ${changed} of scheduled job "${updated.name}" (${updated.id})`
        record(who, 'scheduled_job_updated', updated, text)
        recordForMaker(who, 'scheduled_job_updated', updated, text)
        return json({ job: summary(updated, who) })
      }
    },
    {
      ...common,
      name: 'schedule_pause',
      description:
        'Pause any scheduled job of the profile (a job of another computer by its qualified id, there), so it starts no further runs. A run in progress finishes. schedule_update with enabled: true, or schedule_run, resumes it.',
      botDescription: 'Pause a scheduled job you made, so it starts no further runs. A run in progress finishes.',
      inputSchema: {
        type: 'object',
        properties: { jobId: { type: 'string' }, reason: { type: 'string', description: 'Shown next to the paused job.' } },
        required: ['jobId']
      },
      class: 'mutation',
      handler: (given, ctx) => {
        refuseIncognito(ctx)
        const there = computerNamed(given, 'jobId')
        if (there) return onComputer(ctx, there, 'scheduled.pause', { id: jobThere(given), ...(given.reason !== undefined ? { reason: given.reason } : {}) }, `schedule_pause:${ctx.caller.threadId}:${toolRequestId(given, ctx)}`)
        const args = jobIdHere(given)
        const who = callerOf(ctx)
        const job = findChangeable(requiredId(args, 'jobId'), who)
        if (args.reason !== undefined && typeof args.reason !== 'string') throw new Error('reason must be a string')
        const reason = `Paused by an agent${typeof args.reason === 'string' && args.reason.trim() ? `: ${args.reason.trim()}` : ''}`.slice(0, 512)
        const paused = schedules.pause(job.id, reason)
        if (!paused) throw new Error(`Job ${job.id} no longer exists.`)
        const text = `paused scheduled job "${paused.name}" (${paused.id})`
        record(who, 'scheduled_job_paused', paused, text)
        recordForMaker(who, 'scheduled_job_paused', paused, text)
        return json({ job: summary(paused, who) })
      }
    },
    {
      ...common,
      name: 'schedule_run',
      description:
        'Start any scheduled job of the profile now (a job of another computer by its qualified id, there), as Run now does; a paused job is resumed first. It starts within seconds, runs under the limits recorded on the job, and is refused while the job is running or waits in a queue, or once it has ended (only a person extends it). The result is in the job\'s run history: read it with schedule_list.',
      botDescription: 'Start a scheduled job you made now, as Run now does; a paused one is resumed first. It is refused while the job is running or waits in a queue, or once it has ended.',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
      class: 'mutation',
      handler: (given, ctx) => {
        refuseIncognito(ctx)
        const there = computerNamed(given, 'jobId')
        if (there) return onComputer(ctx, there, 'scheduled.run', { id: jobThere(given) }, `schedule_run:${ctx.caller.threadId}:${toolRequestId(given, ctx)}`)
        const args = jobIdHere(given)
        const who = callerOf(ctx)
        let job = findChangeable(requiredId(args, 'jobId'), who)
        // Starting it sends a turn to the thread it is bound to: the caller's reach to that thread holds.
        if (job.threadId) who.checkThread?.(job.threadId, 'run')
        // A finished job (a one-time job that ran, a job that ran out of runs or time) is not brought back.
        if (job.state === 'completed' || isExpired(job)) return { text: `Job ${job.name} has ended. Update expiresAt if it expired, or create a new job.`, isError: true }
        // Refused before a paused job is resumed, so a refusal leaves it paused.
        const outstanding = runNowRefusal(job)
        if (outstanding) return { text: outstanding, isError: true }
        who.checkStart?.(job)
        if (!job.enabled || job.state === 'paused') job = resume(job, who)
        const refusal = runNowRefusal(job)
        if (refusal) return { text: refusal, isError: true }
        const started = schedules.trigger(job.id, starterOf(who))
        if (!started) throw new Error(`Job ${job.id} no longer exists.`)
        // Run now starts within seconds: the scheduler ticks now instead of at the next minute.
        schedules.wake()
        const text = `started scheduled job "${started.name}" (${started.id})`
        record(who, 'scheduled_job_run', started, text)
        recordForMaker(who, 'scheduled_job_run', started, text)
        return json({ job: summary(started, who), started: true })
      }
    },
    {
      ...common,
      name: 'schedule_delete',
      description:
        'Remove any scheduled job of the profile for good (a job of another computer by its qualified id, there), a person\'s too: it leaves Automations and schedule_list and starts no further runs. A run that already started, or already waits in its thread\'s queue, still runs and finishes in that thread; its result is not recorded on any job. A job bound to your thread can remove itself when its work is done. The removal is recorded in your thread with the job\'s name, and in the thread that made it. A repeat for a job already removed, or a retry with the same clientRequestId, says it is gone and changes nothing.',
      botDescription: 'Remove a scheduled job you made for good: it starts no further runs. A run that already started still finishes. A retry with the same clientRequestId says it is gone and changes nothing.',
      inputSchema: { type: 'object', properties: { jobId: { type: 'string' }, clientRequestId: CLIENT_REQUEST_ID_SCHEMA }, required: ['jobId'] },
      class: 'mutation',
      handler: (given, ctx) => {
        refuseIncognito(ctx)
        const there = computerNamed(given, 'jobId')
        if (there) return onComputer(ctx, there, 'scheduled.delete', { id: jobThere(given) }, `schedule_delete:${ctx.caller.threadId}:${toolRequestId(given, ctx)}`)
        const args = jobIdHere(given)
        const who = callerOf(ctx)
        const id = requiredId(args, 'jobId')
        const requestKey = `schedule_delete:${who.threadId}:${who.requestId(args)}`
        const replay = removal(requestKey)
        if (replay) return json({ removed: true, alreadyRemoved: true, replayed: true, job: replay.job })
        const job = schedules.get(id)
        if (!job) {
          // A job removed before through these tools is gone, not refused; anything else is refused whether it exists or not.
          const earlier = removal(`job:${id}`)
          if (earlier) return json({ removed: true, alreadyRemoved: true, job: earlier.job })
        }
        if (!job || !visible(job, who)) throw new McpToolError('mousse_scope_denied', `No scheduled job ${id}. schedule_list shows the jobs you can remove.`)
        findChangeable(id, who)
        const entry = { removedBy: who.threadId, job: { id: job.id, name: job.name } }
        // The deletion Automations' Delete makes. False: someone removed it in between, which is the same outcome.
        if (!schedules.remove(job.id)) return json({ removed: true, alreadyRemoved: true, job: entry.job })
        remember(`job:${job.id}`, entry)
        remember(requestKey, entry)
        if (job.createdBy?.requestId) remember(`created:${job.createdBy.requestId}`, entry)
        const summaryText = `removed scheduled job "${job.name}" (${job.id})`
        record(who, 'scheduled_job_deleted', job, summaryText)
        recordForMaker(who, 'scheduled_job_deleted', job, summaryText)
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
