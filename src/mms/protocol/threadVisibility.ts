import { readStarter, type Starter } from '../../shared/access'
import type { Project, Thread, ThreadActivitySnapshot } from '../../shared/types'
import { isLocalOnlyThread, visibleThreads } from '../../shared/threadLineage'
import { withProjectOrigin } from '../sourceControl/projectOrigin'
import { otherComputersSee, type ThreadSharingSource } from '../data/localOnlyThreads'
import type { RemoteListsPort } from './remoteListsPort'
import type { ProtocolClientType, DaemonProtocolEvent, ThreadRowEventData } from './types'

/**
 * Which threads a client is shown. The thread inventory is always complete; this is the one place
 * that decides who sees subagent threads. Only the desktop app does, and a routed call from another
 * of the user's computers (the same app): it needs them to fold each under its
 * parent (Lineage, sidebar roll-up). Every other client (CLI, linked phones, tests,
 * unknown) gets lists without subagent threads. A client with no connection at all, such as a
 * phone's backend, is one of those.
 */
export function connectionSeesSubagents(connection: { readonly clientType?: ProtocolClientType } | undefined): boolean {
  return connection?.clientType === 'gui' || connection?.clientType === 'bridge'
}

/**
 * Whether the caller is on this computer: the desktop app or the CLI. Every other caller (another of the
 * user's computers through Bridge, a linked phone, which has no connection at all) is never shown a private
 * thread (`Thread.localOnly`).
 */
export function connectionIsLocal(connection: { readonly clientType?: ProtocolClientType } | undefined): boolean {
  return connection?.clientType === 'gui' || connection?.clientType === 'cli'
}

/** Which devices start what a request asks for: the computer it came from and those it named, or this one. */
export function starterOfCaller(connection: { readonly clientType?: ProtocolClientType; readonly bridgeCaller?: { readonly node: string; readonly starter?: Starter } } | undefined): Starter {
  if (connection?.bridgeCaller) return connection.bridgeCaller.starter ?? readStarter(connection.bridgeCaller.node)
  return connectionIsLocal(connection) ? 'local' : 'unknown'
}

/**
 * `threads` without the private ones unless the caller is on this computer. `see` is the store's own check
 * (`otherComputersSee`), which also finds a private root in the trash; without it only `inventory` is looked in.
 */
export function withoutLocalOnlyFor<T extends Pick<Thread, 'id' | 'localOnly' | 'lineage'>>(
  connection: { readonly clientType?: ProtocolClientType } | undefined,
  threads: readonly T[],
  inventory: readonly Pick<Thread, 'id' | 'localOnly'>[] = threads as unknown as readonly Pick<Thread, 'id' | 'localOnly'>[],
  see?: (threadId: string, row?: Partial<Thread>) => boolean
): T[] {
  if (connectionIsLocal(connection)) return [...threads]
  return threads.filter((thread) => !isLocalOnlyThread(thread, inventory) && (!see || see(thread.id, thread)))
}

/** `threads` without a personal bot's threads (`Thread.botOwned`): no client lists them; the bot's chat shows them. */
export function withoutBotThreads<T extends Pick<Thread, 'botOwned'>>(threads: readonly T[]): T[] {
  return threads.filter((thread) => !thread.botOwned)
}

/**
 * `threads` as `connection` should see them. `inventory` is the complete list parents are looked up
 * in; give it whenever `threads` is a slice (one project), so a slice never makes a parent look
 * missing and a subagent look orphaned. Filtering happens here, before any limit a caller applies.
 */
export function visibleThreadsFor(
  connection: { readonly clientType?: ProtocolClientType } | undefined,
  threads: readonly Thread[],
  inventory: readonly Thread[] = threads,
  see?: (threadId: string, row?: Partial<Thread>) => boolean
): Thread[] {
  const shared = withoutLocalOnlyFor(connection, withoutBotThreads(threads), inventory, see)
  return connectionSeesSubagents(connection) ? shared : visibleThreads(shared, inventory)
}

/** What a handler knows of its caller: who it is, and the merged lists of the profile it runs in. */
export interface ListedContext {
  readonly connection?: { readonly clientType?: ProtocolClientType }
  readonly mms?: { readonly remoteLists?: RemoteListsPort; readonly threads?: ThreadSharingSource }
}

/**
 * `visibleThreadsFor` for a handler: the same threads, and for a window the rows of the user's other
 * computers after them. Every result a handler returns as the list of threads, and every event of the
 * list, goes through this, so a local rename or create never drops the rows of other computers. Give
 * `scope` when `threads` is one project's (or the standalone) slice, so only that group's remote rows
 * are added. The command line gets them only when it asks (`otherComputers`), so a command that picks "the open
 * thread" from the list still picks one of this computer's.
 */
