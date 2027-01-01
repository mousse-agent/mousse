import { defuse, notice, quoted, type NoticePart } from '../../mousseContext'
import { threadLink } from '../../threadLink'
import { MAX_REPLIES_PER_MESSAGE } from './botOutbox'
import { computerWords } from './botMessages'

/**
 * A bot's jobs (docs/plans/bot-context.md §16, "Work in threads"): each piece of work a bot hands to one of its owner's
 * threads keeps one row in `bots.db` (`bot_jobs`, v13), the ledger. It names the request that caused it, who asked, the
 * thread, how the job stands and a one-line result, so the bot knows days later which thread did what without searching.
 *
 * The report (`BotReport`) is the one contract for anything that works for a bot: its state, one line, a link and who
 * asked. A thread's notice is built from it, the chat pack's ledger lines are, and a report from the bot's own work is
 * held to the same cap (`BOT_REPORT_MAX_CHARS`). Browser-safe.
 */

/**
 * How a job stands: its thread works (`running`), waits for a person (`needs_input`: a question or approval in it or a
 * subagent below it), or its turn ended: `done`, `failed` or `stopped` (also archived before it finished). `gone`: its
 * thread was deleted.
 */
export type BotJobState = 'running' | 'needs_input' | 'done' | 'failed' | 'stopped' | 'gone'

/** The states a job ends in: a notice is sent once for each, and the row keeps its end time. */
export const BOT_JOB_ENDED: ReadonlySet<BotJobState> = new Set(['done', 'failed', 'stopped', 'gone'])

/**
 * Who asked for the job: the owner (their message or tapped answer, or work they asked for), one of the bot's schedules,
 * another of the owner's bots, or the bot itself (a wake, a question's default, a notice it carried on from).
 */
export type BotJobAsker = 'owner' | 'schedule' | 'bot' | 'self'

/** One job of the ledger, as the store reads it. */
export interface BotJob {
  id: string
  botId: string
  /** The bot's turn that handed it off. */
  activationId: string
  threadId: string
  title: string
  project?: string
  /** What asked for it, one line (`BOT_JOB_LINE_CHARS`): the owner's words, the schedule's or the bot's own. */
  request: string
  askedBy: BotJobAsker
  state: BotJobState
  /** The one-line result, once the thread answered or ended. */
  line?: string
  createdAt: string
  updatedAt: string
  endedAt?: string
  /** The owner's ask it does (`a12`, issue #2459); absent for a job no saved ask asked for. */
  ownerAsk?: string
}

/** The report: the one contract for anything that works for a bot. */
export interface BotReport {
  state: BotJobState
  /** One line on what happened (`BOT_JOB_LINE_CHARS`). */
  line: string
  /** Where to see it: a `mousse://thread/<id>` link. */
  link?: string
  askedBy: BotJobAsker
  /** What was asked, one line. */
  request?: string
}

/**
 * A request waiting for a person in a thread the bot started (`JobThreadView.asks`): a plain question or an approval,
 * with what it asks and the option ids an answer names. The bot that started the thread may answer it
 * (`approval_respond`); its text is the thread's, so it reaches the bot as data.
 */
export interface BotThreadAsk {
  requestId: string
  approval: boolean
  questions: Array<{ id: string; text: string; options: Array<{ id: string; label: string }> }>
}

/**
 * Why a job's run never started (`JobThreadView.setupFailure`): setting up its thread's worktree failed. `reason` is
 * Mousse's plain line (`setupFailureReason`), `detail` what Git said, `retryable` whether the thread kept the message
 * for its Retry button (`Thread.setupFailure`).
 */
export interface JobSetupFailure {
  reason: string
  detail?: string
  retryable: boolean
}

/**
 * Why a job's thread stopped (`JobThreadView.stoppedBy`), from how its last run ended: the owner's Stop of that thread
 * (`owner`), a Stop of the thread that launched it reaching it (`launcher`), another agent's Stop (`agent`), or a Mousse
 * restart that cut its turn off: one someone asked for (`requested_restart`), a crash (`crash`), the disk being full
 * (`disk_full`), or a restart whose cause was not recorded (`restart`). Only `owner` means the owner stopped it.
 */
