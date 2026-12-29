import { notice, quoted, type NoticePart } from '../../mousseContext'

/**
 * A bot's wakes: follow-ups it sets for itself in its own chat ("at 14:30", "in 20 minutes", "when that thread finishes",
 * "when PR #12 merges"). A wake is the third kind of bot reminder (`bot_reminders`, v9): where a reminder says a line or
 * starts work, a wake starts a chat turn of the bot's own, which no person started. One that waits on an event ends by a
 * time: if the event never comes (the pull request is closed, the thread is archived or deleted, the time passes), the
 * bot still wakes, once, and is told why. Browser-safe.
 */

/**
 * What a wake waits for, besides a time: a thread's run finishing, the thread being done or archived, a pull request
 * merging, or a background command the bot started (`watch_start`) ending, printing a line that matches, or reaching its time limit.
 */
export type BotWakeEvent =
  /**
   * `on`: what it waits for (`ThreadWakeOn`); absent is `turn`, as older wakes are kept. `runId`, for `turn` only: the
   * run that worked when the wake was set, whose end it waits for (absent on older wakes: any run's end).
   */
  | { kind: 'thread'; threadId: string; title?: string; runId?: string; on?: ThreadWakeOn }
  | { kind: 'pr'; repo: string; number: number; on?: PullRequestWakeOn; reviewAfter?: { at: string | null; ids: string[] } }
  /**
   * `held`: Mousse's runner keeps it for the owner's card because the sandbox can't start, so it has not started.
   * `allowed`: the owner let it run outside the sandbox from that card, once or from now on, and it started at `startedAt`.
   * `resultMessageId`: the reply that shows its result, separate from a reminder's own report.
   */
  | { kind: 'watcher'; title: string; command: string; startedBy?: string; resultMessageId?: string; match?: string; minutes: number; held?: true; allowed?: 'once' | 'kept' | 'kept_direct'; startedAt?: string }

/** What a wake on a pull request waits for (`on`); merged when left out. */
export const PR_WAKE_ON = ['merged', 'checks', 'review'] as const
export type PullRequestWakeOn = (typeof PR_WAKE_ON)[number]
/**
 * What a wake on a thread waits for (`on`): `turn`, the end of the run that works when it is set; `settled`, the thread
 * done, nothing of it busy by the rule a subagent's result waits on (`childBusy`), no wake-up of its own to come and no
 * pull request its agent watches, or archived; `archived`, the thread archived. The tools take `settled` when left out; a
 * kept event without `on` is `turn`.
 */
export const THREAD_WAKE_ON = ['turn', 'settled', 'archived'] as const
export type ThreadWakeOn = (typeof THREAD_WAKE_ON)[number]

/** Whether `on`, as a tool was given it, fits a wake on a pull request (`pr`) or a thread (`thread`); none fits a time. */
export function wakeOnFits(on: unknown, target: 'pr' | 'thread' | 'time'): boolean {
  if (on === undefined) return true
  if (target === 'pr') return (PR_WAKE_ON as readonly unknown[]).includes(on)
  if (target === 'thread') return (THREAD_WAKE_ON as readonly unknown[]).includes(on)
  return false
}

/** The refusal for an `on` that doesn't fit (`wakeOnFits`). */
export const WAKE_ON_PROBLEM = 'on goes with pr (merged, checks or review) or with thread (settled, turn or archived).'

/** The `on` parameter of the wake tools, said once for the thread's and the bot's. */
export const WAKE_ON_DESCRIPTION = 'With pr: merged (default), reported checks settled (including approval waits), or review: a new submitted review or new/edited PR comment from others beyond what was seen when this wake was set. With thread: settled (default), when it is done: no turn running or queued, and nothing it started still running (subagents, monitors, background commands, wake-ups, pull request watches, notices still to read), or it is archived; turn, when the turn running now ends, though it may carry on later; archived, when it is archived.'

export const MAX_WATCHER_COMMAND_CHARS = 2_000
export const WATCHER_TAIL_CHARS = 1_500

