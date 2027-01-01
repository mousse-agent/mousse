import type {
  Project,
  Thread,
  ThreadActivitySnapshot,
  ThreadSearchResult,
  ThreadSearchSkipped
} from '../../shared/types'
import type { ComputerProjectList } from '../../shared/bridge/computerProjects'

/**
 * What the protocol handlers and the server need from the merged lists of the user's other computers
 * (`bridge/routed/RemoteLists.ts`). The lists are composed with Bridge; a profile without them lists
 * only its own threads. Every row here names its thread and project with qualified ids (`<node>:<id>`)
 * and carries `node`.
 */
export interface RemoteListsPort {
  /**
   * The rows of other computers' threads. With `scope`, only those that belong to a project (a project
   * of another computer, or this computer's project that one of them matches by Git history) or, with
   * `null`, to no project. Empty while routing is off.
   */
  threads(scope?: { projectId: string | null }): Thread[]
  /**
   * The qualified ids of the other computers' threads whose own id there is `id`, as their lists hold them now (a computer
   * that went offline keeps its last list). Only what those computers share with this one: never a private thread of theirs.
   */
  locate?(id: string): string[]
  /** The projects of other computers, with `sameAs` where this computer has the same repository. */
  projects(): Project[]
  /** Where this computer is with each other computer's project list: loading, ready or failed (`ComputerProjectList`). */
  projectLists?(): ComputerProjectList[]
  /** The status of the other computers' threads that are not idle, by qualified thread id. */
  activity(): ThreadActivitySnapshot
  /** Whether the lists of `node` are what it shows now, and not an earlier copy of them or none. */
  live(node: string): boolean
  /** The name a listed computer goes by (its Net node id), when it is listed. */
  computerName?(node: string): string | undefined
  /**
   * The matches on other computers for a search, each computer asked with a short deadline. A newer search
   * from the same connection ends the older one's calls. `perThread` (the sidebar's filter) names one message hit per
   * thread and is a search of its own: it neither ends nor is ended by the window's other search. `titlesOnly` (the
   * composer's `#` list) matches thread titles only, archived ones too, and is a search of its own as well.
   */
  search(
    connection: string | undefined,
    query: string,
    limit: number,
    options?: { perThread?: boolean; titlesOnly?: boolean }
  ): Promise<{ results: ThreadSearchResult[]; skipped: ThreadSearchSkipped[] }>
  /**
   * A drag in the sidebar: the rows of other computers among `orderedIds` (qualified ids of the group, in the
   * order the person left them) take the places that keep the group in that order. The rows of this
   * computer must already have their new order.
   */
  reorder(orderedIds: readonly string[]): void
}
