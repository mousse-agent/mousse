import type { HandedFile } from './handedFiles'

/**
 * The Automations inbox: every run of every automation, with the report its agent gave (`run_report`), what the run
 * is doing apart from that report, the Needs you queue of unresolved items, Tuning notes and per-run usage. The daemon
 * keeps it (`AutomationRuns`); the page reads it with `automations.inbox.list`.
 */

/** How much a run's report asks of the person, lowest first. A run that ended without one has no level ("No report"). */
export type RunLevel = 'quiet' | 'fyi' | 'look' | 'needs_you'
export const RUN_LEVELS: readonly RunLevel[] = ['quiet', 'fyi', 'look', 'needs_you']

export function isRunLevel(value: unknown): value is RunLevel {
  return typeof value === 'string' && (RUN_LEVELS as readonly string[]).includes(value)
}

export const RUN_LEVEL_LABELS: Record<RunLevel, string> = {
  quiet: 'Quiet',
  fyi: 'Done',
  look: 'Worth a look',
  needs_you: 'Needs you'
}

/**
 * What a run is doing, apart from its report: waiting to start (behind a busy thread), working, held by a usage limit
 * that resets, failed, or done. `waiting_computer` is a run held for another of the person's computers.
 */
export type InboxRunState = 'queued' | 'running' | 'waiting_computer' | 'paused_usage' | 'failed' | 'done'
export const LIVE_RUN_STATES: readonly InboxRunState[] = ['queued', 'running', 'waiting_computer', 'paused_usage']

export function isLiveRunState(state: InboxRunState): boolean {
  return (LIVE_RUN_STATES as readonly string[]).includes(state)
}

/** The tokens one model used in a run, and its price when the runtime knows it (API keys). */
export interface RunModelUsage {
  model: string
  provider?: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** Known only for API-key runtimes; a subscription's runs have tokens only. */
  costUsd?: number
}

/** Who resolves a Needs you item: the person, or the automation's bot when its Who is a bot. */
export type InboxAssignee = { kind: 'person' } | { kind: 'bot'; botId: string }

/** Why an item is in Needs you: the report said so, the run failed, it waits on an approval or question, or a Worth a look / No report run was cleared. */
export type InboxItemKind = 'needs_you' | 'failed' | 'approval' | 'ask' | 'look'

export interface InboxItem {
  id: string
  runId: string
  kind: InboxItemKind
  assignee: InboxAssignee
  createdAt: string
  /** Absent while it is open. Opening the run closes a `failed` one; the others close when they are answered, or by Resolve. */
  resolvedAt?: string
  resolvedBy?: 'person' | 'answered'
}

/** One line of a run's checklist: what is to do, being done, done or failed there. */
export type RunStepState = 'todo' | 'doing' | 'done' | 'failed'
export const RUN_STEP_STATES: readonly RunStepState[] = ['todo', 'doing', 'done', 'failed']

export interface RunStep {
  text: string
  state: RunStepState
  /** When it came to this state; absent on one still to do. */
  at?: string
}

/** What a run said and made: its last reply, read from its thread (`automations.inbox.answer`). Empty for a run without one. */
export interface RunAnswer {
  /** The reply's message in the run's thread, by which its files are read. */
  messageId?: string
  text?: string
  files?: HandedFile[]
}

/** One run of an automation, newest first in the list. */
export interface InboxRun {
  id: string
  jobId: string
  /** The automation's name when the run started. */
  jobName: string
  /** The run's number in its automation (Tuning notes cite it). */
  number: number
  projectId?: string
  threadId?: string
  /** The automation's Who was this bot. */
  botId?: string
  startedAt: string
  endedAt?: string
  state: InboxRunState
  /** With `paused_usage`: when the usage limit resets. */
  until?: string
  /** The report's level; absent: no report (a live run, or one that ended without `run_report`). Never read as quiet. */
  level?: RunLevel
  /** The report's one line, or why the run failed. */
  summary?: string
  error?: string
  /** What the run did, step by step, as its agent reports it (`run_report`); absent when it reported none. */
  steps?: RunStep[]
  /** With a `needs_you` report: the answers its agent suggests, each sent to the run's thread as a message. */
  options?: string[]
  /** How many files its last reply hands over. */
  files?: number
  /** When the person opened it. Absent: they have not. */
  seenAt?: string
  usage: RunModelUsage[]
  /** The run thread's linked pull request. */
  pr?: { number: number; url: string }
  /** The run's Needs you items, open and resolved. */
  items: InboxItem[]
  /** A run of another of the person's computers: that computer, which keeps the run and changes it. Absent: this one's. */
  computer?: InboxRunComputer
}