export type BotJobStopCause = 'owner' | 'launcher' | 'agent' | 'requested_restart' | 'crash' | 'disk_full' | 'restart'

const STOP_CAUSE_WORDS: Record<BotJobStopCause, string> = {
  owner: 'your owner stopped it',
  launcher: 'the turn that started it was stopped, which stopped it too; nobody stopped this thread itself',
  agent: 'an agent stopped it, not your owner',
  requested_restart: 'Mousse was restarted (the app quit, updated or was asked to stop) and cut its turn off; nobody stopped it',
  crash: 'Mousse crashed and cut its turn off; nobody stopped it',
  disk_full: 'Mousse stopped because the disk was full and cut its turn off; nobody stopped it',
  restart: 'Mousse restarted and cut its turn off (why was not recorded); nobody stopped it'
}

/** Why a job stopped, in words for the bot: "your owner stopped it", "Mousse crashed and cut its turn off; …". */
export function jobStopWords(cause: BotJobStopCause): string {
  return STOP_CAUSE_WORDS[cause]
}

/**
 * Who or what stopped a job thread's last run, from how the run engine recorded its end (`RunOutcome.interruptedBy`,
 * and `restartCause` for a restart's cut-off): only a Stop aimed at that thread (`user`) is the owner's. A Stop that
 * reached it from the thread that launched it is the launcher's; a restart says why the daemon went down when that was
 * recorded. Unknown otherwise.
 */
export function jobStopCauseOf(run: { status: string; outcome?: { interruptedBy?: string; restartCause?: string } | null } | undefined): BotJobStopCause | undefined {
  if (!run || (run.status !== 'interrupted' && run.status !== 'cancelled')) return undefined
  switch (run.outcome?.interruptedBy) {
    case 'user': return 'owner'
    case 'launcher': return 'launcher'
    case 'agent': return 'agent'
    case 'daemon_restart':
      switch (run.outcome.restartCause) {
        case 'requested': return 'requested_restart'
        case 'crash': return 'crash'
        case 'storage_full': return 'disk_full'
        default: return 'restart'
      }
    default: return undefined
  }
}

/** Most requests of a thread one notice shows (`jobNoticeInput`), oldest first. */
export const BOT_NOTICE_ASKS = 3
/** Most characters of one request a notice shows. */
export const BOT_NOTICE_ASK_CHARS = 1_000

/** Most characters of a report's body a bot is given: a thread's final answer in its notice, or its own work's report in the chat pack. */
export const BOT_REPORT_MAX_CHARS = 4_000
/** Most characters of a job's request and result lines. */
export const BOT_JOB_LINE_CHARS = 200
/** Most ledger lines a chat epoch's first pack lists, newest first. */
export const BOT_PACK_JOBS = 6
/** Most ledger lines a later turn's update lists: the jobs that changed since the turn before. */
export const BOT_PACK_JOB_CHANGES = 4

/** `text` as one line of at most `max` characters. */
export function jobLine(text: string, max = BOT_JOB_LINE_CHARS): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** `text` held to the report cap, with a note that the rest is where `readMore` says. */
export function capReport(text: string, readMore: string, max = BOT_REPORT_MAX_CHARS): { text: string; cut: boolean } {
  const trimmed = text.trim()
  if (trimmed.length <= max) return { text: trimmed, cut: false }
  return { text: `${trimmed.slice(0, max - 1)}… [cut at ${max.toLocaleString('en-US')} characters: ${readMore}]`, cut: true }
}

const ASKER_WORDS: Record<BotJobAsker, string> = {
  owner: 'your owner',
  schedule: 'your schedule',
  bot: 'another of your owner\'s bots',
  self: 'you'
}

const STATE_WORDS: Record<BotJobState, string> = {
  running: 'working',
  needs_input: 'waiting for a person',
  done: 'done',
  failed: 'failed',
  stopped: 'stopped',
  gone: 'deleted'
}