/** What happened: the event, with its fixed fields, or why it ended without it. */
export type BotWakeFired =
  /**
   * `archived`: the thread was archived (a wake on `archived` or `settled`); `status` is then `archived`. `settled`: it is
   * done (a wake on `settled`), `status` its last run's.
   */
  | { kind: 'thread'; threadId: string; status: string; title?: string; archived?: true; settled?: true }
  | { kind: 'pr'; repo: string; number: number; state: 'merged'; title?: string }
  | { kind: 'pr'; repo: string; number: number; state: 'checks'; passed: number; failed: number; failedNames: string[]; waiting?: number; waitingNames?: string[]; headSha?: string; title?: string }
  | { kind: 'pr'; repo: string; number: number; state: 'review'; reviewState: 'approved' | 'changes_requested' | 'commented'; reviewer: string; edited?: boolean; comment?: boolean; title?: string }
  /**
   * A watcher: it exited (with its code), printed a matching line, reached its time limit, or was stopped because its
   * sandbox setting got stricter (`revoked`); the end of its output. `uncertain`: its output read as the sandbox failing
   * to start, but the command may have printed the same words and run.
   */
  | { kind: 'watcher'; title: string; how: 'exit' | 'match' | 'time_limit' | 'failed' | 'revoked'; exitCode?: number | null; line?: string; message?: string; tail: string; uncertain?: true }
  | { kind: 'ended'; reason: BotWakeEndReason }

/**
 * Why a wake that waited on an event woke without it. `held_*`: a background command Mousse's runner kept for the owner's
 * card was dropped before it ran (`BotWakeEvent` watcher's `held`).
 */
export type BotWakeEndReason = 'expired' | 'expired_unread' | 'pr_closed' | 'pr_merged' | 'thread_archived' | 'thread_deleted' | 'unreachable' | 'restart'
  | 'held_changed' | 'held_expired' | 'held_restart' | 'held_paused' | 'held_unpermitted' | 'held_failed'

/** How long a wake on an event waits for it unless the caller says otherwise. */
export const DEFAULT_EVENT_WAKE_HOURS = 24
/** Most characters of the brief a bot writes for its wake. */
export const MAX_WAKE_BRIEF_CHARS = 2_000

/** A valid event deadline, including the 24-hour default. */
export function wakeDeadline(now: number, hours = DEFAULT_EVENT_WAKE_HOURS): string | undefined {
  const due = new Date(now + hours * 60 * 60_000)
  if (hours > 0 && Number.isFinite(due.getTime())) return due.toISOString()
  return undefined
}

/**
 * The id of the quiet line older versions posted in the chat for a wake-up or a thread's notice (`bm_wake_<wakeId>`,
 * `bm_wake_job_…`). Only a thread's message still writes one, for its flood guard; the chat shows none of them
 * (`BotStore`'s `SHOWN_MESSAGE`).
 */
export const WAKE_LINE_PREFIX = 'bm_wake_'

/** How a watcher ended, in words: "exited with code 0", "printed a line that matched", "reached its time limit". */
export function watcherHow(fired: Extract<BotWakeFired, { kind: 'watcher' }>): string {
  if (fired.how === 'match') return 'printed a line that matched'
  if (fired.how === 'time_limit') return 'reached its time limit and was stopped'
  if (fired.how === 'failed') return `could not run${fired.message ? `: ${fired.message}` : ''}`
  if (fired.how === 'revoked') return 'was stopped by a sandbox change'
  return fired.exitCode === null || fired.exitCode === undefined ? 'ended' : `exited with code ${fired.exitCode}`
}

/**
 * What makes two pending wakes duplicates: the brief and the time or event they wait for. For an event, compare the
 * requested wait duration so a retry a little later still matches the first request.
 */
