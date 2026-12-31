/**
 * The lists view (`docs/plans/live-views.md`): a computer's projects, threads and bots as its user's other
 * devices list them, and how a change is taken into them. The phone app keeps a copy of this file.
 */
import type { BotChip, BotSummary } from '../bots/personal/chat'
import type { Project, Thread } from '../types'
import type { LiveChange } from './live'

export type ListsStatusState =
  | 'processing'
  | 'awaiting_input'
  | 'completed'
  | 'failed'
  | 'waiting'
  | 'paused'

export interface ListsStatus {
  state: ListsStatusState
  /** When the current turn started, for "Working 3m". */
  since?: string
  error?: string
}

/**
 * What the computer running a thread says about the thread's state. They are the marks its own `activity` events carry
 * (`protocol/server.ts`), so another device announces the thread's status as this one does:
 * - `scheduled`: the thread's last turn was a scheduled occurrence's. Its end is the automation's to announce.
 * - `stoppedByPerson`: a person stopped the thread (stopped, idle). It is not announced as stopped.
 * - `finished`: the thread finished and was seen there at once (idle). It is announced as finished, not as stopped.
 * - `supervised`: the thread waits on the bot that started it (awaiting input). No one is pinged.
 */
export interface ListsMarks {
  scheduled?: true
  stoppedByPerson?: true
  finished?: true
  supervised?: true
}

export type ListsProject = Pick<
  Project,
  | 'id'
  | 'name'
  | 'path'
  | 'order'
  | 'pinnedAt'
  | 'repositoryOrigin'
  | 'checkoutOf'
  | 'threadDefaults'
  | 'quickActionsVersion'
  | 'repositories'
  | 'iconOff'
  | 'iconPath'
> & {
  /** Its folder is gone on this computer: the others mark it so, and start nothing there. */
  folderMissing?: true
}

/** One thread, subagents included: its place in the tree, what it runs with, who started it and what it does now. */
export type ListsThread = Pick<
  Thread,
  'id' | 'name' | 'projectId' | 'createdAt' | 'updatedAt' | 'order' | 'pinnedAt' | 'archivedAt' | 'startedAt' | 'worktreeEnabled'
> &
  Partial<
    Pick<
      Thread,
      | 'expiresAt'
      | 'expiryStopsRun'
      /** Out of the sidebar there as here: "My threads" leaves it out, All lists it. */
      | 'hidden'
      | 'muted'
      | 'hide'
      /** The bot that started it; "a bot", with no launcher, for a reader that may not see that bot. */
      | 'startedByBot'
      | 'answeredAs'
      /** Secret cards still open: the thread waits for the person there. */
      | 'openSecretRequests'
      | 'lineage'
      | 'permissionMode'
      | 'modelOverride'
      | 'settingsRevision'
      | 'startedFrom'
      | 'sentFrom'
      /** Only `provisional`: a title still being named shows dimmed. */
      | 'titleSource'
      | 'createdByThreadId'
      | 'native'
      | 'runsOn'
      | 'firstSendPending'
      | 'goal'
      /** The pull requests its row there counts, with their state and checks. */
      | 'pullRequests'
      /** Why its last message did not start: the chat and the row there say it, and offer Retry, as here. */
      | 'setupFailure'
    >
  > & {
    /** Absent for an idle thread. */
    status?: ListsStatus
    marks?: ListsMarks
  }

/** One of the owner's personal bots the reader reaches, as the Bots list has it, and the live chip of its working turn. */
export type ListsBot = BotSummary & {
  activity?: BotChip
  /** What the bot said it is doing now in its working turn, beside its typing dots. */
  status?: string
}

/** A message a thread there keeps for the reader's thread that started it (`message_parent`): the reader fetches it. */
export interface WaitingMessage {
  threadId: string
  messageId: string
}

/** The whole state. Threads archived more than 30 days ago are not in it: the Archive page asks for them. */
export interface ListsState {
  projects: ListsProject[]
  threads: ListsThread[]
  /** Oldest first; empty when the profile's bots are unavailable or none is shared with the reader. */
  bots: ListsBot[]
  /** Moves when the computer's providers or their models change, so a reader reads its models again then. */
  models?: string
  /** Moves when the computer's Settings → Devices change; never the values. */
  devices?: string
  /**
   * Moves when the computer made, joined, left or deleted a Group, so the reader asks Plus for its Groups again, and when
   * a Group bot that it runs changed. Random:
   * it says nothing of a Group. Only for a reader on the same Mousse ID.
   */
  groups?: string
  /** What waits for the reader, oldest first; beside the thread rows, which leave some threads out. */
  waiting?: WaitingMessage[]
  /** Moves when Voice Learning's switch or model changes, so the reader asks for them again (`speech.learning`). */
  voiceLearning?: string
}

/** One change of the lists: a thread's row (none: it left the lists), or one of the other parts, whole. */
export type ListsChange =
  | { type: 'lists.thread'; data: { id: string; thread?: ListsThread } }
  | { type: 'lists.projects'; data: ListsProject[] }
  | { type: 'lists.bots'; data: ListsBot[] }
  | { type: 'lists.models'; data: string | null }
  | { type: 'lists.devices'; data: string | null }
  | { type: 'lists.groups'; data: string | null }
  | { type: 'lists.waiting'; data: WaitingMessage[] }
  | { type: 'lists.voiceLearning'; data: string | null }

/** The lists after `changes`. `held` is left as it is, and what did not change keeps its object. */
export function applyLists(held: ListsState, changes: readonly LiveChange[]): ListsState {
  const next: ListsState = { ...held }
  let threads: Map<string, ListsThread> | undefined
  for (const change of changes as readonly ListsChange[]) {
    switch (change.type) {
      case 'lists.thread':
        threads ??= new Map(held.threads.map((thread) => [thread.id, thread]))
        if (change.data.thread) threads.set(change.data.id, change.data.thread)
        else threads.delete(change.data.id)
        break
      case 'lists.projects':
        next.projects = change.data
        break
      case 'lists.bots':
        next.bots = change.data
        break
      case 'lists.models':
        next.models = change.data ?? undefined
        break
      case 'lists.devices':
        next.devices = change.data ?? undefined
        break
      case 'lists.groups':
        next.groups = change.data ?? undefined
        break
      case 'lists.waiting':
        next.waiting = change.data
        break
      case 'lists.voiceLearning':
        next.voiceLearning = change.data ?? undefined
        break
    }
  }
  if (threads) next.threads = [...threads.values()]
  return next
}