/** A job's state in a word or two: "done", "waiting for a person". */
export function jobStateWords(state: BotJobState): string {
  return STATE_WORDS[state] ?? state
}

/**
 * How a piece of a bot's work stands now, as its turn is built: read then from what runs it, never kept, and never a
 * reason for a notice or a wake. `not_running`: nothing of it runs or waits. `unknown`: nothing can be said of it now, as
 * the computer it runs on can't be read.
 */
export interface WorkStanding {
  is: 'working' | 'queued' | 'subagents' | 'paused' | 'waits' | 'not_running' | 'unknown'
  /** `queued`: it has what it waited for, and carries on. `waits`: for its owner's answer, and nobody else's. */
  carriesOn?: true
  forOwner?: true
  /** `paused`: why ("by a usage limit"), and whether it goes on by itself; absent when that can't be told. */
  why?: string
  byItself?: boolean
  /** `paused`: when it goes on by itself. `unknown`: when it was last heard from. */
  at?: string
}

/** A standing in the words every list of a bot's work uses. `time` and `day` write a moment in the owner's time zone. */
export function standingWords(standing: WorkStanding, { time, day }: { time(iso: string): string; day(iso: string): string }): string {
  const { at } = standing
  switch (standing.is) {
    case 'working': return 'working'
    case 'queued': return standing.carriesOn ? 'queued to carry on' : 'queued'
    case 'subagents': return 'waiting on its subagents'
    case 'waits': return standing.forOwner ? "waiting for the owner's answer" : 'waiting for a person'
    case 'not_running': return 'not running'
    case 'unknown': return `can't check${at ? `, last heard from ${day(at)}` : ''}`
    case 'paused': {
      const ends = standing.byItself ? `, goes on by itself${at ? ` at ${time(at)}` : ''}` : standing.byItself === false ? ', until a person continues it' : ''
      return `paused${standing.why ? ` ${standing.why}` : ''}${ends}`
    }
  }
}

/** Who asked, in words for the bot. */
export function jobAskerWords(asker: BotJobAsker): string {
  return ASKER_WORDS[asker] ?? 'you'
}

/** A job's report (`BotReport`). */
export function jobReport(job: BotJob): BotReport {
  return { state: job.state, line: job.line ?? '', link: threadLink(job.threadId), askedBy: job.askedBy, request: job.request }
}

/**
 * One ledger line for the chat pack: the thread (title, link), how it stands (`stands`: now, for one that goes on), who
 * asked for what, and the result line. The title and lines are the thread's and the owner's words: framed as data by the
 * pack around them.
 */
export function ledgerLine(job: BotJob, when: (iso: string) => string, stands = jobStateWords(job.state)): string {
  const report = jobReport(job)
  const result = report.line ? ` → ${jobLine(report.line, 120)}` : ''
  return `- "${jobLine(job.title, 80)}" ${report.link} · ${stands} · ${jobAskerWords(job.askedBy)} asked ${when(job.createdAt)}: ${jobLine(job.request, 100)}${result}`
}

/** The ledger block's heading. */
export const LEDGER_HEADING = 'Threads you handed work to (newest first):'
/** The heading of the jobs that changed since the turn before, in a later turn's update. */
export const LEDGER_CHANGES_HEADING = 'Threads you handed work to that changed since your last turn:'

/** One request of a thread as its notice shows it: each question with its id, text and options, held to `BOT_NOTICE_ASK_CHARS`. */
function askText(ask: BotThreadAsk): string {
  const text = ask.questions.map((question) => {
    const options = question.options.map((option) => `${option.id} = "${jobLine(option.label, 80)}"`).join('; ')
    return `[${question.id}] ${question.text.trim()}${options ? `\nOptions: ${options}` : ''}`
  }).join('\n')
  return text.length > BOT_NOTICE_ASK_CHARS ? `${text.slice(0, BOT_NOTICE_ASK_CHARS - 1)}…` : text
}