export function pendingWakeKey(brief: string, event: BotWakeEvent | null, dueAt: string, setAt: string): string {
  const words = brief.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (!event) return JSON.stringify([words, 'time', dueAt])
  const waitMs = Date.parse(dueAt) - Date.parse(setAt)
  switch (event.kind) {
    // Wakes on the same thread's turn, its being done and its archive are different wakes.
    case 'thread': return JSON.stringify([words, event.kind, event.threadId, event.runId, waitMs, ...(event.on && event.on !== 'turn' ? [event.on] : [])])
    case 'pr': return JSON.stringify([words, event.kind, event.repo.toLowerCase(), event.number, event.on ?? 'merged', waitMs])
    case 'watcher': return JSON.stringify([words, event.kind, event.command, event.match, event.minutes])
  }
}

/** "owner/repo", as a pull request's repository is named. */
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * A pull request as a bot names it: "owner/repo#12", a GitHub pull request URL, or `{ repo, number }`. Undefined when it
 * is none of these.
 */
export function pullRequestOf(given: unknown): { repo: string; number: number } | undefined {
  if (given && typeof given === 'object' && !Array.isArray(given)) {
    const { repo, number } = given as { repo?: unknown; number?: unknown }
    if (typeof repo === 'string' && REPO.test(repo.trim()) && typeof number === 'number' && Number.isInteger(number) && number > 0) return { repo: repo.trim(), number }
    if (typeof repo === 'string' && number === undefined) return pullRequestOf(repo)
    return undefined
  }
  if (typeof given !== 'string') return undefined
  const text = given.trim()
  const url = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(text)
  if (url) return { repo: url[1]!, number: Number(url[2]) }
  const short = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(text)
  if (short) return { repo: short[1]!, number: Number(short[2]) }
  return undefined
}

/** "when PR #12 merges", "when Fix login finishes": what a wake waits for, for its row in About → Runs and its list. */
export function wakeEventLabel(event: BotWakeEvent): string {
  if (event.kind === 'pr') return event.on === 'checks' ? `when ${event.repo}#${event.number}'s checks finish` : event.on === 'review' ? `when ${event.repo}#${event.number} is reviewed` : `when ${event.repo}#${event.number} merges`
  if (event.kind === 'watcher') return `when "${event.title}" ends`
  return `when ${event.title ? `"${event.title}"` : `thread ${event.threadId}`} ${event.on === 'archived' ? 'is archived' : event.on === 'settled' ? 'is done' : 'finishes'}`
}

const END_WORDS: Record<BotWakeEndReason, string> = {
  expired: 'it didn\'t happen in time',
  expired_unread: 'its time ran out, and the pull request couldn\'t be read then to check whether it happened',
  pr_merged: 'the pull request was merged',
  pr_closed: 'the pull request was closed without merging',
  thread_archived: 'the thread was archived',
  thread_deleted: 'the thread was deleted',
  unreachable: 'you can no longer see that thread',
  restart: 'Mousse restarted, which stopped your background command',
  held_changed: 'your command sandbox setting changed before it ran, so Mousse dropped it',
  held_expired: "your owner didn't allow it within a day, so it never ran",
  held_restart: 'Mousse restarted before it ran',
  held_paused: 'you were paused before it ran, so Mousse dropped it',
  held_unpermitted: 'you lost permission to run commands before it ran',
  held_failed: "Mousse couldn't start it after your owner allowed it"
}

/** A background command the owner let run outside the sandbox from its card (`BotWakeEvent` watcher's `allowed`). */
export const WATCHER_ALLOWED_WORDS: Readonly<Record<'once' | 'kept' | 'kept_direct', string>> = Object.freeze({
  once: 'Your owner chose "Allow once" to let this command run outside your command sandbox, this one time. That allows nothing else.',
  kept: 'Your owner chose "Keep allowing". That let this command run outside your command sandbox on this computer. Background commands here run the same way while the sandbox can\'t start for this same reason. Nothing else changed: your command sandbox is still on. Your instructions say what applies now.',
  kept_direct: 'Your owner chose "Keep allowing". That let this command use this computer\'s network; its files stayed limited to your folders. Background commands here run the same way while Mousse can\'t give the network your owner chose. Nothing else changed: your command sandbox is still on. Your instructions say what applies now.'
})

/** `watch_start` called again with the same clientRequestId: nothing new started (the `note` of its answer). */
export const WATCH_REQUEST_REPLAYED = "Nothing new started. This is the watcherId from your first call with this clientRequestId; that command may have ended since. Don't start it again."

