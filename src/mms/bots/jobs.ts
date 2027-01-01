import type { BotLaunchedThread } from '../../shared/bots/personal/chat'
import { jobLine, jobStopWords, type BotJob, type BotJobAsker, type BotJobState, type BotJobStopCause, type BotThreadAsk, type JobSetupFailure, type WorkStanding } from '../../shared/bots/personal/jobs'
export { jobStopCauseOf } from '../../shared/bots/personal/jobs'
import { modelFacingReplyText } from '../../shared/applets'
import type { ChatMessage } from '../../shared/types'
import type { RunRecord } from '../run/types'
import { CARRIES_ON_SOURCES } from '../run/delegation/sources'
import { ownerAskLaunchKey } from './ownerAsks'
import type { BotActivationRow } from './store/BotStore'

/**
 * The ledger's decisions (docs/plans/bot-context.md §16): who asked for a job, how its thread stands as a job state,
 * and whether a change is worth a notice. `BotEngine` reads and writes; these only decide.
 */

/** A job's thread as the ledger reads it (`BotEngineHost.jobThread`): how it stands, its title, and its last answer. */
export interface JobThreadView {
  /** How it stands, as a bot's list of started threads says (`launchedThreadsOf`), or `gone` when it was deleted. */
  status: BotLaunchedThread['status'] | 'gone'
  title?: string
  /** The final text of its last run, once its turn ended: also while its subagents still work (`subagents`). */
  result?: string
  /** The thread's own requests waiting for a person (not its subagents'), oldest first, when it waits for one. */
  asks?: BotThreadAsk[]
  /** Why its last run never started: setting up its worktree failed (`Thread.setupFailure` of that run). */
  setupFailure?: JobSetupFailure
  /** With `status` `stopped`: who or what stopped its last run (`jobStopCauseOf`), when that is known. */
  stoppedBy?: BotJobStopCause
  /** With `status` `paused` or `on_hold`: why, and when it goes on by itself, as far as its run says. */
  pause?: Pick<WorkStanding, 'why' | 'at'>
  /** Set when it runs on another computer: that its subagents may still work there can't be seen from here. */
  elsewhere?: true
  /** Once its turn ended: the run it ended with, which a notice of that end is issued for. */
  runId?: string
  /** The run that ended for `runId`, when a pause or restart elsewhere had handed that on: a bot may have read it by this id. */
  endedRunId?: string
}


/** What names one piece of work on a thread: the owner's ask a job does, else the job itself. */
export function workOf(job: Pick<BotJob, 'id' | 'ownerAsk'>): string {
  return job.ownerAsk ? askWork(job.ownerAsk) : `job:${job.id}`
}

export function askWork(ask: string): string {
  return `ask:${ask}`
}

/** Whose work a run is: `work` (`workOf`), and for a saved ask the attempt (its launch's key) the run was made for. */
export interface RunOwner {
  work: string
  ask?: string
  attempt?: string
}

/** One receipt that ties work to a run of its thread: the request that starts or joins it, and the run once known. */
export interface WorkClaim extends RunOwner {
  key?: string
  runId?: string
}

/** Turns that carry on or deliver something, so one with no recorded cause may be any work's (`runOwners`). */
const CAUSED_SOURCES: ReadonlySet<string> = new Set([...CARRIES_ON_SOURCES, 'thread-notice', 'steer', 'steer-late', 'steer-followup', 'setup-retry'])

/**
 * Whose work each run of thread `threadId` is, by evidence alone, never by its place in the thread or which ask is the
 * newest there. `named`: the work whose own receipts (`claims`) name the run, as the request that started it or one that
 * joined it. `owners`: all it is known to work on: the request that started it, else the owners of the runs it names as
 * its cause (the one it carries on, those behind the notices it delivers), and whatever joined it. Empty: nobody's that is
 * tracked here, such as a person's message. Undefined: it can't be told, as a cause is missing or was never recorded; no
 * caller may then take the run for one's own, nor for another's. `runs`: the thread's, all of them; `run` and
 * `wakeCauses` read the run engine.
 */