export function listedThreadsFor(
  ctx: ListedContext,
  threads: readonly Thread[],
  inventory: readonly Thread[] = threads,
  scope?: { projectId: string | null },
  options: { otherComputers?: boolean } = {}
): Thread[] {
  const store = ctx.mms?.threads
  const local = visibleThreadsFor(ctx.connection, threads, inventory, store && !connectionIsLocal(ctx.connection) ? otherComputersSee(store) : undefined)
  const type = ctx.connection?.clientType
  if (type !== 'gui' && !(type === 'cli' && options.otherComputers)) return local
  const remote = ctx.mms?.remoteLists?.threads(scope)
  return remote?.length ? [...local, ...remote] : local
}

/** This computer's projects and, for a window, those of its other computers after them. */
export function listedProjectsFor(ctx: ListedContext, projects: readonly Project[]): Project[] {
  if (ctx.connection?.clientType !== 'gui') return [...projects]
  const remote = ctx.mms?.remoteLists?.projects()
  return [...projects.map(withProjectOrigin), ...(remote ?? [])]
}

/** Rows that are not another computer's: the ones an event or result of this computer wrote itself. */
const ownRows = <T extends { node?: string }>(rows: readonly T[]): T[] => rows.filter((row) => !row.node)

/**
 * The event as a window should see it, with the other computers' rows added to the lists it carries
 * (`threads.updated`, `projects.updated`) and their statuses to the activity snapshot. Undefined for any other event.
 */
function withRemoteLists(event: DaemonProtocolEvent, remote: RemoteListsPort): DaemonProtocolEvent | undefined {
  const data = event.data
  switch (event.type) {
    case 'threads.updated': {
      const rows = remote.threads()
      if (Array.isArray(data)) return { ...event, data: [...ownRows(data as Thread[]), ...rows] }
      if (data && typeof data === 'object' && Array.isArray((data as { threads?: unknown }).threads))
        return { ...event, data: { ...data, threads: [...ownRows((data as { threads: Thread[] }).threads), ...rows] } }
      return undefined
    }
    case 'projects.updated': {
      if (data && typeof data === 'object' && Array.isArray((data as { projects?: unknown }).projects))
        return {
          ...event,
          data: {
            ...data,
            projects: [...ownRows((data as { projects: Project[] }).projects).map(withProjectOrigin), ...remote.projects()],
            // Where this computer is with each other computer's list, taken by the window with the rows.
            ...(remote.projectLists ? { computers: remote.projectLists() } : {})
          }
        }
      return undefined
    }
    // A thread's own activity event also carries the whole map, which a window takes as the state of every thread.
    case 'activity':
    case 'activity.snapshot': {
      const activity = (data as { activity?: unknown } | null)?.activity
      if (!activity || typeof activity !== 'object' || Array.isArray(activity)) return undefined
      return { ...event, data: { ...(data as object), activity: { ...(activity as ThreadActivitySnapshot), ...remote.activity() } } }
    }
    default:
      return undefined
  }
}

/**
 * A `threads.updated` event without a personal bot's threads, and a `threads.row` of one as its removal, for every
 * client; any other event as it is.
 */
function withoutBotThreadRows(event: DaemonProtocolEvent): DaemonProtocolEvent {
  if (event.type === 'threads.row') {
    const row = event.data as ThreadRowEventData | null
    return row?.thread?.botOwned ? { ...event, data: { removed: row.thread.id, version: row.version } } : event
  }
  if (event.type !== 'threads.updated') return event
  const data = event.data
  const rows = Array.isArray(data) ? (data as Thread[]) : (data as { threads?: unknown } | null)?.threads
  if (!Array.isArray(rows) || !rows.some((thread: Thread) => thread.botOwned)) return event
  return { ...event, data: Array.isArray(data) ? withoutBotThreads(rows) : { ...(data as object), threads: withoutBotThreads(rows) } }
}

/**
 * A pushed `threads.updated` event as one client should receive it. The event in the replay ring
 * carries the complete inventory of this computer; each client gets its own projection, applied when the
 * event is delivered, buffered or replayed. A window also gets the other computers' rows (`remote`).
 * Other events, and events for clients that see subagents, are returned as they are.
 */
export function projectEventFor(
  clientType: ProtocolClientType | undefined,
  stored: DaemonProtocolEvent,
  remote?: RemoteListsPort
): DaemonProtocolEvent {
  const event = withoutBotThreadRows(stored)
  if (clientType === 'gui' && remote) {
    const merged = withRemoteLists(event, remote)
    if (merged) return merged
  }
  if (event.type !== 'threads.updated' || connectionSeesSubagents({ clientType })) return event
  const data = event.data
  if (Array.isArray(data)) return { ...event, data: visibleThreads(data as Thread[]) }
  if (data && typeof data === 'object' && Array.isArray((data as { threads?: unknown }).threads)) {
    return { ...event, data: { ...data, threads: visibleThreads((data as { threads: Thread[] }).threads) } }
  }
  return event
}
