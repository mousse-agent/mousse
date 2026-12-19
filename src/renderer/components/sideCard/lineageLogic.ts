import { modelLabel } from '../../../shared/modelChoice'
import { inferModelBrand } from '../../../shared/modelVariants'
import { resolveModelChoice } from '../../lib/modelChoice'
import { isRunningSubagent, type SubagentSummary } from '../../../shared/subagents'
import { formatAgo } from '../../lib/formatAgo'
import type { SubagentCardModel } from '../../chat/adapters/subagentCards'
import type { Thread } from '../../../shared/types'
import { parseQualifiedId } from '../../../shared/threadRef'
import { errorText } from '../../lib/errorText'

/** Finished rows shown, once their group is open, before the list asks to be expanded. */
export const LINEAGE_COLLAPSED_COUNT = 5

/** Running rows shown before the list asks to be expanded; a few keep the card short while many work at once. */
export const LINEAGE_RUNNING_COUNT = 3

type LineageSubagent = Pick<SubagentSummary, 'childThreadId' | 'state' | 'createdAt' | 'updatedAt'>

/**
 * One row of Lineage: a Mousse subagent, or one the thread's runtime started with its own tool (`native`,
 * Claude Code's `Agent`). A native one has no thread: `childThreadId` is the call's message id, and its row
 * shows its card in the conversation instead of opening a thread.
 */
export type LineageEntry = Pick<SubagentSummary, 'childThreadId' | 'state' | 'createdAt' | 'updatedAt' | 'title' | 'provider' | 'model' | 'effort' | 'waitingOn' | 'computer' | 'wakeSet'> & {
  native?: boolean
  launched?: boolean
  /** A native subagent's line under its name: its kind of agent in plain words and its model (`nativeSubagentLabel`). */
  nativeLabel?: string | null
}

function isoOf(ms: number | null): string {
  return ms === null ? '' : new Date(ms).toISOString()
}

/** Claude Code's own kinds of agent, by what they do. Keys are lower case. */
const NATIVE_AGENT_KINDS: Record<string, string> = {
  explore: 'Searching code',
  'general-purpose': 'Helper',
  plan: 'Planning',
  'claude-code-guide': 'Claude Code help',
  'statusline-setup': 'Status line setup',
  'output-style-setup': 'Output style setup'
}

/** A runtime's kind of agent in plain words: "Explore" is "Searching code"; a custom agent keeps its name, spaced ("Code reviewer"). */
export function nativeAgentKindLabel(agentType: string | null | undefined): string | null {
  const trimmed = agentType?.trim()
  if (!trimmed) return null
  const known = NATIVE_AGENT_KINDS[trimmed.toLowerCase()]
  if (known) return known
  const words = trimmed.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()
  return words ? words[0]!.toUpperCase() + words.slice(1) : null
}

/**
 * What a native subagent's row says under its name: what kind of agent it is, in plain words, and the model it
 * runs on when its call named one ("Searching code · Sonnet"). Codex names a helper by its model where Claude
 * Code names its kind, so a kind that is a model's id shows as the model.
 */
export function nativeSubagentLabel(native: { agentType: string | null; model?: string | null } | undefined): string | null {
  if (!native) return null
  let kind = native.agentType
  let model = native.model ?? null
  if (kind && !model && !NATIVE_AGENT_KINDS[kind.trim().toLowerCase()] && inferModelBrand(kind).brandId !== 'other') {
    model = kind
    kind = null
  }
  const label = [nativeAgentKindLabel(kind), lineageModelLabel({ provider: null, model })].filter(Boolean).join(' · ')
  return label || null
}

/** The Lineage row of a native subagent's card: its kind of agent and model stand where a Mousse subagent's model would. */
export function nativeLineageEntry(card: Pick<SubagentCardModel, 'toolCallId' | 'state' | 'title' | 'createdAt' | 'completedAt' | 'provider' | 'native'>): LineageEntry {
  return {
    childThreadId: card.toolCallId,
    state: card.state,
    title: card.title,
    provider: card.provider,
    model: null,
    nativeLabel: nativeSubagentLabel(card.native),
    ...(card.native?.acp?.launched ? { launched: true } : {}),
    waitingOn: [],
    createdAt: isoOf(card.createdAt),
    updatedAt: isoOf(card.completedAt ?? card.createdAt),
    native: true
  }
}

