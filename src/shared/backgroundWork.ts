import type { JobSchedule } from './types'

/**
 * What a thread runs in the background besides its subagents (issue #1605): its agent's monitors, background commands
 * and `keep_working` holds, and whether its provider still runs background work of its own (Claude's background agents
 * and shells). The daemon pushes it (`thread.backgroundWork`) whenever it changes; the composer's status row joins it
 * with the thread's running subagents, and lists the scheduled jobs the thread's agent made.
 */

/** What a thread agent started in the background (`monitor_start`, `background_run`, `keep_working`). */
export type MonitorKind = 'command' | 'url' | 'background' | 'keep_working'
/** Those, and the agent's wake-ups still to come (`wake`): nothing runs for one, the thread carries on when it is due. */
export type BackgroundItemKind = MonitorKind | 'wake'

/**
 * How a monitor, a background command or a `keep_working` hold ended: its script exited, its socket closed, it could not
 * start or broke, its time ran out, it printed too much (`chatty`), it was stopped (by the person, from the app), its
 * thread was stopped, or the daemon restarted under it.
 */
export type MonitorEnd =
  | { reason: 'exit'; code: number | null; signal?: string }
  | { reason: 'closed'; code: number; detail?: string }
  | { reason: 'failed'; message: string }
  | { reason: 'timeout'; minutes: number }
  | { reason: 'chatty'; limit: string }
  | { reason: 'stopped' }
  | { reason: 'thread_stopped' }
  | { reason: 'restart' }

export interface BackgroundWorkItem {
  id: string
  kind: BackgroundItemKind
  /** The agent's short description (a hold's reason). */
  description: string
  /** The script or command, or the socket's address. */
  command?: string
  url?: string
  startedAt: string
  until: string
  /** Its last line of output or message, cut. */
  latest?: string
  /** A wake-up on an event: what it waits for ("when acme/app#12 merges"); its `until` is then when it gives up. */
  waitsFor?: string
}

/**
 * A scheduled job the thread's agent made (`schedule_create`). It outlives the thread by design: it is shown with the
 * thread's background work, but nothing waits on it, it never makes the thread busy and it never holds an archive.
 */
export interface BackgroundScheduledJob {
  id: string
  /** Its name, on one line (its prompt when it has none). */
  name: string
  schedule: JobSchedule
  /** When it runs next; null when nothing is due (it runs only when started, or it is paused). */
  nextRunAt: string | null
  /** Paused or turned off: it does not run until resumed. */
  paused?: true
}

/** What kind of task the provider runs in the background: a shell command, a helper agent, or something else. */
export type ProviderTaskKind = 'shell' | 'agent' | 'other'

/** One task the provider runs in the background, as the provider itself names it (Claude's background task roster). */
export interface ProviderBackgroundTask {
  id: string
  kind: ProviderTaskKind
  /** The provider's short description of it ("Run the tests"); may be empty. */
  description: string
  /** A shell task's whole command, from the call that started it; absent when the provider does not say it, or it is too long (`providerTaskCommand`). */
  command?: string
  /** When it started (ISO); absent when the provider does not say. */
  startedAt?: string
  /** It finished, but its agent has not read its result yet: the thread still waits for that. */
  ended?: true
  /** It can be stopped on its own (`providerTaskStopId`), leaving the provider's other work running. */
  stoppable?: true
  /** Its stop was asked for and the provider took it; it has not reported the task stopped yet. */
  stopping?: true
}

/** The id `threads.stopBackground` takes to stop one provider task, leaving the provider's other work running. */
export function providerTaskStopId(taskId: string): string {
  return `${PROVIDER_BACKGROUND_ID}:${taskId}`
}

/** The provider task a `threads.stopBackground` id names, or undefined when it names none. */
export function providerTaskOfStopId(id: string): string | undefined {
  const prefix = `${PROVIDER_BACKGROUND_ID}:`
  return id.startsWith(prefix) && id.length > prefix.length ? id.slice(prefix.length) : undefined
}

/** The longest command a provider task carries: as long as a monitor's may be. */
export const PROVIDER_TASK_COMMAND_CHARS = 8_000

/**
 * A provider task's command from the arguments of the call that started it, trimmed. Undefined when there is none, or
 * when it is longer than `PROVIDER_TASK_COMMAND_CHARS`: a cut command would be copied as if it were whole.
 */
export function providerTaskCommand(value: unknown): string | undefined {
  const command = typeof value === 'string' ? value.trim() : ''
  return command && command.length <= PROVIDER_TASK_COMMAND_CHARS ? command : undefined
}