/** `watch_start` called again with the same clientRequestId and another command. */
export const WATCH_REQUEST_OTHER_COMMAND = 'This clientRequestId already started another command, so nothing started. Give a new command a new clientRequestId.'

/** `watch_start` called again with the same clientRequestId as a command Mousse keeps for the owner's card. */
export const WATCH_REQUEST_HELD = "This command is already waiting on your owner's card from your first call, so nothing new was kept. Don't start it again or run it another way."

/** A background command the runner stopped because its sandbox setting got stricter while it ran (`revoked`). */
export const WATCHER_REVOKED_WORDS = "Your command sandbox setting got stricter while it ran, so Mousse stopped it. It may have done part of its work: check what it did before you run it again. Start it again only if it is still needed and your instructions show it is allowed; don't change the command to get around the setting. If it left something half done, tell your owner."

/** A sandboxed command whose output read as its sandbox failing to start, though the command may have run (`uncertain`). */
export const WATCHER_UNCERTAIN_WORDS = "Mousse read that output as your command sandbox failing to start, but a command can print the same words, so yours may have run. Mousse did not keep it for the card. Check what it did (its output with watch_list, the files it writes) before you start it again. If you still can't tell, leave it stopped and tell your owner you couldn't check whether it ran."

/** Why a wake ended without its event, in a few words. */
export function wakeEndWords(reason: BotWakeEndReason): string {
  return END_WORDS[reason] ?? 'it ended'
}

/** Bound outside names both when storing a completion and when reading older stored completions. */
export function wakeCheckNames(names: string[]): string[] {
  return names.slice(0, 20).map((name) => name.slice(0, 120))
}

/** What happened, in a few words for the quiet line above the bot's reply: "PR #12 merged", "Ended: …". */
export function wakeFiredLabel(fired: BotWakeFired | null): string {
  if (!fired) return 'Following up'
  if (fired.kind === 'pr') {
    const pr = `${fired.repo}#${fired.number}`
    if (fired.state === 'checks') {
      const outcomes = []
      if (fired.failed) outcomes.push(`${fired.failed} ${fired.failed === 1 ? 'check' : 'checks'} failed`)
      if (fired.waiting) outcomes.push(`${fired.waiting} ${fired.waiting === 1 ? 'check waits' : 'checks wait'} for approval`)
      return `Following up · ${pr} · ${outcomes.length ? outcomes.join(' · ') : 'checks passed'}`
    }
    if (fired.state === 'review') {
      if (fired.comment) return `Following up · ${pr} · ${fired.edited ? 'comment updated' : 'new comment'}`
      return `Following up · ${pr} · ${fired.edited ? 'review updated' : 'review'}: ${fired.reviewState.replace('_', ' ')}`
    }
    return `Following up · ${pr} merged`
  }
  if (fired.kind === 'thread') return `Following up · ${fired.title ? `"${fired.title}"` : 'thread'} ${fired.archived ? 'archived' : fired.settled ? 'done' : fired.status === 'completed' ? 'finished' : fired.status}`
  if (fired.kind === 'watcher') return `Following up · "${fired.title}" ${watcherHow(fired)}`
  return `Following up · ${wakeEndWords(fired.reason)}`
}

/** What a turn nobody started replies with when it has nothing for its owner: nothing is posted (`isSilentOutput`). */
export const SILENT_REPLY = '[SILENT]'

/** The marker anywhere in a reply, in any case, with the spaces around it. */
const SILENT_ANYWHERE = /[ \t]*\[silent\][ \t]*/gi

/** A few words beside the marker that tell the owner nothing ("Killed.", "Nothing new."): one short line, no link. */
const BRIEF_REPLY_CHARS = 40
const BRIEF_REPLY_WORDS = 3

/**
 * A reply read for the silent marker (`SILENT_REPLY`): its text without the marker wherever it stands, whether it had
 * one, and whether it is silent. A turn that may stay quiet is silent when it says only the marker, or the marker and a
 * brief line beside it; one that says more posts the rest. The marker itself never shows.
 */
