import type { Thread } from '../../shared/types'
import { qualifyId } from '../../shared/threadRef'
import { isThreadUserHidden } from '../../shared/threadHide'
import { foldText } from '../commands/paletteRank'

/**
 * The sidebar's thread filter (`ThreadFilterBar`): which threads its Projects and Threads tabs list.
 *
 * - `show`: My threads (not kept out of the sidebar by the agent or bot that started them, `Thread.hidden`), Bot threads
 *   (those one of the owner's bots started, hidden or not), or All (hidden threads too).
 * - `botIds`: only the threads those bots started, hidden or not, whatever `show` says, and those answered as one of them
 *   (`Thread.answeredAs`: a Quick chat, Meeting notes); empty keeps all. These are the owner's own threads, so Bot
 *   threads leaves them out.
 * - `projectIds`: only the threads of those project groups (`groupProjects`); `null` keeps all, threads in no project too,
 *   and an empty list keeps none.
 * - `computerIds`: only the threads running on those computers (`LOCAL_COMPUTER_ID` for this computer, or node ids); empty keeps all.
 * - `hidden`: only threads the user hid and no bot started. Bot-started threads stay in Bot threads.
 * - `archived`: the list holds archived threads instead of the others.
 * - `query`: each word must be in the thread's title, its project's name, the name of the bot that started it or that it
 *   is answered as, or its computer's name; or what
 *   is typed, as a whole, is in one of the thread's messages (`ThreadFilterContext.messageMatches`).
 */
export type ThreadShow = 'mine' | 'bots' | 'all'

/** The filter value for threads that run on this computer (`!thread.node`). */
export const LOCAL_COMPUTER_ID = 'local'

export interface ThreadFilter {
  query: string
  show: ThreadShow
  projectIds: readonly string[] | null
  botIds: string[]
  computerIds: string[]
  archived: boolean
  hidden: boolean
}

export const SHOW_LABELS: Record<ThreadShow, string> = { mine: 'My threads', bots: 'Bot threads', all: 'All' }

/** What a thread is matched against, besides its own fields. */
export interface ThreadFilterContext {
  /** The sidebar group, including No project for absent or removed projects. */
  groupOf(projectId: string | undefined): string
  projectName(projectId: string): string | undefined
  botName(botId: string): string | undefined
  /** The computer a thread runs on; omitted when only this computer is in use. */
  computerName?(node: string | undefined): string | undefined
  /** This computer's node, to name the bot of a thread of another computer as the Bots list does (`startedBotIdHere`). */
  self?: string
  /** Threads with a message (one people typed, or an agent's reply) that holds the query; found by the service. */
  messageMatches?: ReadonlySet<string>
}

/** The query's words, folded (lower case, accents removed). */
export function queryWords(query: string): string[] {
  return foldText(query).split(/\s+/).filter(Boolean)
}

/**
 * A bot of the computer `node` (undefined: this one) as this computer's Bots list names it. The same rule as
 * `botIdHere` in `computers.ts`, kept here so this module stays free of the stores.
 */
function botOn(node: string | undefined, botId: string, self: string | undefined): string {
  return !node || node === self ? botId : qualifyId(node, botId)
}

type BotRow = Pick<Thread, 'node'> & { startedByBot?: { botId: string; node?: string }; answeredAs?: { botId: string } }

/**
 * The bot that started `thread`, as this computer's Bots list names it: its own id for a bot of this computer, else
 * `<node>:<botId>`. The bot lives on the computer `startedByBot.node` names, else on the computer that runs the thread:
 * a row of another computer names that computer's bot by its id there. Undefined when no bot started it, or the thread
 * says only "a bot" (no id).
 */
export function startedBotIdHere(thread: BotRow, self: string | undefined): string | undefined {
  const started = thread.startedByBot
  return started?.botId ? botOn(started.node ?? thread.node, started.botId, self) : undefined
}

/** The bot a thread is answered as (`Thread.answeredAs`), a bot of the computer that runs it, as the Bots list names it. */
export function answeredBotIdHere(thread: BotRow, self: string | undefined): string | undefined {
  const answered = thread.answeredAs
  return answered?.botId ? botOn(thread.node, answered.botId, self) : undefined
}

/** Whether a thread is in the filter's scope; `archived` is not looked at (the lists split on it themselves). */
export function threadInFilter(thread: Thread, filter: ThreadFilter, context: ThreadFilterContext): boolean {
  const bot = thread.startedByBot
  const answered = thread.answeredAs
  const botId = startedBotIdHere(thread, context.self)
  const answeredBotId = answeredBotIdHere(thread, context.self)
  const words = queryWords(filter.query)
  if (filter.hidden) {
    if (bot || !isThreadUserHidden(thread)) return false
  } else if (!words.length && !thread.archivedAt && isThreadUserHidden(thread)) {
    const listingBotThreads = bot && (filter.show === 'bots' || filter.botIds.length > 0)
    if (!listingBotThreads) return false
  }
  if (filter.botIds.length > 0) {
    if (!(botId && filter.botIds.includes(botId)) && !(answeredBotId && filter.botIds.includes(answeredBotId))) return false
  } else if (filter.show === 'mine' && !filter.hidden && !words.length) {
    // A thread an agent or a bot keeps out of the sidebar is not listed, unless it is archived, hidden view is on, or searching.
    if (thread.hidden && !thread.archivedAt) return false
  } else if (filter.show === 'bots' && !bot) {
    return false
  }
  if (filter.projectIds !== null && !filter.projectIds.includes(context.groupOf(thread.projectId))) return false
  if (filter.computerIds.length > 0) {
    const computer = thread.node ?? LOCAL_COMPUTER_ID
    if (!filter.computerIds.includes(computer)) return false
  }
  if (!words.length) return true
  const haystack = foldText([
    thread.name,
    thread.projectId ? context.projectName(thread.projectId) : undefined,
    bot ? ((botId && context.botName(botId)) || bot.name) : undefined,
    answered ? ((answeredBotId && context.botName(answeredBotId)) || answered.name) : undefined,
    context.computerName?.(thread.node)
  ].filter(Boolean).join('\n'))
  return words.every((word) => haystack.includes(word)) || context.messageMatches?.has(thread.id) === true
}