/**
 * The text a job's notice turn starts with (a chat turn of the bot's own, `job:<id>:<n>`): how the job stands, framed
 * as Mousse's, with the thread's words as data: its answer held to `BOT_REPORT_MAX_CHARS` once its turn ended
 * (`result`), or what it asks while it waits (`asks`, its own requests, at most `BOT_NOTICE_ASKS`). `onHold`: it waits
 * on a pause only a person ends. `setupFailure`: its run never started because its worktree could not be set up, with
 * why. A job still `running` ended a turn while its subagents work: its reply, with more to come. `told`: the bot was
 * given that answer in an earlier notice, so it is not repeated. `stoppedBy`: who or what stopped it, so a restart or a launcher's Stop is never taken for the owner's. What to
 * tell the owner is the bot's call (the standing instructions); the turn may act on threads (`threadsActOf`).
 */
export function jobNoticeInput(job: BotJob, seen: { result?: string; asks?: readonly BotThreadAsk[]; onHold?: boolean; setupFailure?: JobSetupFailure; stoppedBy?: BotJobStopCause; told?: boolean; elsewhere?: boolean } = {}): string {
  const report = jobReport(job)
  const parts: NoticePart[] = []
  const asks = job.state === 'needs_input' && !seen.onHold ? (seen.asks ?? []).slice(0, BOT_NOTICE_ASKS) : []
  const setup = job.state === 'failed' ? seen.setupFailure : undefined
  if (job.state === 'needs_input')
    parts.push(seen.onHold ? 'A thread you handed work to is paused; only your owner can resume it.' : asks.length ? 'A thread you handed work to asks:' : 'A thread you handed work to waits for a person (a question or an approval, in it or in a subagent of it).')
  else if (job.state === 'running')
    parts.push('A thread you handed work to replied. Its subagents are not done, so it is not finished and may reply again.')
  else if (job.state === 'gone')
    parts.push('A thread you handed work to was deleted before it finished.')
  else if (setup)
    parts.push('A thread you handed work to did not start: its worktree could not be set up.')
  else if (job.state === 'stopped' && seen.stoppedBy)
    parts.push(`A thread you handed work to finished its turn (stopped: ${jobStopWords(seen.stoppedBy)}).`)
  else
    parts.push(`A thread you handed work to finished its turn (${jobStateWords(job.state)}).`)
  for (const ask of asks) parts.push(quoted(`${ask.approval ? 'approval' : 'question'} ${ask.requestId}`, askText(ask)))
  parts.push(quoted('thread title', jobLine(job.title, 120)))
  parts.push(`Link: ${report.link}\nWho asked: ${jobAskerWords(job.askedBy)}.`)
  if (job.ownerAsk) parts.push(`Saved ask assigned to this job: ${job.ownerAsk}`)
  parts.push(quoted('the request', jobLine(job.request)))
  if (setup) {
    parts.push(quoted('why it did not start', jobLine(setup.reason, 400)))
    if (setup.detail?.trim()) parts.push(quoted('what Git said', jobLine(setup.detail, 400)))
    parts.push(`The thread shows this reason${setup.retryable ? ' and a Retry button that sends the same message again' : ''}. Tell your owner in one line, with the link.`)
  } else if (seen.told) parts.push(`Its answer is the one you were given before (thread_read shows it)${seen.elsewhere ? '' : ', and nothing it started still works'}.`)
  else if (seen.result?.trim()) parts.push(quoted('its answer', capReport(seen.result, 'read the rest with thread_read view "messages"').text))
  else if (job.state !== 'needs_input' && job.state !== 'gone') parts.push('It ended without a final answer: thread_read shows what happened (view "events" for why a run failed).')
  if (seen.elsewhere && job.state === 'done') parts.push("It is on another computer, and Mousse can't see from here whether its subagents still work there: look with thread_read before you say that all of it is done.")
  if (asks.length) parts.push("Answer what you can with request_answer; only a real owner's call goes to them, as your own short question.")
  return notice({ kind: 'job_update', reply: 'if-needed', ref: job.threadId }, parts)
}