export function runOwners(threadId: string, runs: readonly RunRecord[], claims: readonly WorkClaim[], engine: { run(runId: string): RunRecord | null | undefined; wakeCauses(runId: string): string[] }): { owners(runId: string): readonly RunOwner[] | undefined; named(run: RunRecord): readonly RunOwner[] } {
  const joined = new Map<string, RunRecord[]>()
  for (const run of runs) if (run.outcome?.joinedRunId) joined.set(run.outcome.joinedRunId, [...(joined.get(run.outcome.joinedRunId) ?? []), run])
  const known = new Map<string, readonly RunOwner[] | undefined>()
  const distinct = (owners: readonly RunOwner[]) => [...new Map(owners.map(({ work, ask, attempt }) => [`${work}\n${attempt ?? ''}`, { work, ...(ask ? { ask } : {}), ...(attempt ? { attempt } : {}) }])).values()]
  const started = (run: RunRecord) => {
    const key = ownerAskLaunchKey(run.clientRequestId) ?? run.clientRequestId
    return key === null ? [] : claims.filter((claim) => claim.key === key)
  }
  const named = (run: RunRecord) => distinct([
    ...started(run), ...claims.filter((claim) => claim.runId === run.runId),
    ...(joined.get(run.runId) ?? []).flatMap((message) => [...started(message), ...claims.filter((claim) => claim.runId === message.runId)])
  ])
  const ownersOf = (runId: string): readonly RunOwner[] | undefined => {
    if (known.has(runId)) return known.get(runId)
    // A line of causes that comes back to this run says nothing.
    known.set(runId, undefined)
    const run = engine.run(runId)
    const owners = run ? resolve(run) : undefined
    known.set(runId, owners)
    return owners
  }
  const resolve = (run: RunRecord): readonly RunOwner[] | undefined => {
    // Another thread's run started or told something here: no work of this thread's.
    if (run.threadId !== threadId) return []
    if (started(run).length) return named(run)
    const { continuationOf, noticeRuns } = run.outcome ?? {}
    const causes = continuationOf ? [continuationOf] : noticeRuns ?? (run.source === 'wake' ? engine.wakeCauses(run.runId) : [])
    if (!causes.length) return CAUSED_SOURCES.has(run.source) ? undefined : named(run)
    const from = causes.map(ownersOf)
    return from.includes(undefined) ? undefined : distinct([...from.flatMap((owners) => owners!), ...named(run)])
  }
  return { owners: ownersOf, named }
}

/**
 * A thread's standing as a job state: it works (its run, a queued message or its subagents go on, or a usage limit
 * resumes it by itself), it waits for a person (a question or approval, or a pause only a person ends), or its turn
 * ended. Undefined while it never ran: the message the bot sent has not started a turn yet, so nothing changes.
 */
export function jobStateOf(status: JobThreadView['status']): BotJobState | undefined {
  switch (status) {
    case 'gone': return 'gone'
    case 'needs_input':
    case 'on_hold': return 'needs_input'
    case 'running':
    case 'queued':
    case 'paused':
    case 'subagents': return 'running'
    case 'done': return 'done'
    case 'failed': return 'failed'
    case 'stopped': return 'stopped'
    default: return undefined
  }
}

/** How a thread that stands as `seen` reads in its bot's lists (`WorkStanding`): each standing by its own name, which `jobStateOf` rolls up. */
export function standingOf(seen: Pick<JobThreadView, 'status' | 'pause'>): WorkStanding {
  switch (seen.status) {
    case 'running': return { is: 'working' }
    case 'queued': return { is: 'queued' }
    case 'subagents': return { is: 'subagents' }
    case 'needs_input': return { is: 'waits' }
    case 'paused': return { is: 'paused', byItself: true, ...seen.pause }
    case 'on_hold': return { is: 'paused', byItself: false, ...seen.pause }
    default: return { is: 'not_running' }
  }
}

/**
 * What a job does when its thread stands as `next`: nothing (the same state, or not started), a quiet move back to
 * working (a person answered), or a move with a notice to the bot (it waits for a person, or it ended).
 */
export function jobStep(job: Pick<BotJob, 'state'>, next: BotJobState | undefined): { state: BotJobState; notice: boolean } | undefined {
  if (!next || next === job.state) return undefined
  return { state: next, notice: next !== 'running' }
}

/**
 * The line a job keeps once its thread ended as `seen` says (`BotJob.line`): why its run never started when its worktree
 * could not be set up (Mousse's plain reason, never Git's output), else the first line of its answer (`resultLine`), else
 * why it stopped (`stoppedBy`), so the ledger never leaves "stopped" to be read as the owner's Stop.
 */
export function endedLine(seen: Pick<JobThreadView, 'result' | 'setupFailure' | 'stoppedBy'>): string | undefined {
  if (seen.setupFailure?.reason.trim()) return jobLine(seen.setupFailure.reason)
  const answer = resultLine(seen.result)
  if (answer || !seen.stoppedBy) return answer
  const why = jobStopWords(seen.stoppedBy)
  return jobLine(`Stopped: ${why}.`)
}