function timeOf(value: string | undefined): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Subagents still going: working, queued, asking something, or waiting on their own subagents. */
export function countRunningSubagents(subagents: readonly Pick<SubagentSummary, 'state'>[]): number {
  return subagents.filter(isRunningSubagent).length
}

/** Heading of the section: "Nest · 2 running" while any subagent is going, otherwise "Nest". */
export function lineageTitle(subagents: readonly Pick<SubagentSummary, 'state'>[]): string {
  const running = countRunningSubagents(subagents)
  return running > 0 ? `Nest · ${running} running` : 'Nest'
}

export interface LineageGroups<T> {
  running: T[]
  finished: T[]
}

/**
 * Running subagents newest first, with those needing input ahead of the rest: they wait on the user.
 * Finished subagents most recently finished first.
 */
export function groupLineageSubagents<T extends LineageSubagent>(subagents: readonly T[]): LineageGroups<T> {
  const running: T[] = []
  const finished: T[] = []
  for (const subagent of subagents) (isRunningSubagent(subagent) ? running : finished).push(subagent)
  running.sort((left, right) => {
    const asking = Number(right.state === 'needs_input') - Number(left.state === 'needs_input')
    return asking || timeOf(right.createdAt) - timeOf(left.createdAt)
  })
  finished.sort((left, right) => timeOf(right.updatedAt) - timeOf(left.updatedAt))
  return { running, finished }
}

/** Running subagents first, then finished ones, each in their group's order. */
export function orderLineageSubagents<T extends LineageSubagent>(subagents: readonly T[]): T[] {
  const { running, finished } = groupLineageSubagents(subagents)
  return [...running, ...finished]
}

/** Label of the folded group of finished subagents: "3 finished", or "3 finished · 1 failed". */
export function finishedGroupLabel(finished: readonly Pick<LineageEntry, 'state' | 'launched'>[]): string {
  const failed = finished.filter((subagent) => subagent.state === 'failed').length
  const launched = finished.filter((subagent) => subagent.launched).length
  const ended = finished.length - launched
  return [ended > 0 ? `${ended} finished` : '', launched > 0 ? `${launched} launched` : '', failed > 0 ? `${failed} failed` : ''].filter(Boolean).join(' · ')
}

export interface LineageSlice<T> {
  visible: T[]
  /** Rows behind the "Show N more" row; zero once expanded or when everything fits. */
  hiddenCount: number
}

export function sliceLineage<T>(ordered: readonly T[], expanded: boolean, limit = LINEAGE_COLLAPSED_COUNT): LineageSlice<T> {
  if (expanded || ordered.length <= limit) return { visible: [...ordered], hiddenCount: 0 }
  return { visible: ordered.slice(0, limit), hiddenCount: ordered.length - limit }
}

export { formatAgo }

const RUNNING_LABELS: Record<string, string> = {
  needs_input: 'Needs input',
  queued: 'Queued',
  starting: 'Starting',
  working: 'Working',
  paused: 'Paused'
}

const FINISHED_LABELS: Record<string, string> = {
  failed: 'Failed',
  stopped: 'Stopped',
  interrupted: 'Interrupted'
}

/** What a subagent waits on: its own subagents when they are known, a wake-up it set, else just "subagents". */
export function waitingLabel(subagent: Pick<SubagentSummary, 'waitingOn' | 'wakeSet'>): string {
  const count = subagent.waitingOn.length
  if (count === 0 && subagent.wakeSet) return 'Waiting for a wake-up'
  return count > 0 ? `Waiting on ${count} ${count === 1 ? 'subagent' : 'subagents'}` : 'Waiting on subagents'
}

/**
 * Muted text on the right of a row: the state while running, otherwise how long ago it finished. A subagent on another
 * computer whose Stop has not reached that computer yet says so: its run there may still be going.
 */
export function lineageStatusLabel(subagent: Pick<LineageEntry, 'state' | 'updatedAt' | 'waitingOn' | 'computer' | 'launched' | 'wakeSet'>, now: number): string {
  if (subagent.computer?.stopRequested) return 'Stop requested'
  if (subagent.state === 'waiting') return waitingLabel(subagent)
  const running = RUNNING_LABELS[subagent.state]
  if (running) return running
  const updated = Date.parse(subagent.updatedAt)
  const ago = Number.isFinite(updated) ? formatAgo(updated, now) : ''
  const prefix = subagent.launched ? 'Launched' : FINISHED_LABELS[subagent.state]
  if (!prefix) return ago || 'Idle'
  return ago ? `${prefix} ${ago}` : prefix
}

