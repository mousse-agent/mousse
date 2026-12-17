import { useEffect, useRef, useState, type ComponentType } from 'react'
import { Activity, Bell, ChevronDown, ChevronRight, Clock, Repeat, Stop, Terminal, Workflow, X } from '../lib/icons'
import { isRunningSubagent, type SubagentSummary } from '../../shared/subagents'
import {
  PROVIDER_BACKGROUND_ID,
  providerTaskStopId,
  backgroundCounts,
  backgroundHeadline,
  isKnownItem,
  type BackgroundCounts,
  type BackgroundScheduledJob,
  type BackgroundWorkItem,
  type ProviderBackgroundTask,
  type ProviderTaskKind,
  type ThreadBackgroundWork
} from '../../shared/backgroundWork'
import type { SubagentCardModel } from '../chat/adapters/subagentCards'
import { agentWorkflowNote, isAgentWorkflowOver, type AgentWorkflowRun } from '../chat/adapters/agentWorkflows'
import type { AgentWorkflowPhaseView } from '../../shared/agentWorkflow'
import { useAgentWorkflows } from '../hooks/useAgentWorkflows'
import { revealAgentWorkflow } from '../stores/agentWorkflowViewStore'
import { formatElapsed, isCardRunning } from '../chat/components/agent-elements/tools/subagent-card-logic'
import { lineageModelLabel, lineageStatusLabel, lineageSubagentName, nativeSubagentLabel } from './sideCard/lineageLogic'
import { subagentBadgeTone, subagentIconId, type SubagentBadgeTone } from './subagentStatus'
import { SubagentAvatar, useThreadProviderId } from './SubagentAvatar'
import { useNativeSubagents } from '../hooks/useNativeSubagents'
import { useNativeSubagentViewStore } from '../stores/nativeSubagentViewStore'
import { openSubagentThread } from '../lib/sideThreadActions'
import { useSubagents } from '../hooks/useSubagents'
import { useNewDay } from '../hooks/useNewDay'
import { samePlainData, useAppStore } from '../stores/appStore'
import { BANNER_MAX_DEPTH, collectNeedingInput, type NeedingInput } from './subagentBannerLogic'
import { BackgroundWorkIsland } from './BackgroundWorkIsland'
import { useClaimIsland, useIslandNotice, type IslandNotice } from '../stores/islandNoticeStore'
import { BackgroundCommandBlock } from './BackgroundCommand'
import { describeSchedule, relativeWhen } from '../../shared/scheduleLabel'
import './subagentComposerBanner.css'
import './backgroundWorkRow.css'

/** The kinds of work a line can be, besides a subagent: each has its own icon. */
export type BackgroundMarkKind = 'command' | 'monitor' | 'waiting' | 'wake' | 'schedule' | 'workflow'

/** What a line's leading mark is: a subagent's provider circle, or the kind of work it is. */
export type BackgroundLineMark =
  | { kind: 'avatar'; providerId: string; tone: SubagentBadgeTone }
  | { kind: BackgroundMarkKind }

/** One line of the Details list: what it is, a word for its kind, what hovering tells, and how it is opened or stopped. */
export interface BackgroundLine {
  key: string
  title: string
  kind: string
  tooltip: string
  mark: BackgroundLineMark
  /** Where it runs (a subagent's model, a native subagent's kind of agent), next to its title. */
  detail?: string
  /** The command or script it runs, shown in full under its title: a work item's, or a provider shell task's when the provider said it. None of them opens. */
  command?: string
  lastLine?: string
  /** What it is doing or waits for, under its title: a subagent's state, a wake-up's time, a monitor's address. */
  note?: string
  /** When it started (ms), for the running time a subagent, a command, a monitor or a hold shows. */
  since?: number
  /** A wake-up due at a time: when it was set and when it is due (ms), for its countdown. */
  due?: { from: number; at: number }
  /** Nothing of it runs any more; the thread still waits for its result to be read (its `note` says so). */
  finished?: true
  /** A subagent that asks a question, or has one asked below it: it waits on you. */
  asks?: true
  /** A subagent the island's notice is about (a usage limit paused it, or one below it): its note is the notice. */
  noticed?: true
  /** Opens its own view: a subagent's thread, a native subagent's page. */
  open?: () => void
  /**
   * Stops only it. A native subagent has one only when the provider can stop its task alone; otherwise only its agent
   * (or the thread's Stop) can end it.
   */
  stop?: () => void
  /** A runtime workflow's phases, in order, which the open list shows under its line. */
  phases?: readonly AgentWorkflowPhaseView[]
}