/** The computer that ran a run of another computer. */
export interface InboxRunComputer {
  node: string
  name: string
}

/**
 * Another computer whose runs the inbox could not list now: it was not reached, or its Mousse is too old to send them
 * (`update`). A computer whose runs are listed is not named here: each run carries its computer.
 */
export interface InboxUnavailable extends InboxRunComputer {
  reason: 'unreachable' | 'update'
}

/** A dated note calibration left on an automation; the newest five reach each run's first message. */
export interface TuningNote {
  id: string
  jobId: string
  kind: 'noisy' | 'missed'
  runId?: string
  runNumber?: number
  text: string
  createdAt: string
}

/** What the inbox knows about an automation besides its job: where it was made, and what "this" meant there. */
export interface InboxAutomationMeta {
  jobId: string
  /** The ordinary chat it was made from; its runs never post there. */
  originThreadId?: string
  /** What "this" meant in that chat; every run's first message carries it. */
  context?: string
}

/** This month's usage of one automation. `costUsd` covers only runs whose price is known (API keys). */
export interface InboxMonthUsage {
  tokens: number
  costUsd: number
}

export interface AutomationInbox {
  runs: InboxRun[]
  tuning: TuningNote[]
  meta: InboxAutomationMeta[]
  month: {
    /** `2026-11`, in this computer's clock. */
    key: string
    /** What the cost covers, e.g. "API keys · Nov". */
    label: string
    byJob: Record<string, InboxMonthUsage>
  }
  /**
   * The last Resolve the person made, for Undo (`u`), and when it was made (`at`): the window offers the newest of every
   * computer's. A run of another computer is undone there.
   */
  undo?: { runId: string; jobName: string; at?: string }
  /** Other computers whose runs are not in this list now (a window's list only). */
  unavailable?: InboxUnavailable[]
  generatedAt: string
}

/**
 * The project dot: unresolved Needs you items assigned to the person, by project id. A window's counts include the
 * other computers' runs, by their qualified project ids (`<node>:<projectId>`), and say so with `remote`.
 */
export interface InboxCounts {
  byProject: Record<string, number>
  total: number
  /** Some counts came from another computer, which tells this one nothing when they change: read them again now and then. */
  remote?: true
}

/** The counts of a list of runs: runs with an open item of the person's, by project (as `AutomationRuns.counts`). */
export function inboxCountsOf(runs: readonly Pick<InboxRun, 'items' | 'projectId'>[]): InboxCounts {
  const byProject: Record<string, number> = {}
  let total = 0
  for (const run of runs) {
    if (!openForPerson(run)) continue
    total += 1
    if (run.projectId) byProject[run.projectId] = (byProject[run.projectId] ?? 0) + 1
  }
  return { byProject, total }
}

/** A run is in Needs you while it has an open item assigned to the person. */
export function openForPerson(run: Pick<InboxRun, 'items'>): boolean {
  return run.items.some((item) => !item.resolvedAt && item.assignee.kind === 'person')
}

/** Its open items are all a bot's ("Assigned to bots"). */
export function openForBot(run: Pick<InboxRun, 'items'>): boolean {
  const open = run.items.filter((item) => !item.resolvedAt)
  return open.length > 0 && open.every((item) => item.assignee.kind === 'bot')
}

/** It had items and every one is resolved. */
export function resolvedRun(run: Pick<InboxRun, 'items'>): boolean {
  return run.items.length > 0 && run.items.every((item) => item.resolvedAt)
}

/** Whether Resolve acts on this run: an open item of the person's, or an ended Worth a look / No report run not yet cleared. */
export function canResolveRun(run: Pick<InboxRun, 'items' | 'state' | 'level'>): boolean {
  if (openForPerson(run)) return true
  if (openForBot(run) || resolvedRun(run)) return false
  return run.state === 'done' && (!run.level || run.level === 'look')
}

