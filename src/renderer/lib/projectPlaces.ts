import type { Project } from '../../shared/types'
import type { ProjectGroup } from './projectGroups'

/**
 * The places of the Projects tab's rows. Projects with the most threads are on top and those with none at the end, but
 * a project keeps its place for a day: the list is sorted again only while nobody is looking at it (`useProjectSort`),
 * so no row moves under the pointer because a thread started or was archived.
 */
export interface ProjectPlaces {
  /** Project group ids, top first, as they were last sorted or dragged. */
  order: string[]
  /** The ones the person dragged: sorting leaves them where they were put. */
  dragged: string[]
  /** When the list was last sorted by threads; 0 before the first time. */
  sortedAt: number
}

export const NO_PROJECT_PLACES: ProjectPlaces = { order: [], dragged: [], sortedAt: 0 }

const SORT_EVERY_MS = 24 * 60 * 60_000
/** The window untouched for this long: the person is away from it, even when it is still on a screen. */
const AWAY_AFTER_MS = 30 * 60_000

type Placed = Pick<ProjectGroup<Pick<Project, 'id' | 'node' | 'pinnedAt'>>, 'id' | 'project'>

/**
 * The groups in their places: pinned ones first, then the rest. One with no place yet goes on top when it was added on
 * this computer, where the person is about to use it, and last when it came with another computer.
 */
export function placeProjects<G extends Placed>(groups: readonly G[], order: readonly string[]): G[] {
  const places = new Map(order.map((id, index) => [id, index]))
  const placeOf = (group: G) => places.get(group.id) ?? (group.project.node ? order.length : -1)
  return [...groups].sort((a, b) => Number(Boolean(b.project.pinnedAt)) - Number(Boolean(a.project.pinnedAt)) || placeOf(a) - placeOf(b))
}

/** The placed groups' ids with the most threads first. Equal ones keep their order, and one that `stays` its exact place. */
export function sortByThreads<G extends Placed>(placed: readonly G[], threadsIn: (id: string) => number, stays: (group: G) => boolean): string[] {
  const moving = placed.filter((group) => !stays(group)).sort((a, b) => threadsIn(b.id) - threadsIn(a.id))
  return placed.map((group) => (stays(group) ? group : moving.shift()!).id)
}

/** Whether the list may be sorted now: the first time at once, later a day after the last time and with the person away. */
export function projectSortDue(input: { sortedAt: number; now: number; lastUsedAt: number; windowHidden: boolean }): boolean {
  if (!input.sortedAt) return true
  return input.now - input.sortedAt >= SORT_EVERY_MS && (input.windowHidden || input.now - input.lastUsedAt >= AWAY_AFTER_MS)
}

/** The places saved with a profile's workspace, or none when they cannot be read. */
export function readProjectPlaces(saved: unknown): ProjectPlaces {
  const { order, dragged, sortedAt } = (saved ?? {}) as Partial<Record<keyof ProjectPlaces, unknown>>
  const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
  return { order: ids(order), dragged: ids(dragged), sortedAt: typeof sortedAt === 'number' ? sortedAt : 0 }
}