const KIND_WORDS: Record<BackgroundWorkItem['kind'], string> = {
  command: 'Monitor',
  url: 'Monitor',
  background: 'Command',
  keep_working: 'Waiting',
  wake: 'Wake-up'
}

const KIND_MARKS: Record<BackgroundWorkItem['kind'], BackgroundMarkKind> = {
  command: 'monitor',
  url: 'monitor',
  background: 'command',
  keep_working: 'waiting',
  wake: 'wake'
}

const MARK_ICONS: Record<BackgroundMarkKind, ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean | 'true' }>> = {
  command: Terminal,
  monitor: Activity,
  waiting: Clock,
  wake: Bell,
  schedule: Repeat,
  workflow: Workflow
}

const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
/** A time, with its day when it is not today (a wake-up may be days ahead). */
const when = (iso: string): string => {
  const at = new Date(iso)
  return at.toDateString() === new Date().toDateString() ? clock(iso) : at.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}
const msOf = (iso: string | null | undefined): number | undefined => {
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? ms : undefined
}

export interface BackgroundLineActions {
  stopSubagent: (childThreadId: string) => void
  stopItem: (id: string) => void
  /** Opens a scheduled job where automations are managed; absent (a thread on another computer), its line only shows. */
  openJob?: (jobId: string) => void
  openSubagent?: (childThreadId: string) => void
  openNative?: (toolCallId: string) => void
  /** Shows a runtime workflow in Nest, where its agents are. */
  openWorkflow?: (runId: string) => void
}

export interface BackgroundLineSources {
  /** The thread's native subagents (Claude Code's `Agent` calls); only running ones are listed. */
  native?: readonly SubagentCardModel[]
  /** The provider the thread runs on, for subagents that inherited it. */
  inheritedProvider?: string | null
  /** The thread's runtime workflows that still run: one line each, standing for the provider's task it is. */
  workflows?: readonly AgentWorkflowRun[]
}

/**
 * The Details list: running subagents first (Mousse's, then the runtime's own), then the thread's own background
 * work, then the provider's (see `providerLines`), then the scheduled jobs its agent made.
 * A job's line opens it in Automations and has no Stop: it outlives the thread, and is paused or deleted there.
 */