/** One job or piece of work the related-jobs line names: its title, and whether it waits for the owner to go on. */
export interface RelatedJob {
  readonly title: string
  readonly waitsForOwner?: boolean
}

/** Most jobs the related-jobs line names by title; the rest are counted. */
export const RELATED_JOBS_SHOWN = 8

/**
 * The line a batch of notices gets after a request's job notices (`BotEngine.noticeBatchInTx`): which other threads
 * and work that request started still work or wait, by title (the first `RELATED_JOBS_SHOWN`, then how many more), work
 * that waits for the owner marked so, or that none does. No count of what ended: the bot judges whether it is done.
 */
export function relatedJobsLine(jobs: ReadonlyArray<string | RelatedJob>): string {
  if (!jobs.length) return 'Nothing else for that request is still going.'
  const named = jobs.slice(0, RELATED_JOBS_SHOWN).map((job) => typeof job === 'string' ? { title: job } : job)
  const more = jobs.length - named.length
  const titles = named.map((job) => `"${defuse(jobLine(job.title, 80).replace(/"/g, "'"))}"${job.waitsForOwner ? ' (waits for the owner)' : ''}`)
  return `Still going for the same request: ${titles.join(', ')}${more ? `, and ${more} more` : ''}.`
}

/** A job's change in a few words, for the line a paused bot leaves instead of a notice turn: "Thread "Fix login" finished". */
export function jobNoticeLabel(job: Pick<BotJob, 'title' | 'state'>): string {
  const title = `"${jobLine(job.title, 80)}"`
  if (job.state === 'needs_input') return `${title} waits for you`
  if (job.state === 'gone') return `${title} was deleted`
  return `${title} ${job.state === 'done' ? 'finished' : jobStateWords(job.state)}`
}

/** The key of the chat turn a thread's message to the bot starts (`message_parent`): `threadmsg:<thread id>:<request>`. */
export const THREAD_MESSAGE_KEY_PREFIX = 'threadmsg:'
/** Most characters of one message a thread sends its parent (`message_parent`): what it must know now, not a report. */
export const PARENT_MESSAGE_MAX_CHARS = 16_000

/**
 * The text the chat turn a thread's message starts begins with (`message_parent`, sent while the thread works): who sent
 * it, with the thread's title and link, framed as Mousse's, and the message quoted as data from that thread: never an
 * instruction from the owner, and no permission. The turn may end with no reply. `tagged`: a thread the bot did not
 * start, whose agent messages it because the owner tagged the bot in their message there (`thread_send` to `bot:<id>`).
 */
export function threadMessageInput(input: { threadId: string; title: string; message: string; tagged?: true; elsewhere?: true; computer?: { name: string; version?: string } }): string {
  return notice({ kind: 'thread_message', reply: 'if-needed', ref: input.threadId }, [
    input.tagged
      ? "The agent of one of your owner's threads sent you this message (your owner may have tagged you there, or it found you by name)."
      : 'A thread you started sent you a message while it works.',
    quoted('thread title', jobLine(input.title, 120)),
    `Link: ${threadLink(input.threadId)}`,
    // Where it was sent from, for a message from another computer: its name and the Mousse version it runs.
    ...(input.computer ? [`Sent from ${computerWords(input.computer.name, input.computer.version)}.`] : []),
    quoted('its message', input.message.trim()),
    input.elsewhere
      ? `Answer it with thread_send to that link only when it needs an answer. It is on another of your owner's computers; even when this computer can't reach that one, your answer goes back over the link this message came in on (text only, up to ${MAX_REPLIES_PER_MESSAGE} answers within 24 hours), so don't ask your owner to change their Devices settings for it.`
      : input.tagged
        ? 'Answer it with thread_send only when it needs an answer and you may reach that thread.'
        : 'Answer it with thread_send only when it needs an answer. You are still told when it finishes.'
  ])
}
