/** Who may do what on this computer, and what somebody who may only read gets (`docs/plans/access-by-person.md`). */
import type { AppletSubmission } from './applets'
import { isId, type NodeId } from './net/ids'
import type { ChatMessage, Project, Task, Thread, ThreadSearchResult } from './types'

export const ME = 'me'
export type PersonId = string
/** null = all projects. A null inside the list = threads in no project. */
export type ProjectScope = readonly (string | null)[] | null
export interface Person {
  readonly id: PersonId
  readonly name: string
  readonly level: 'off' | 'read' | 'full'
  readonly projects: ProjectScope
}

// ---- What a reader gets, all of it. The phone app keeps a copy.

/** `order`: its place among the projects the reader sees, so it doesn't tell how many others there are. */
export type ReaderProject = Pick<Project, 'id' | 'name' | 'order'>
/** `projectId` of a subagent: that of the thread at the top of its family. */
export type ReaderThread = Pick<Thread, 'id' | 'name' | 'projectId' | 'createdAt' | 'updatedAt'> & { working: boolean }
/** `size` is 0 where it isn't known. An applet is one too, of the type `READER_APPLET_MIME`. */
export type ReaderAttachment = { id: string; name: string; mime: string; size: number }
export type ReaderMessage = Pick<ChatMessage, 'id' | 'role' | 'content' | 'timestamp'> & {
  attachments?: readonly ReaderAttachment[]
}
/** The live view `lists`. Its changes are `lists.thread` and `lists.projects`, taken in by `applyLists`. */
export interface ReaderLists {
  kind: 'reader'
  projects: readonly ReaderProject[]
  threads: readonly ReaderThread[]
}

/** `before`: the older messages are asked for with it. */
export interface ReaderMessages {
  messages: readonly ReaderMessage[]
  earlier?: { before: string }
}
/**
 * The live view `thread`. Its changes are `thread.message`, `thread.message-updated` and `thread.metadata`, and its
 * notices `subagents.updated` and `tasks.updated`, which say only that these are to be read again.
 * A piece of a reply comes once it is finished; until then only `working` says that something goes on.
 */
export interface ReaderThreadState extends ReaderMessages {
  kind: 'reader'
  thread: ReaderThread
}
export type ReaderSearchResult = Pick<ThreadSearchResult, 'threadId' | 'threadName' | 'projectId' | 'matchType' | 'snippet' | 'messageId'>
/** One that has started. */
export interface ReaderRun {
  id: string
  status: string
  requestedAt: string
  startedAt: string
  completedAt: string | null
}
export type ReaderTask = Pick<Task, 'id' | 'description' | 'status' | 'createdAt'>
export type ReaderApplet = Pick<AppletSubmission, 'title' | 'description' | 'html' | 'css' | 'js' | 'data'>
export const READER_APPLET_MIME = 'application/x-mousse-applet'

// ---- Who started it.

/** Where work came from: started here, another computer, or not known. Whose that computer is gets looked up. */
export type Starter = 'local' | 'unknown' | NodeId

/** A starter as it was saved; anything that isn't one reads as `unknown`. */
export function readStarter(value: unknown): Starter {
  return value === 'local' || isId('node', value) ? value : 'unknown'
}

/** The starter of work with several causes: theirs when they all have the same one, else `unknown`. */
export function commonStarter(starters: readonly Starter[]): Starter {
  const [first, ...rest] = starters
  return first !== undefined && rest.every((starter) => starter === first) ? first : 'unknown'
}