export function backgroundLines(
  subagents: readonly SubagentSummary[],
  work: ThreadBackgroundWork | undefined,
  actions: BackgroundLineActions,
  sources: BackgroundLineSources = {}
): BackgroundLine[] {
  const inherited = sources.inheritedProvider ?? null
  const native = (sources.native ?? []).filter(isCardRunning)
  const workflows = (sources.workflows ?? []).filter((run) => !isAgentWorkflowOver(run))
  return [
    ...workflows.map((run) => workflowLine(run, work, actions)),
    ...subagents.filter(isRunningSubagent).map((subagent): BackgroundLine => {
      const detail = lineageModelLabel(subagent)
      const since = msOf(subagent.tasks?.at(-1)?.createdAt ?? subagent.createdAt)
      return {
        key: `subagent:${subagent.childThreadId}`,
        title: lineageSubagentName(subagent),
        kind: 'Subagent',
        tooltip: `Open ${lineageSubagentName(subagent)}`,
        mark: { kind: 'avatar', providerId: subagentIconId(subagent.provider, inherited), tone: subagentBadgeTone(subagent) },
        note: lineageStatusLabel(subagent, Date.now()),
        ...(detail ? { detail } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(actions.openSubagent ? { open: () => actions.openSubagent!(subagent.childThreadId) } : {}),
        stop: () => actions.stopSubagent(subagent.childThreadId)
      }
    }),
    ...native.map((card): BackgroundLine => {
      const detail = nativeSubagentLabel(card.native)
      // The provider's task this agent is, when the provider can stop it alone: its Stop is on this line, which stands for it.
      const task = card.native?.taskId && work?.providerWork ? work.providerTasks?.find((entry) => entry.id === card.native!.taskId) : undefined
      const stoppable = task?.stoppable && !task.ended && !task.stopping ? task : undefined
      return {
        key: `native:${card.toolCallId}`,
        title: lineageSubagentName(card),
        kind: 'Native subagent',
        tooltip: `Watch ${lineageSubagentName(card)}`,
        mark: { kind: 'avatar', providerId: subagentIconId(card.provider, inherited), tone: subagentBadgeTone(card) },
        ...(task?.ended ? { note: 'Finished, not read yet', finished: true as const } : { note: task?.stopping ? 'Stopping' : 'Working' }),
        ...(detail ? { detail } : {}),
        ...(card.createdAt !== null ? { since: card.createdAt } : {}),
        ...(actions.openNative ? { open: () => actions.openNative!(card.toolCallId) } : {}),
        ...(stoppable ? { stop: () => actions.stopItem(providerTaskStopId(stoppable.id)) } : {})
      }
    }),
    ...(work?.items ?? []).filter(isKnownItem).map((item): BackgroundLine => {
      const wakes = item.kind === 'wake'
        ? (item.waitsFor ? (item.until ? `Wakes ${item.waitsFor}, or at ${when(item.until)} at the latest` : `Wakes ${item.waitsFor}`) : `Wakes at ${when(item.until)}`)
        : undefined
      const from = msOf(item.startedAt)
      const at = msOf(item.until)
      return {
        key: item.id,
        title: item.description,
        kind: KIND_WORDS[item.kind],
        mark: { kind: KIND_MARKS[item.kind] },
        tooltip: wakes ?? [item.url, `Ends by ${clock(item.until)} at the latest`].filter(Boolean).join('\n'),
        ...(wakes ? { note: wakes } : item.url ? { note: item.url } : {}),
        // Only a wake-up due at a time counts down: one waiting for an event may come any time before its `until`.
        ...(item.kind === 'wake' && !item.waitsFor && from !== undefined && at !== undefined && at > from ? { due: { from, at } } : {}),
        // What runs or waits says how long it has; a wake-up says when it is due instead.
        ...(item.kind !== 'wake' && from !== undefined ? { since: from } : {}),
        ...(item.command ? { command: item.command } : {}),
        stop: () => actions.stopItem(item.id)
      }
    }),
    ...providerLines(work, native.map((card) => card.native?.taskId ?? null), actions, new Set(workflows.flatMap((run) => (run.taskId ? [run.taskId] : [])))),
    ...(work?.jobs ?? []).map((job): BackgroundLine => {
      const note = jobNote(job)
      return {
        key: `job:${job.id}`,
        title: job.name,
        kind: 'Scheduled job',
        mark: { kind: 'schedule' },
        tooltip: actions.openJob ? `Open ${job.name} in Automations` : note,
        note,
        ...(actions.openJob ? { open: () => actions.openJob!(job.id) } : {})
      }
    })
  ]
}

/**
 * A runtime workflow that runs: "Workflow", then its phase and how many of its agents run and finished. It opens the
 * run in Nest. Its Stop stops the provider's task for it, when the provider can stop that task alone.
 */
function workflowLine(run: AgentWorkflowRun, work: ThreadBackgroundWork | undefined, actions: BackgroundLineActions): BackgroundLine {
  const task = run.taskId && work?.providerWork ? work.providerTasks?.find((entry) => entry.id === run.taskId) : undefined
  const stoppable = task?.stoppable && !task.ended && !task.stopping ? task : undefined
  return {
    key: `workflow:${run.id}`,
    title: 'Workflow',
    detail: run.title,
    kind: 'Workflow',
    tooltip: `Show ${run.title} in Nest`,
    mark: { kind: 'workflow' },
    note: task?.stopping ? 'Stopping' : agentWorkflowNote(run),
    phases: run.phases,
    ...(run.startedAt !== null ? { since: run.startedAt } : {}),
    ...(actions.openWorkflow ? { open: () => actions.openWorkflow!(run.id) } : {}),
    ...(stoppable ? { stop: () => actions.stopItem(providerTaskStopId(stoppable.id)) } : {})
  }
}

/** The counts with each running workflow counted as one workflow rather than as the provider task (a command) it is. */
export function withWorkflowCounts(counts: BackgroundCounts, work: ThreadBackgroundWork | undefined, workflows: readonly AgentWorkflowRun[]): BackgroundCounts {
  const running = workflows.filter((run) => !isAgentWorkflowOver(run))
  if (!running.length) return counts
  const ids = new Set(running.flatMap((run) => (run.taskId ? [run.taskId] : [])))
  const listed = work?.providerWork ? (work.providerTasks ?? []).filter((task) => ids.has(task.id)).length : 0
  // A provider that names no task counts its work as one command: a workflow is what it was.
  const unnamed = work?.providerWork && !work.providerTasks?.length ? 1 : 0
  return { ...counts, commands: Math.max(0, counts.commands - listed - unnamed), workflows: running.length }
}

const PROVIDER_TASK_WORDS: Record<ProviderTaskKind, { kind: string; untitled: string; tooltip: string }> = {
  shell: { kind: 'Command', untitled: 'Background command', tooltip: 'A shell command the agent runs in the background' },
  agent: { kind: 'Agent', untitled: 'Background agent', tooltip: 'A helper agent the agent runs in the background' },
  other: { kind: 'Task', untitled: 'Background task', tooltip: 'A task the agent runs in the background' }
}

/**
 * Whether a running native subagent's line stands for the provider's task: an agent task named by one's task id. While
 * one of them names no task id, which agent task it is cannot be told, so every agent task is taken as listed.
 */
function listedAsNative(nativeTaskIds: readonly (string | null)[]): (task: ProviderBackgroundTask) => boolean {
  if (nativeTaskIds.some((id) => id === null)) return (task) => task.kind === 'agent'
  const ids = new Set(nativeTaskIds)
  return (task) => task.kind === 'agent' && ids.has(task.id)
}

/**
 * The provider's own background work: a line for each task it names, titled with its description, less the helper
 * agents a native subagent's line already stands for. A provider that names none gets one line for all of it, left out
 * while a native subagent is listed, since that agent is what it was. A task that finished says so, and has no Stop: only its agent reading its result is left. One the provider can stop
 * on its own (Claude) has its own Stop. A shell task whose command the provider said opens to it and copies it, as the agent's own
 * background commands do, and one still running says for how long. Otherwise the provider's work stops only as a whole (its process ends, with any
 * native subagent it runs), so a task's line has a Stop only when it is the only task and no native subagent is
 * listed; Stop all covers the rest.
 */
function providerLines(work: ThreadBackgroundWork | undefined, nativeTaskIds: readonly (string | null)[], actions: BackgroundLineActions, workflowTaskIds: ReadonlySet<string> = new Set()): BackgroundLine[] {
  if (!work?.providerWork) return []
  const nativeListed = nativeTaskIds.length > 0
  // A workflow's own line stands for its task.
  const named = (work.providerTasks ?? []).filter((task) => !workflowTaskIds.has(task.id))
  if (!named.length && workflowTaskIds.size) return []
  if (!named.length) {
    if (nativeListed) return []
    return [{
      key: PROVIDER_BACKGROUND_ID,
      title: 'Agent background work',
      kind: 'Command',
      mark: { kind: 'command' },
      tooltip: 'Background agents or shells the agent started',
      note: 'Background agents or shells',
      stop: () => actions.stopItem(PROVIDER_BACKGROUND_ID)
    }]
  }
  const alone = named.length === 1 && !nativeListed
  const listed = listedAsNative(nativeTaskIds)
  return named.filter((task) => !listed(task)).map((task): BackgroundLine => {
    // A kind a newer version (on another computer) added reads as a plain task.
    const words = PROVIDER_TASK_WORDS[task.kind] ?? PROVIDER_TASK_WORDS.other
    const description = typeof task.description === 'string' ? task.description.replace(/\s+/g, ' ').trim() : ''
    const command = typeof task.command === 'string' && task.command.trim() ? task.command : undefined
    // A finished task's time would keep counting while its result waits to be read.
    const since = task.ended ? undefined : msOf(task.startedAt)
    const stop = task.ended || task.stopping
      ? undefined
      : task.stoppable
        ? () => actions.stopItem(providerTaskStopId(task.id))
        : alone
          ? () => actions.stopItem(PROVIDER_BACKGROUND_ID)
          : undefined
    return {
      key: providerTaskStopId(task.id),
      title: description || (command ? command.replace(/\s+/g, ' ').trim() : words.untitled),
      kind: words.kind,
      mark: { kind: 'command' },
      tooltip: task.ended ? `${words.tooltip}. It finished; the agent has not read its result yet` : words.tooltip,
      ...(task.ended ? { note: 'Finished, not read yet', finished: true as const } : task.stopping ? { note: 'Stopping' } : {}),
      ...(command ? { command } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(stop ? { stop } : {})
    }
  })
}

/** "Every day at 9:00 · next tomorrow 9:00", "Paused · Every 2 hours": its cadence, and when it runs next. */
export function jobNote(job: BackgroundScheduledJob, now: Date = new Date()): string {
  const cadence = describeSchedule(job.schedule, now)
  if (job.paused) return `Paused · ${cadence}`
  // A one-off already says when.
  const next = job.schedule.kind !== 'once' && job.nextRunAt ? relativeWhen(job.nextRunAt, now) : ''
  return next ? `${cadence} · next ${next}` : cadence
}

/**
 * The counts the headline names. The runtime's running subagents count as subagents. The provider's helper agents are
 * subagents too: counted once, as the native subagent a running one is listed as (`nativeTaskIds`, its task ids; unknown
 * ones by default), else on their own. A provider that names no task counts as one command, or as nothing more while a
 * native subagent is listed, since that agent is what it was.
 */
export function stripCounts(
  work: ThreadBackgroundWork | undefined,
  runningSubagents: number,
  runningNative: number,
  nativeTaskIds: readonly (string | null)[] = Array.from({ length: runningNative }, () => null)
): BackgroundCounts {
  const counts = backgroundCounts(work, runningSubagents + runningNative)
  if (!work?.providerWork) return counts
  if (!work.providerTasks?.length) return runningNative ? { ...counts, commands: Math.max(0, counts.commands - 1) } : counts
  const listed = listedAsNative(nativeTaskIds)
  const agents = work.providerTasks.filter((task) => task.kind === 'agent')
  return { ...counts, commands: counts.commands - agents.length, subagents: counts.subagents + agents.filter((task) => !listed(task)).length }
}

/**
 * "4 running, 1 wake-up, 1 scheduled job": what runs, then the wake-ups still to come and the scheduled jobs; "1 wake-up
 * set" when only wake-ups are.
 */
export function runningCount(counts: BackgroundCounts): string {
  const running = counts.subagents + counts.commands + counts.monitors + (counts.workflows ?? 0)
  const wakes = counts.wakes ? `${counts.wakes} ${counts.wakes === 1 ? 'wake-up' : 'wake-ups'}` : ''
  const jobs = counts.jobs ? `${counts.jobs} ${counts.jobs === 1 ? 'scheduled job' : 'scheduled jobs'}` : ''
  if (!running && !jobs) return wakes ? `${wakes} set` : ''
  return [running ? `${running} running` : '', wakes, jobs].filter(Boolean).join(', ')
}

/** The line the island shows first: the work that reported last, else the first line. */
export function firstLineKey(lines: readonly BackgroundLine[], work: ThreadBackgroundWork | undefined): string | undefined {
  const reported = work?.latest ? lines.find((line) => line.key === work.latest!.id) : undefined
  return (reported ?? lines[0])?.key
}

/** Most provider circles stacked at the start of the closed row. */
const STACK_LIMIT = 3

function LineMark({ mark }: { mark: BackgroundLineMark }) {
  if (mark.kind === 'avatar') return <SubagentAvatar providerId={mark.providerId} tone={mark.tone} size={12} chip />
  const Icon = MARK_ICONS[mark.kind]
  return (
    <span className="background-work-mark" data-kind={mark.kind} aria-hidden="true">
      <Icon size={13} aria-hidden="true" />
    </span>
  )
}

/** The current time every second while `enabled`, for running times. */
export function useBackgroundWorkNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [enabled])
  return now
}