// ── Notifications: the per-automation level filter (the old Tell me) ─────────────────────────────

/**
 * When an automation tells the person about a run, as the lowest report level that notifies. Failures always notify,
 * and a run with no report notifies from `look` down. The default is `look`.
 */
export type NotifyLevel = 'needs_you' | 'look' | 'fyi' | 'every'

export const NOTIFY_LEVEL_LABELS: Record<NotifyLevel, string> = {
  needs_you: 'Needs you',
  look: 'Worth a look',
  fyi: 'Any news',
  every: 'Every run'
}

/** Whether a finished run notifies under `filter`. */
export function levelNotifies(filter: NotifyLevel, run: { failed: boolean; level?: RunLevel }): boolean {
  if (run.failed || filter === 'every') return true
  // No report is never quiet: it counts as worth a look.
  const level = run.level ?? 'look'
  const rank = RUN_LEVELS.indexOf(level)
  const floor = filter === 'needs_you' ? RUN_LEVELS.indexOf('needs_you') : filter === 'look' ? RUN_LEVELS.indexOf('look') : RUN_LEVELS.indexOf('fyi')
  return rank >= floor
}

// ── The run's first message ──────────────────────────────────────────────────────────────────────

/** How many Tuning notes reach a run's first message: the newest. */
export const TUNING_IN_PROMPT = 5

function noteDate(at: string): string {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? at : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

/**
 * The hidden first message of every automation run: what `run_report` is for (its steps, then the four levels with short
 * examples), that the reply itself is what the person reads, what "this" meant in the chat it was made from, and the
 * automation's newest Tuning notes.
 */
export function runReportNotice(input: { name?: string; context?: string; tuning?: readonly Pick<TuningNote, 'kind' | 'text' | 'createdAt' | 'runNumber'>[] }): string {
  const lines = [
    `[Mousse] The next message comes from an automation${input.name ? ` ("${input.name}")` : ''} that runs on its own. The person reads it on a page that shows your steps and your last reply, not this chat.`,
    'Work of more than one step: call run_report with steps before you start, and again with the whole list each time one changes. 2 to 7 steps, a few plain words each: what it will do, then what came of it. "Check free space" becomes "90 GB free on /home".',
    'When you are done, call run_report with a level and a summary. The summary is the result itself in 2 to 6 words, as a headline: "92 GB free", "19 of 24 connections failed". A later call replaces the one before.',
    '- quiet: nothing worth saying. "Nothing new"',
    '- fyi: done, worth a line. "3 patch updates merged"',
    '- look: the person should look when they can. "checkout.spec failed 3 times"',
    '- needs_you: the person must decide or act. "Pin lodash or patch it?" Pass options with up to 3 short answers they can press: ["Pin lodash 4", "Patch the calls"]. What they press comes back to you here as their message, and this run goes on: report its steps and its result again.',
    'Your last reply is what the person reads: the answer first, in a few short lines or one small table, with the numbers they need in it. Attach a file only for what is too long for that, with its main result as the caption.',
    'If you cannot call run_report and there is nothing new, reply with exactly [SILENT].'
  ]
  if (input.context?.trim()) lines.push('', `What this automation is about, from the chat it was made in: ${input.context.trim()}`)
  const notes = [...(input.tuning ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, TUNING_IN_PROMPT)
  if (notes.length) {
    lines.push('', 'The person tuned this automation (newest first); report like it:')
    for (const note of notes) lines.push(`- ${noteDate(note.createdAt)}${note.runNumber ? ` · run ${note.runNumber}` : ''}: ${note.text}`)
  }
  return lines.join('\n')
}

/** The Tuning note a calibration writes, from the run it was given on. */
export function tuningText(kind: TuningNote['kind'], run: Pick<InboxRun, 'level' | 'summary'>): string {
  const was = run.level ? RUN_LEVEL_LABELS[run.level] : 'No report'
  const what = run.summary?.trim() ? `“${run.summary.trim().slice(0, 140)}”` : 'This run'
  return kind === 'noisy'
    ? `Too noisy: ${what} was reported as ${was}; report runs like it lower.`
    : `Should have told me: ${what} was reported as ${was}; report runs like it higher.`
}