/**
 * The Threads tab's projects after a pick, worked out from `projectIds` as the menu shows them (by group, so a project
 * whose group changed still unticks): a project ticks or unticks (`add`, a search suggestion, only ticks), and `null`
 * ("All projects") unticks them all when all are kept, else keeps them all. Keeping every one of `allProjectIds` is all
 * projects (`null`), including the No project group.
 */
export function pickProjects(
  projectIds: readonly string[] | null,
  picked: string | null,
  allProjectIds: readonly string[],
  add = false
): readonly string[] | null {
  const allKept = projectIds === null || allProjectIds.every((id) => projectIds.includes(id))
  if (picked === null) return allKept && allProjectIds.length > 0 ? [] : null
  if (add && projectIds === null) return [picked]
  const current = projectIds ?? allProjectIds
  if (add && current.includes(picked)) return projectIds
  const next = current.includes(picked) ? current.filter((id) => id !== picked) : [...current, picked]
  return allProjectIds.length > 0 && allProjectIds.every((id) => next.includes(id)) ? null : next
}

/**
 * `picked` (groups, from `pickProjects`) as the ids to keep: a group that stays picked keeps the ids it was picked by, so
 * a project of another computer is still picked when the checkout here that named its group goes again.
 */
export function keepPickedIds(
  picked: readonly string[] | null,
  stored: readonly string[] | null,
  groupOf: (projectId: string) => string
): readonly string[] | null {
  if (picked === null || stored === null) return picked
  return picked.flatMap((group) => {
    const kept = stored.filter((id) => groupOf(id) === group)
    return kept.length ? kept : [group]
  })
}

/** Whether anything narrows the list beyond the default (My threads, nothing typed). */
export function filterNarrows(filter: ThreadFilter): boolean {
  return filter.show !== 'mine' || filter.botIds.length > 0 || filter.projectIds !== null || filter.computerIds.length > 0 || filter.archived || filter.hidden || queryWords(filter.query).length > 0
}

export interface FilterOption {
  id: string
  name: string
  /** When its newest thread was updated (ISO), for "Recent". */
  lastUsed?: string
}

/** How many options "Recent" holds, and the shortest list that gets one. */
export const RECENT_OPTIONS = 3
const RECENT_FROM = 6

/**
 * A sub-list's options for what was typed in its search line: the most recently used first under "Recent" (when the list is
 * long enough to need it and nothing is typed), then the rest by name. Typed text keeps the names that contain it, those
 * that start with it first.
 */
export function orderOptions<T extends FilterOption>(options: readonly T[], search: string): { recent: T[]; rest: T[] } {
  const needle = search.trim().toLowerCase()
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  if (needle) {
    const matching = options.filter((option) => option.name.toLowerCase().includes(needle))
    const starts = (option: T) => (option.name.toLowerCase().startsWith(needle) ? 0 : 1)
    return { recent: [], rest: matching.sort((a, b) => starts(a) - starts(b) || byName(a, b)) }
  }
  if (options.length < RECENT_FROM) return { recent: [], rest: [...options].sort(byName) }
  const recent = options.filter((option) => option.lastUsed)
    .sort((a, b) => (b.lastUsed ?? '').localeCompare(a.lastUsed ?? ''))
    .slice(0, RECENT_OPTIONS)
  const shown = new Set(recent.map((option) => option.id))
  return { recent, rest: options.filter((option) => !shown.has(option.id)).sort(byName) }
}

export type FilterSuggestion = { kind: 'project' | 'bot' | 'computer'; id: string; name: string }

/** At most this many projects, bots, and computers are suggested above the list while typing. */
export const SUGGESTIONS_PER_KIND = 2

/**
 * The projects, bots and computers whose names hold the typed text, suggested above the list: picking one makes it a
 * filter. Not those already filtered on.
 */
export function filterSuggestions(
  query: string,
  filter: ThreadFilter,
  projects: readonly FilterOption[],
  bots: readonly FilterOption[],
  computers: readonly FilterOption[] = []
): FilterSuggestion[] {
  if (!query.trim()) return []
  const pick = (kind: FilterSuggestion['kind'], options: readonly FilterOption[], selected: ReadonlySet<string>) =>
    orderOptions(options.filter((option) => !selected.has(option.id)), query).rest
      .slice(0, SUGGESTIONS_PER_KIND)
      .map((option): FilterSuggestion => ({ kind, id: option.id, name: option.name }))
  return [
    ...pick('project', projects, new Set(filter.projectIds ?? [])),
    ...pick('bot', bots, new Set(filter.botIds)),
    ...pick('computer', computers, new Set(filter.computerIds))
  ]
}

/** The newest update of each key's threads (ISO), for "Recent". */
export function lastUsedBy(threads: readonly Thread[], keyOf: (thread: Thread) => string | undefined): Map<string, string> {
  const last = new Map<string, string>()
  for (const thread of threads) {
    const key = keyOf(thread)
    if (!key) continue
    const at = thread.updatedAt ?? thread.createdAt
    if (at && at > (last.get(key) ?? '')) last.set(key, at)
  }
  return last
}