/** The kind of a provider task from the provider's own type name (`local_bash`, `local_agent`, ...). */
export function providerTaskKind(type: string | undefined): ProviderTaskKind {
  const name = (type ?? '').toLowerCase()
  if (name.includes('bash') || name.includes('shell')) return 'shell'
  if (name.includes('agent')) return 'agent'
  return 'other'
}

export interface ThreadBackgroundWork {
  threadId: string
  /** Oldest first. */
  items: BackgroundWorkItem[]
  /** The provider still runs background work for the thread (Claude's agents and shells). */
  providerWork: boolean
  /**
   * The provider's background tasks one by one, oldest first, when the provider names them (Claude does). Absent when it
   * does not, and from older versions: `providerWork` alone then stands for all of it.
   */
  providerTasks?: ProviderBackgroundTask[]
  /** The latest line any item reported. */
  latest?: { id: string; line: string; at: string }
  /**
   * The thread's work is not done: a run is live, a notice waits to start or join its next turn, or something it left
   * (the items above, the provider's work, its own subagents) will tell it when it ends. The rule a subagent's task
   * waits by before it publishes (`childBusy`); another computer that sent the thread a task reads it the same way.
   * Absent from older versions.
   */
  busy?: boolean
  /**
   * The scheduled jobs the thread's agent made that are still on or paused, soonest first. A field of its own rather
   * than items, so versions that do not know them ignore them instead of counting them as running work. Absent when
   * there are none, and from older versions.
   */
  jobs?: BackgroundScheduledJob[]
}

/**
 * The thread's work that runs or is set to come, which the thread's Stop ends: its items, its provider's work. Its
 * scheduled jobs are not: they outlive the thread.
 */
export function hasStoppableWork(work: ThreadBackgroundWork | undefined): boolean {
  return Boolean(work && (work.items.some((item) => KNOWN_KINDS.has(item.kind)) || work.providerWork))
}

/** The kinds this version lists; an item of a kind a newer version added is left out rather than shown as something else. */
const KNOWN_KINDS: ReadonlySet<string> = new Set<BackgroundItemKind>(['command', 'url', 'background', 'keep_working', 'wake'])

/** Whether this version knows how to show an item. */
export function isKnownItem(item: BackgroundWorkItem): boolean {
  return KNOWN_KINDS.has(item.kind)
}

/** The id `threads.stopBackground` takes for the provider's own background work. */
export const PROVIDER_BACKGROUND_ID = 'provider'

/** The counts the status row names: monitors include holds (both wait on something outside), commands the provider's work. */
export interface BackgroundCounts {
  subagents: number
  commands: number
  monitors: number
  /** Wake-ups still to come: counted on their own, since nothing of them runs. */
  wakes: number
  /** Scheduled jobs the thread's agent made: counted on their own too, never as running work. */
  jobs: number
  /** Runtime workflows that run (each one line, however many agents it runs); absent where none is counted. */
  workflows?: number
}

/**
 * How many commands the provider's work counts as: each task it names (its helper agents too, which the app may list
 * as subagents instead; see `stripCounts`), or one for all of it when it names none.
 */
export function providerCommandCount(work: ThreadBackgroundWork | undefined): number {
  if (!work?.providerWork) return 0
  return work.providerTasks?.length ? work.providerTasks.length : 1
}

export function backgroundCounts(work: ThreadBackgroundWork | undefined, runningSubagents: number): BackgroundCounts {
  const items = (work?.items ?? []).filter(isKnownItem)
  return {
    subagents: runningSubagents,
    commands: items.filter((item) => item.kind === 'background').length + providerCommandCount(work),
    monitors: items.filter((item) => item.kind !== 'background' && item.kind !== 'wake').length,
    wakes: items.filter((item) => item.kind === 'wake').length,
    jobs: work?.jobs?.length ?? 0
  }
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

/**
 * "Waiting on 2 subagents, 1 command and 3 monitors", naming only what runs, then the wake-ups set and the scheduled
 * jobs ("1 wake-up set · 1 scheduled job"); empty when there is nothing.
 */
export function backgroundHeadline(counts: BackgroundCounts): string {
  const parts = [
    counts.workflows ? plural(counts.workflows, 'workflow', 'workflows') : '',
    counts.subagents ? plural(counts.subagents, 'subagent', 'subagents') : '',
    counts.commands ? plural(counts.commands, 'command', 'commands') : '',
    counts.monitors ? plural(counts.monitors, 'monitor', 'monitors') : ''
  ].filter(Boolean)
  const after = [
    counts.wakes ? `${plural(counts.wakes, 'wake-up', 'wake-ups')} set` : '',
    counts.jobs ? plural(counts.jobs, 'scheduled job', 'scheduled jobs') : ''
  ].filter(Boolean)
  if (!parts.length) return after.join(' · ')
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
  return [`Waiting on ${list}`, ...after].join(' · ')
}
