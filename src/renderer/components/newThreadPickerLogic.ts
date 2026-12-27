import type { Project, Thread } from '../../shared/types'
import { cannotStartIn, type CannotRun } from '../lib/cannotRun'
import { groupUnavailable } from '../lib/projectPlace'
import { newThreadCheckout, type ProjectGroup } from '../lib/projectGroups'

/** One project card in the New thread picker: a project, wherever its checkouts are. */
export interface PickerCard {
  /** The project's group (`groupProjects`). */
  id: string
  /** The project that names the group, and that a star pins. */
  main: Project
  /**
   * The checkout a thread starts in: the one last picked for a new thread, else the sidebar's (`newThreadCheckout`), or
   * the group's first while none can run one.
   */
  project: Project
  /** "This computer", or the name of the computer that holds `project`. */
  computer: string
  /** The newest update of the project's threads (ISO); absent when it has none. */
  lastUsed?: string
  starred: boolean
  /** Why a thread cannot start there now; absent when it can. */
  unavailable?: CannotRun
}

export interface PickerSections {
  starred: PickerCard[]
  recent: PickerCard[]
}

const byRecent = (a: PickerCard, b: PickerCard) =>
  (b.lastUsed ?? '').localeCompare(a.lastUsed ?? '') ||
  b.main.createdAt.localeCompare(a.main.createdAt) ||
  a.main.name.localeCompare(b.main.name)

/**
 * A folder as its card shows it: a home folder on any computer (macOS, Linux or Windows) as "~", so the part that tells
 * projects apart fits. The shared folders beside the homes (/Users/Shared, C:\Users\Public) are nobody's home and stay.
 * The card's tooltip and the search keep the full path.
 */
export function shortPath(path: string): string {
  return path.replace(/^(?:\/Users\/(?!Shared(?:\/|$))[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\(?!Public(?:\\|$))[^\\]+)(?=[\\/]|$)/, '~')
}

/** Whether every word of the query is in the text: a project's name with one checkout's computer and folder. */
export function matchesQuery(text: string, query: string): boolean {
  const lower = text.toLowerCase()
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean).every((word) => lower.includes(word))
}

/**
 * The picker's cards: starred projects (the sidebar's pinned ones) first, then the rest; each part newest used first,
 * never used last. A project on several computers is one card. The query and `on` (one computer) pick among its
 * checkouts, so searching for a computer's name starts the thread there.
 */
export function pickerSections(
  groups: readonly ProjectGroup[],
  threads: readonly Thread[],
  lastUsed: ReadonlyMap<string, string>,
  computerName: (node: string) => string,
  query: string,
  on: (project: Project) => boolean = () => true,
  /** The project last picked for a new thread. */
  remembered?: string
): PickerSections {
  const nameOf = (project: Project) => (project.node ? computerName(project.node) : 'This computer')
  const cards = groups.flatMap((group): PickerCard[] => {
    const members = group.members.filter((project) => on(project) && matchesQuery(`${group.project.name} ${project.name} ${nameOf(project)} ${project.path}`, query))
    if (members.length === 0) return []
    const shown = { ...group, members }
    const last = members.find((member) => member.id === remembered && !cannotStartIn(member))
    const project = last ?? newThreadCheckout(shown, threads) ?? members[0]!
    return [{
      id: group.id,
      main: group.project,
      project,
      computer: nameOf(project),
      lastUsed: members.map((member) => lastUsed.get(member.id) ?? '').sort().at(-1) || undefined,
      starred: Boolean(group.project.pinnedAt),
      unavailable: groupUnavailable(shown)
    }]
  }).sort(byRecent)
  return { starred: cards.filter((card) => card.starred), recent: cards.filter((card) => !card.starred) }
}

/** Where the highlight starts: the project last picked for a new thread (its group) when it is listed, else the first card. */
export function initialIndex(cards: readonly PickerCard[], rememberedGroupId: string | undefined): number {
  const index = rememberedGroupId ? cards.findIndex((card) => card.id === rememberedGroupId) : -1
  return Math.max(index, 0)
}

export type GridDirection = 'left' | 'right' | 'up' | 'down'

/**
 * Moves the highlight through sections laid out as grids of `columns`. Left and right step through the cards in order,
 * across sections. Up and down keep the column, landing on the nearest card of a shorter row and crossing into the
 * section above or below; at the first or last row of all, the highlight stays.
 */
export function gridMove(sizes: readonly number[], index: number, direction: GridDirection, columns: number): number {
  const total = sizes.reduce((sum, size) => sum + size, 0)
  if (total === 0) return 0
  if (direction === 'left') return Math.max(index - 1, 0)
  if (direction === 'right') return Math.min(index + 1, total - 1)
  let section = 0
  let start = 0
  while (section < sizes.length - 1 && index >= start + sizes[section]!) {
    start += sizes[section]!
    section += 1
  }
  const position = index - start
  const column = position % columns
  const size = sizes[section]!
  if (direction === 'down') {
    if (position + columns < size) return index + columns
    // A shorter last row below: its last card.
    const lastRowStart = Math.floor((size - 1) / columns) * columns
    if (position < lastRowStart) return start + size - 1
    let nextStart = start + size
    for (let next = section + 1; next < sizes.length; next += 1) {
      if (sizes[next]! > 0) return nextStart + Math.min(column, sizes[next]! - 1)
      nextStart += sizes[next]!
    }
    return index
  }
  if (position >= columns) return index - columns
  let previousEnd = start
  for (let previous = section - 1; previous >= 0; previous -= 1) {
    const previousSize = sizes[previous]!
    const previousStart = previousEnd - previousSize
    if (previousSize > 0) {
      const lastRowStart = Math.floor((previousSize - 1) / columns) * columns
      return previousStart + Math.min(lastRowStart + column, previousSize - 1)
    }
    previousEnd = previousStart
  }
  return index
}
