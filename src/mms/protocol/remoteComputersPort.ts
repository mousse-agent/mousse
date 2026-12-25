import type { QualifyContext } from '../../shared/bridge/routedIds'
import type { ComputerStatusKind } from '../../shared/netEngine/computerStatus'
import type { ComputerId } from '../../shared/ref'
/**
 * What remote subagents (issue #469) need from Bridge: the user's other computers and the routed calls
 * that create, drive and read a thread on one of them (`bridge/routed/remoteComputers.ts`). Composed
 * with Bridge; without it no agent can start a subagent on another computer.
 *
 * The calls are those a window of this computer may make (`shared/bridge/routed.ts`), and the other
 * computer applies the same limits to them: its switch for working on its threads, and the permission
 * limit it set for this computer. Results name that computer's threads by its own ids, unqualified.
 */
export interface RemoteComputer {
  /** Its Net node id. */
  node: string
  name: string
  /** Its public id, the same on every computer; absent until it proved one (`EngineComputers.computerOf`). */
  computer?: ComputerId
  /**
   * Its one status kind (`docs/plans/online-status.md`): `online`, `connecting` (a call waits for it), `offline`,
   * `update`, `denied` or `not_used` (paired one way: it uses this computer, which never calls it). A computer of the
   * older networking is online or offline.
   */
  status: ComputerStatusKind
  /** The Mousse version and platform it last said it runs; absent when it never said. */
  version?: string
  platform?: string
}

/** What this computer knows of the other ones by itself: their names and where they stand. Nothing is asked of any. */
export interface ComputerNames {
  /**
   * The user's other computers that run threads, with the ones paired one way (`not_used`), so an agent that names
   * one is told why it can't be used; undefined while the device list cannot be read.
   */
  computers(): RemoteComputer[] | undefined
  /** This computer's own Net node id, when it has one: an id another computer qualifies with it is one of this computer's. */
  self?(): string | undefined
  /** How text sent to `node` names the threads of both computers (`ThreadRouter.outgoing`); read with `outgoingTo`. */
  outgoing?(node: string): QualifyContext
  /** What this computer calls the computer with the public id `computer` (`QualifyContext.placeOf`). */
  placeOf?(computer: string): string | null | undefined
}

/** The agents' way to the other computers. Work gets one from `WorkExit.forStarter` alone. */
export interface RemoteComputersPort {
  /**
   * The qualified ids of the other computers' threads whose id there is `id`, from the lists they share with this one
   * (`RemoteListsPort.locate`): where a plain link written on one of them points. Nothing is asked of any computer.
   */
  locate?(id: string): string[]
  /**
   * The versions of the routed rows `node` takes, read once per link through the routed client: gated on the computer's
   * status as a call is, so a computer connecting is waited for (within the client's own limit). `signal` ends this
   * caller's wait. Throws like `call` when it cannot be asked (offline, needs an update, not letting this one in).
   */
  versions?(node: string, signal?: AbortSignal): Promise<Record<string, number> | undefined>
  /** One routed call to `node`. Throws a `DomainRpcError` a person could read (offline, outdated, refused). */
  call(node: string, method: string, params: Record<string, unknown>, options?: { idem?: string; signal?: AbortSignal }): Promise<unknown>
  /**
   * Whether `node` takes calls marked as an agent's (`ROUTED_AGENT_KEY`) on every row that has the mark. Throws like
   * `call` when the computer cannot be asked (offline, Bridge off), so nothing is decided from a guess.
   */
  takesAgentMark(node: string, signal?: AbortSignal): Promise<boolean>
  /**
   * The project of `node` that is the same Git repository as the folder `projectPath` here: its id, and
   * `weak` when only the root commit matched. Null when it has none, or the folder is not a repository.
   */
  matchProject(node: string, projectPath: string, signal?: AbortSignal): Promise<{ projectId: string; weak: boolean } | null>
  /**
   * The same as `matchProject`, with the projects that may be it when there is no single answer (`candidates`, from a
   * computer that names them; an older one names none). Null when the folder here is not a repository.
   */
  projectCandidates(
    node: string,
    projectPath: string,
    signal?: AbortSignal
  ): Promise<{ match: { projectId: string; weak: boolean } | null; candidates: Array<{ projectId: string; name?: string; weak?: boolean }> } | null>
}

/** How text sent to `node` names threads: as `port` says, else this computer's by its own node. */
export function outgoingTo(port: Pick<ComputerNames, 'self' | 'outgoing'> | undefined, node: string): QualifyContext {
  if (port?.outgoing) return port.outgoing(node)
  const self = port?.self?.()
  return { node, ...(self ? { self } : {}) }
}
