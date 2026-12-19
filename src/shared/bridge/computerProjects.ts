/**
 * Where this computer is with the project list of each of the user's other computers (stage 4 of #2287): one
 * explicit state per computer, kept by the background service (`MergedLists`) and pushed to windows with the project
 * rows, so every picker reads the same answer. The rows themselves stay in the projects list windows already hold.
 */
/** Why a computer's projects could not be read: it refused this one, it is cut off for its version, or anything else. */
export type ProjectListFailure = 'denied' | 'update' | 'error'

/**
 * - `loading`: no list of it yet, or its projects are not matched with this computer's yet. It comes once that computer
 *   is online and answers.
 * - `ready`: its projects are listed and matched. `live` is false for the copy kept from an earlier answer (the
 *   computer is out of reach, or its stream is being opened again).
 * - `failed`: reading them failed and there is no list to show (`code` is the error's code, for a tooltip).
 *
 * `revision` grows with each change of the state or of the computer's rows, across restarts of the service too, so a
 * window keeps the newest of a pushed state and a read one.
 */
export type ComputerProjectList = (
  | { node: string; kind: 'loading'; revision: number }
  | { node: string; kind: 'ready'; revision: number; live: boolean }
  | { node: string; kind: 'failed'; revision: number; failure: ProjectListFailure; code?: string }
) & {
  /**
   * The computer's model-list revision, as its lists last carried it (stage 8 of #2287): it moves when that computer's
   * providers or their models change, and `revision` moves with it, so a window reads that computer's models again.
   * Absent for a computer that does not send one (an older Mousse): its models are read when a composer shows them.
   */
  models?: string
  /**
   * The revision of that computer's Settings → Devices, as its lists last carried it live: it moves when a device's
   * access, a pairing or "Let my other devices work here" changes there, so a window showing that page reads it again.
   * Never the values. Absent for an older Mousse.
   */
  devices?: string
}

export type ProjectListState = DistributiveOmit<ComputerProjectList, 'node' | 'revision' | 'models' | 'devices'>
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** What the service knows of one computer's lists, from which its state follows (`projectListOf`). */
export interface ProjectListFacts {
  /** Cut off for its version: its rows are not shown. */
  hidden: boolean
  /** It blocked this computer or turned sharing off. */
  refused: boolean
  /** A list of it is held: answered in this run, or kept on disk from an earlier one. */
  listed: boolean
  /** Its projects were matched with this computer's at least once since they were listed (or the matches were kept). */
  matched: boolean
  /** What is held is its answer in this run, on a link that is up now. */
  live: boolean
  /** Its lists stream is open and its answer is on the way: an earlier failure no longer says anything. */
  reading: boolean
  /** Why its lists cannot be read now, while they cannot. */
  error?: string
}

/**
 * The one rule from facts to state. A refusal or a version cut-off wins over everything; a list that is held and
 * matched is shown even while the computer cannot be read (it says `live: false`); a failure counts only while
 * nothing can be shown and no answer is on the way.
 */
export function projectListOf(facts: ProjectListFacts): ProjectListState {
  if (facts.hidden || facts.error === 'computer_outdated') return { kind: 'failed', failure: 'update' }
  if (facts.refused) return { kind: 'failed', failure: 'denied', ...(facts.error ? { code: facts.error } : {}) }
  if (facts.listed && facts.matched) return { kind: 'ready', live: facts.live }
  if (facts.error && !facts.reading) return { kind: 'failed', failure: 'error', code: facts.error }
  return { kind: 'loading' }
}

/** Whether two states say the same (the revision aside). */
export function sameProjectList(a: ProjectListState | undefined, b: ProjectListState): boolean {
  if (!a || a.kind !== b.kind) return false
  if (a.kind === 'ready') return a.live === (b as typeof a).live
  if (a.kind === 'failed') return a.failure === (b as typeof a).failure && a.code === (b as typeof a).code
  return true
}

/** Local methods of this computer's windows: read the states, and read one computer's lists again now. Never routed. */
export const BRIDGE_LISTS_METHODS = ['bridge.computerProjects', 'bridge.computerProjects.retry'] as const
export type BridgeListsMethod = (typeof BRIDGE_LISTS_METHODS)[number]

export interface BridgeListsResults {
  'bridge.computerProjects': { computers: ComputerProjectList[] }
  /** The computer's state after the read; none when this computer does not list it. */
  'bridge.computerProjects.retry': { computer?: ComputerProjectList }
}