/** A line that only lays the answer out: a heading, a rule, or a code fence. */
const LAYOUT_LINE = /^(?:#{1,6}(?:\s|$)|([-*_=])(?:\s*\1){2,}$|```|~~~)/

/** A heading's own words, without its marks; empty for a line that is no heading. */
function headingWords(line: string): string {
  return /^#{1,6}(?:\s|$)/.test(line) ? line.replace(/^#{1,6}/, '').replace(/\s#+$/, '').trim() : ''
}

/**
 * The one-line result of a thread's answer: its first line that says something, past blank lines and layout (a
 * heading, a rule, a code fence); a heading's own words when the answer has nothing else. None when it is layout only
 * (rules, empty fences, bare heading marks): a ledger line is never a delimiter.
 */
export function resultLine(result: string | undefined): string | undefined {
  const lines = (result ?? '').split(/\r?\n/).map((text) => text.trim()).filter(Boolean)
  const line = lines.find((text) => !LAYOUT_LINE.test(text)) ?? lines.map(headingWords).find((words) => words && !LAYOUT_LINE.test(words))
  return line ? jobLine(line) : undefined
}

/** A reply a reader reads: the assistant's own words, not a tool row, a progress note or a hidden row. */
function isReply(message: ChatMessage): boolean {
  return message.role === 'assistant' && (!message.kind || message.kind === 'message') && !message.hidden && typeof message.content === 'string' && message.content.trim().length > 0
}

/**
 * The reply run `runId` ended on, found by the run's own id in a thread's transcript (`messages`), never by its text:
 * the reply that carries the run's id (`turnId`, set on a turn's final reply), else the last reply between the message
 * that opened the run (it carries the id too) and the next run's first message. A run that wrote no reply, or left no
 * message of its own, has none: an earlier turn's reply is never its.
 */
export function runReplyOf(messages: readonly ChatMessage[], runId: string): ChatMessage | undefined {
  let opened = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.turnId !== runId) continue
    if (isReply(message)) return message
    opened = index
  }
  if (opened === -1) return undefined
  let last: ChatMessage | undefined
  for (let index = opened + 1; index < messages.length; index += 1) {
    const message = messages[index]!
    if (message.turnId !== undefined && message.turnId !== runId) break
    if (isReply(message)) last = message
  }
  return last
}

/**
 * A job thread's answer for run `runId` (`JobThreadView.result`): the reply the run ended on (`runReplyOf`), so a
 * progress message earlier in the turn never stands for it, as a model reads it (`modelFacingReplyText`: applet fences
 * cut, each published applet named by its reference line, never its source). A run with no reply of its own has what
 * it kept (`recorded`, already read that way), or nothing.
 */
export function jobResultOf(recorded: string | undefined, messages: readonly ChatMessage[], runId: string): string | undefined {
  const reply = runReplyOf(messages, runId)
  const text = reply ? modelFacingReplyText(reply).trim() : ''
  return text || (recorded?.trim() ? recorded : undefined)
}

/**
 * Who asked for a job handed off by turn `row`, and what they asked, one line: the owner's words (their message, or the
 * one the work answers), a schedule's or another bot's, or the bot's own (a wake, a question's default, a notice).
 * `ownerText`: the owner's words the turn answers, when it has them; `sent`: what the bot sent the thread. An owner's
 * job is named by `sent`, the part of their words this thread was handed (one message may ask for several things), and
 * by their whole message only when the thread was handed nothing.
 */
export function jobAskerOf(row: Pick<BotActivationRow, 'lane' | 'idempotencyKey' | 'trigger'>, ownerText: string | undefined, sent: string): { askedBy: BotJobAsker; request: string } {
  const trigger = row.trigger
  const own = (text: string | undefined) => jobLine(text?.trim() ? text : sent)
  if (trigger.kind === 'schedule') return { askedBy: 'schedule', request: own(trigger.input) }
  if (trigger.kind === 'manual' && trigger.fromBot) return { askedBy: 'bot', request: own(trigger.input) }
  // A message may ask for several things, on several lines or in one short one: the part this thread was handed says
  // which one its job is. Handed nothing to name, the job is the whole message, cut to the line.
  if (ownerText?.trim()) return { askedBy: 'owner', request: jobLine(sent.trim() ? sent : ownerText) }
  if (trigger.kind === 'work') return { askedBy: trigger.replyTo ? 'owner' : 'self', request: own(trigger.title) }
  return { askedBy: row.lane === 'chat' && /^(chat|answer):/.test(row.idempotencyKey) ? 'owner' : 'self', request: own(undefined) }
}