export function readSilentReply(text: string): { text: string; marked: boolean; silent: boolean } {
  if (!/\[silent\]/i.test(text)) return { text, marked: false, silent: false }
  const rest = text.split(/\r?\n/)
    .map((line) => (/\[silent\]/i.test(line) ? line.replace(SILENT_ANYWHERE, ' ').trimEnd().replace(/^ (?=\S)/, '') : line))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim()
  const brief = !rest.includes('\n') && rest.length <= BRIEF_REPLY_CHARS && rest.split(/\s+/).filter(Boolean).length <= BRIEF_REPLY_WORDS && !/https?:\/\/|\]\(/.test(rest)
  return { text: rest, marked: true, silent: brief }
}

/** Whether a reply is the marker and nothing else. */
export function isOnlySilent(text: string | undefined): boolean {
  const read = readSilentReply(text ?? '')
  return read.marked && !read.text
}

/**
 * A reply as it is written, for the chat to show live: without the marker, and without its first characters at the end
 * (`[SIL`). A marked reply that will be silent (`readSilentReply`) shows nothing.
 */
export function liveSilentText(text: string): string {
  const read = readSilentReply(text)
  if (read.marked && read.silent) return ''
  const partial = read.text.match(/[ \t]*\[[a-z]{0,6}$/i)
  return partial && SILENT_REPLY.toLowerCase().startsWith(partial[0].trim().toLowerCase()) ? read.text.slice(0, partial.index) : read.text
}

/**
 * The text a wake's chat turn starts with: a `bot_wake` notice of what happened (its fixed fields), with outside text
 * (titles, check names, command output) quoted, then what the bot wrote for itself. Mousse's words, never the owner's;
 * it may end with no reply (`reply="if-needed"`, `SILENT_REPLY`), as the standing instructions say. `work`: a work
 * wait, which carries on its work instead. `late`: the time it was for, when it is said later (Mousse was off).
 */
export function wakeInput(input: { brief: string; setAt: string; event: BotWakeEvent | null; fired: BotWakeFired | null; late?: string; chain?: number; clock: (iso: string) => string; work?: boolean; wakeId?: string; thread?: boolean }): string {
  const parts: NoticePart[] = []
  const set = input.clock(input.setAt)
  const fired = input.fired
  const what = input.work ? 'A work wait' : 'A wake-up'
  if (!input.event) parts.push(`${what} you set at ${set} is due${input.late ? ` (it was for ${input.late})` : ''}.${input.work ? '' : ` ${input.thread ? 'The person' : 'Your owner'} did not write: you carry on by yourself.`}`)
  else if (fired?.kind === 'pr' && fired.state === 'checks') {
    parts.push(`${what} you set at ${set}: pull request ${fired.repo}#${fired.number}'s checks have settled. Passed: ${fired.passed}. Failed: ${fired.failed}. Waiting for approval: ${fired.waiting ?? 0}.`)
    if (fired.title) parts.push(quoted('pull request title', fired.title))
    if (fired.headSha) parts.push(quoted('head commit', fired.headSha.slice(0, 7)))
    const failedNames = wakeCheckNames(fired.failedNames), waitingNames = wakeCheckNames(fired.waitingNames ?? [])
    if (failedNames.length) parts.push(quoted('failed check names', failedNames.join('\n')))
    if (fired.failed > failedNames.length) parts.push(`Failed check names: and ${fired.failed - failedNames.length} more.`)
    if (waitingNames.length) parts.push(quoted('checks waiting for approval', waitingNames.join('\n')))
    if ((fired.waiting ?? 0) > waitingNames.length) parts.push(`Checks waiting for approval: and ${fired.waiting! - waitingNames.length} more.`)
  } else if (fired?.kind === 'pr' && fired.state === 'review') {
    if (fired.comment) {
      parts.push(`${what} you set at ${set}: pull request ${fired.repo}#${fired.number} has ${fired.edited ? 'an updated comment' : 'a new comment'}.`)
      if (fired.title) parts.push(quoted('pull request title', fired.title))
      parts.push(quoted('comment author', fired.reviewer))
    } else {
      parts.push(`${what} you set at ${set}: pull request ${fired.repo}#${fired.number} has ${fired.edited ? 'an updated review' : 'a new review'}. State: ${fired.reviewState.replace('_', ' ')}.`)
      if (fired.title) parts.push(quoted('pull request title', fired.title))
      parts.push(quoted('reviewer login', fired.reviewer))
    }
  } else if (fired?.kind === 'pr') {
    parts.push(`${what} you set at ${set}: pull request ${fired.repo}#${fired.number} merged.`)
    if (fired.title) parts.push(quoted('pull request title', fired.title))
  } else if (fired?.kind === 'thread') {
    parts.push(fired.archived ? `${what} you set at ${set}: thread ${fired.threadId} was archived.`
      : fired.settled ? `${what} you set at ${set}: thread ${fired.threadId} is done: its last turn ended (status: ${fired.status}) and nothing it started still runs or waits.`
      : `${what} you set at ${set}: thread ${fired.threadId} finished its turn (status: ${fired.status}).`)
    if (fired.title) parts.push(quoted('thread title', fired.title))
  } else if (fired?.kind === 'watcher') {
    const watcher = input.event.kind === 'watcher' ? input.event : undefined
    // Its title and command are the bot's own text: each in its own quoted part, never inside Mousse's sentence.
    parts.push(`Your background command, started at ${watcher?.startedAt ? input.clock(watcher.startedAt) : set}, ${watcherHow({ ...fired, message: undefined })}.`)
    parts.push(quoted('command title', fired.title))
    if (watcher) parts.push(quoted('command', watcher.command))
    if (watcher?.allowed) parts.push(WATCHER_ALLOWED_WORDS[watcher.allowed])
    if (fired.how === 'failed' && fired.message) parts.push(quoted('event reason', fired.message))
    if (fired.line !== undefined) parts.push(quoted('the line that matched', fired.line))
    const tail = fired.tail.trimEnd()
    parts.push(tail ? quoted('the end of its output', tail) : 'It printed nothing.')
    // The wake carries only the end; the rest stays readable for a while.
    if (tail && input.wakeId) parts.push(`To read more of its output, call watch_list with watcherId "${input.wakeId}".`)
    if (fired.how === 'revoked') parts.push(WATCHER_REVOKED_WORDS)
    if (fired.uncertain) parts.push(WATCHER_UNCERTAIN_WORDS)
  } else if (input.event.kind === 'watcher' && input.event.held) {
    // A command the runner kept for the owner's card, dropped before it ran: it never started.
    const reason = fired?.kind === 'ended' && fired.reason.startsWith('held_') ? fired.reason : 'held_expired'
    parts.push(`${what} you set at ${set} for a background command ended without it: ${wakeEndWords(reason)}.`)
    parts.push(quoted('command title', input.event.title))
    parts.push(quoted('command', input.event.command))
  } else {
    const reason = fired?.kind === 'ended' ? fired.reason : 'expired'
    const event = input.event.kind === 'thread' ? { ...input.event, title: undefined } : input.event
    parts.push(`${what} you set at ${set} ${wakeEventLabel(event)} ended without it: ${wakeEndWords(reason)}.`)
    if (input.event.kind === 'thread' && input.event.title) parts.push(quoted('thread title', input.event.title))
  }
  parts.push(`What you wrote for yourself: ${input.brief}`)
  if (input.work) return notice({ kind: 'work_wait' }, [...parts, 'Carry on with this work in this thread, then report as usual.'])
  // A thread's wake carries the thread on (`ThreadWakes`): a turn of its own, with no reply rule of a bot's chat.
  if (input.thread) return notice({ kind: 'thread_wake', ...(input.wakeId ? { ref: input.wakeId } : {}) }, parts)
  parts.push(`This is wake-up ${input.chain} in a row without your owner writing. You can act in this turn yourself.`)
  return notice({ kind: 'bot_wake', reply: 'if-needed', ...(input.wakeId ? { ref: input.wakeId } : {}) }, parts)
}