interface BackgroundWorkRowViewProps {
  headline: string
  lines: readonly BackgroundLine[]
  open: boolean
  onToggle: () => void
  onStopAll: () => void
  /** Current time, for subagents' running times; the list shows none without it. */
  now?: number
}

/**
 * Above a bot's composer while its commands run (a thread shows the island, BackgroundWorkIsland): the provider circles
 * of its subagents (or a mark for what runs), one line counting what it waits on, Details (the list: subagents open
 * their thread or page, commands show in full, everything else has its own Stop) and Stop (all of it). Nothing on the
 * closed row moves; it changes only when the work does.
 */
export function BackgroundWorkRowView({ headline, lines, open, onToggle, onStopAll, now }: BackgroundWorkRowViewProps) {
  const avatars = lines.filter((line) => line.mark.kind === 'avatar')
  const shown = avatars.slice(0, STACK_LIMIT)
  const extra = avatars.length - shown.length
  const onlyWakes = lines.length > 0 && lines.every((line) => line.mark.kind === 'wake' || line.mark.kind === 'schedule')
  return (
    <div className="composer-banner background-work" role="status" aria-label="Background work" data-open={open || undefined}>
      <div className="background-work-head">
        <button type="button" className="background-work-summary" aria-expanded={open} title={open ? 'Hide details' : 'Show details'} onClick={onToggle}>
          {shown.length ? (
            <span className="background-work-stack" aria-hidden="true">
              {shown.map((line) => <LineMark key={line.key} mark={line.mark} />)}
              {extra > 0 && <span className="background-work-more">+{extra}</span>}
            </span>
          ) : (
            <span className="background-work-pulse" data-idle={onlyWakes || undefined} aria-hidden="true" />
          )}
          <span className="background-work-text" title={headline}>{headline}</span>
          <span className="background-work-toggle" aria-hidden="true">
            <span className="background-work-toggle-word">Details</span>
            <ChevronDown size={14} className="background-work-chevron" aria-hidden="true" />
          </span>
        </button>
        <button type="button" className="background-work-icon-btn is-stop" aria-label="Stop" title="Stop all background work" onClick={onStopAll}>
          <Stop size={14} aria-hidden="true" />
        </button>
      </div>
      {open && (
        <ul className="background-work-list" aria-label="What runs in the background">
          {lines.map((line) => {
            const elapsed = line.since !== undefined && now !== undefined ? formatElapsed(Math.max(0, now - line.since)) : null
            const body = (
              <>
                <LineMark mark={line.mark} />
                <span className="background-work-body">
                  <span className="background-work-heading">
                    <span className="background-work-title">{line.title}</span>
                    {line.detail && <span className="background-work-detail">{line.detail}</span>}
                  </span>
                  {line.command && <BackgroundCommandBlock command={line.command} />}
                  {line.lastLine && <span className="background-work-output">{line.lastLine}</span>}
                </span>
                {elapsed ? <span className="background-work-elapsed">{elapsed}</span> : <span className="background-work-kind">{line.kind}</span>}
              </>
            )
            return (
              <li key={line.key} className="background-work-line" data-mark={line.mark.kind} data-command={line.command ? '' : undefined} title={line.tooltip}>
                {line.open ? (
                  <button type="button" className="background-work-open" aria-label={line.tooltip} onClick={line.open}>
                    {body}
                    <ChevronRight size={14} className="background-work-go" aria-hidden="true" />
                  </button>
                ) : (
                  <span className="background-work-open is-static">{body}</span>
                )}
                {line.stop ? (
                  <button type="button" className="background-work-icon-btn is-line" aria-label={`Stop ${line.title}`} title="Stop" onClick={line.stop}>
                    <X size={13} aria-hidden="true" />
                  </button>
                ) : (
                  // Keeps the chevrons of lines without a Stop in line with the rest.
                  <span className="background-work-icon-btn is-line is-blank" aria-hidden="true" />
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/**
 * Every question asked below the thread, each opening the thread where it is answered: a subagent of the thread that
 * asks says so on its own line, and each question asked deeper down gets a line of its own just after the subagent of
 * the thread it hangs under, so two questions under one subagent are both there.
 */
export function withQuestions(lines: readonly BackgroundLine[], asking: readonly NeedingInput[], open: (threadId: string) => void): BackgroundLine[] {
  return lines.flatMap((line) => {
    const questions = asking.filter((entry) => line.key === `subagent:${entry.under}`)
    if (!questions.length) return [line]
    const where = (entry: NeedingInput) => (entry.computer ? ` on ${entry.computer}` : '')
    const own = questions.find((entry) => entry.via === null)
    const below = questions.filter((entry) => entry.via !== null).map((entry): BackgroundLine => ({
      key: `question:${entry.childThreadId}`,
      title: entry.title,
      kind: 'Subagent',
      tooltip: `Open ${entry.title}`,
      mark: { kind: 'avatar', providerId: entry.provider || (line.mark.kind === 'avatar' ? line.mark.providerId : ''), tone: 'attention' },
      note: `Has a question${where(entry)}, via ${entry.via}`,
      asks: true,
      open: () => open(entry.openId)
    }))
    const marked: BackgroundLine = own
      ? { ...line, asks: true, note: `Has a question${where(own)}`, tooltip: `Open ${own.title}`, open: () => open(own.openId) }
      : line
    return [marked, ...below]
  })
}

/**
 * The subagent lines a notice is about (a usage limit paused them) say it instead of their state, and are marked so
 * the closed island holds on them.
 */
export function withNotice(lines: readonly BackgroundLine[], notice: IslandNotice | undefined): BackgroundLine[] {
  if (!notice) return [...lines]
  const keys = new Set(notice.threadIds.map((id) => `subagent:${id}`))
  return lines.map((line) => (keys.has(line.key) ? { ...line, note: notice.text, noticed: true } : line))
}

/** Says, while it shows, that the island of `threadId` carries its subagents' notice. */
function ClaimIsland({ threadId }: { threadId: string }) {
  useClaimIsland(threadId)
  return null
}

/** Keeps the lists of the subagents still going below `threadId` fresh, so a question deep in the tree reaches the island. */
function WatchBelow({ threadId, depth }: { threadId: string; depth: number }) {
  const subagents = useSubagents(threadId)
  if (depth >= BANNER_MAX_DEPTH) return null
  return (
    <>
      {subagents.filter(isRunningSubagent).map((subagent) => (
        <WatchBelow key={subagent.childThreadId} threadId={subagent.childThreadId} depth={depth + 1} />
      ))}
    </>
  )
}

/**
 * The island above a thread's composer, from its subagents (Mousse's and its runtime's own, and the questions asked
 * below them), and the background work the daemon pushed; nothing while none runs.
 */
export function BackgroundWorkRow({ threadId, subagents, work, onStopAll, openJob }: {
  threadId: string
  subagents: readonly SubagentSummary[]
  work: ThreadBackgroundWork | undefined
  onStopAll: () => void
  /** Opens one of its scheduled jobs in Automations; absent for a thread on another computer, whose jobs are kept there. */
  openJob?: (jobId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const heldAsking = useRef<NeedingInput[]>([])
  const asking = useAppStore((state) => {
    const next = collectNeedingInput(state.subagentsByParent, threadId)
    if (samePlainData(heldAsking.current, next)) return heldAsking.current
    heldAsking.current = next
    return next
  })
  const native = useNativeSubagents(threadId)
  const inheritedProvider = useThreadProviderId(threadId)
  const showNative = useNativeSubagentViewStore((state) => state.show)
  const notice = useIslandNotice(threadId)
  const workflows = useAgentWorkflows(threadId)
  const runningCards = native.filter(isCardRunning)
  const runningNative = runningCards.length
  const counts = withWorkflowCounts(stripCounts(work, subagents.filter(isRunningSubagent).length, runningNative, runningCards.map((card) => card.native?.taskId ?? null)), work, workflows)
  const headline = backgroundHeadline(counts)
  const lines = headline
    ? withNotice(withQuestions(backgroundLines(subagents, work, {
        stopSubagent: (childThreadId) => void window.mousse.orchestrator.abort(childThreadId),
        stopItem: (id) => void window.mousse.threads.stopBackground(threadId, id),
        openSubagent: (childThreadId) => void openSubagentThread(childThreadId),
        openNative: (toolCallId) => showNative({ threadId, toolCallId }),
        openWorkflow: (runId) => revealAgentWorkflow(threadId, runId),
        ...(openJob ? { openJob } : {})
      }, { native, inheritedProvider, workflows }), asking, (id) => void openSubagentThread(id)), notice)
    : []
  const timed = (line: BackgroundLine) => line.since !== undefined || line.due !== undefined
  // The clock runs only while a time shows: the open list's, the closed island's one line, or a countdown ring.
  const now = useBackgroundWorkNow(open ? lines.some(timed) : (lines.length === 1 && timed(lines[0]!)) || lines.some((line) => line.due))
  // A job's next run is said relative to today ("next tomorrow 9:00"): it moves on at midnight.
  useNewDay(Boolean(work?.jobs?.length))
  if (!headline || !lines.length) return null
  const first = firstLineKey(lines, work)
  return (
    <>
      {subagents.filter(isRunningSubagent).map((subagent) => (
        <WatchBelow key={subagent.childThreadId} threadId={subagent.childThreadId} depth={2} />
      ))}
      <ClaimIsland threadId={threadId} />
      <BackgroundWorkIsland
        headline={headline}
        {...(notice ? { notice } : {})}
        count={runningCount(counts)}
        lines={lines}
        {...(first ? { firstKey: first } : {})}
        open={open}
        onToggle={() => setOpen((value) => !value)}
        onClose={() => setOpen(false)}
        // Scheduled jobs alone leave nothing for Stop all to stop: they outlive the thread's Stop.
        {...(lines.some((line) => line.mark.kind !== 'schedule') ? { onStopAll } : {})}
        now={now}
      />
    </>
  )
}