/** One-line name for a row: the title with whitespace collapsed. */
export function lineageSubagentName(subagent: Pick<SubagentSummary, 'title'>): string {
  return subagent.title.replace(/\s+/g, ' ').trim() || 'Subagent'
}

/**
 * The model a subagent was asked to run on, by the name the model picker gives it, or null when it inherited its
 * parent's. The provider's icon beside it names the provider, so neither its id (`codex:chatgpt-subscription`) nor
 * Claude's brand is repeated ("Opus 5.5", "GPT-6.1 Sol · High"); a reasoning level the agent chose stays.
 */
export function lineageModelLabel(subagent: Pick<SubagentSummary, 'provider' | 'model' | 'effort'>): string | null {
  if (!subagent.model?.trim()) return null
  return modelLabel(resolveModelChoice({ provider: subagent.provider ?? '', model: subagent.model, effort: subagent.effort }), { short: true }) || null
}

/** The error of a daemon that does not know the method (the code survives the socket; over IPC only the message does). */
function isUnknownMethod(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  if (code === 'method_not_allowed' || code === 'method_not_found' || code === 'method_not_available' || code === 'unknown_method') return true
  // The daemon's own rejection is `Method not allowed: <method>`; over IPC it arrives inside a longer message.
  return /(?:method[ _]not[ _](?:allowed|found|available)|unknown[ _]method)\W+subagents\.stopAll\b/i.test(errorText(error))
}

/**
 * Lineage's Stop all: one call to the daemon (`subagents.stopAll`) that stops every working subagent, each
 * with its own subagents, and never the thread's own turn. Only a daemon that does not have the method (an
 * older one) falls back to stopping each working subagent on its own, which is the same Stop for those
 * subagents but, unlike the call, can wake an idle parent with a notice; that is acceptable there. Any other
 * failure (a timeout, where the call may already have run on the daemon) is not retried from this list.
 */
export async function stopAllSubagents(
  api: { stopAll(threadId: string): Promise<unknown>; abort(threadId: string): Promise<unknown> },
  threadId: string,
  subagents: readonly Pick<SubagentSummary, 'childThreadId' | 'state'>[]
): Promise<void> {
  try {
    await api.stopAll(threadId)
  } catch (error) {
    if (!isUnknownMethod(error)) {
      console.warn('Stop all failed', error)
      return
    }
    await Promise.allSettled(subagents.filter(isRunningSubagent).map((row) => api.abort(row.childThreadId)))
  }
}

/** What a row of Started threads reads from a thread. */
export type LaunchedThread = Pick<Thread, 'id' | 'name' | 'updatedAt' | 'hidden' | 'archivedAt' | 'node' | 'createdByThreadId' | 'startedByBot' | 'startedFrom'>

/**
 * Whether `threadId` started `thread`: it names it as its launcher (`createdByThreadId`; on a row of another computer
 * qualified with that computer, as `threadId` then is), or it is a row of another computer that an agent started from
 * the computer of `threadId` (`startedFrom.agent`, whose thread is named by its id on that computer).
 */
function launchedBy(thread: LaunchedThread, threadId: string): boolean {
  if (thread.createdByThreadId === threadId) return true
  const agent = thread.startedFrom?.agent
  if (!thread.node || !agent) return false
  const launcher = parseQualifiedId(threadId)
  return launcher ? launcher.node === thread.startedFrom!.node && launcher.id === agent.thread : agent.thread === threadId
}

/**
 * The threads `threadId` started with `thread_create`, newest first: here (`createdByThreadId`), and on another computer
 * (a row of that computer whose `startedFrom.agent` names this thread). The person reaches them here, since a thread an
 * agent starts is out of the sidebar unless it was started as independent. The same on a computer that reads both from
 * another: its launcher and its rows are both that computer's. Archived ones are left out, as in the sidebar.
 */
export function launchedThreadsOf<T extends LaunchedThread>(threads: readonly T[], threadId: string): T[] {
  return threads
    .filter((thread) => !thread.archivedAt && !thread.startedByBot && launchedBy(thread, threadId))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
}
