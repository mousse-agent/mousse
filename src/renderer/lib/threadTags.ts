import { useEffect, useRef, useState } from 'react'
import type { Project, Thread, ThreadSearchResult, ThreadSearchSkipped } from '../../shared/types'
import { isQualifiedId, parseQualifiedId, qualifyId } from '../../shared/threadRef'
import { isSubagentThread } from '../../shared/threadLineage'
import { UNKNOWN_COMPUTER_NAME, threadComputerState, type Computer } from './computers'
import { referenceIdOf } from './threadReference'

/**
 * `#` thread tags: typing `#` in a composer lists the owner's threads on every computer by title, and a pick leaves the
 * thread's chip, whose link carries its computer (`mousse://thread/<node>:<id>`). Rows come first from the threads this
 * window lists (at once, every computer, offline ones too), then from a title search of this computer, archived threads
 * included, and of each other computer that answers within its short deadline; the ones that did not are named.
 */

export const THREAD_TAG_ROW_LIMIT = 20
const SEARCH_LIMIT = 40
const SEARCH_DEBOUNCE_MS = 120

/** One row of the `#` list. */
export interface ThreadTagRow {
  /** The id the chip's link carries: qualified with its computer while the user has others (`referenceIdOf`). */
  linkId: string
  /** The thread's id as this window names it, for the refusal check. */
  threadId: string
  title: string
  project?: string
  /** The computer's name, for a thread of another computer. */
  computer?: string
  state: 'archived' | 'offline' | 'not-shared' | null
  /** Why it can't be tagged here (a short line), else absent: greyed, and a pick does nothing. */
  refused?: string
}

export interface ThreadTagSources {
  threads: readonly Thread[]
  projects: readonly Pick<Project, 'id' | 'name'>[]
  computers: Readonly<Record<string, Computer>>
  /** The thread whose composer it is: never offered. */
  exclude?: string
  /** What the title search found for this query, if it answered. */
  found?: readonly ThreadSearchResult[]
  /** Why a thread can't be tagged in this chat (a short line), else null. */
  refusal?: (threadId: string) => string | null
}

const titleOf = (name: string) => name.trim() || 'Untitled thread'

/**
 * The rows for `query`: the threads this window lists whose title holds it, newest first, then what the search found
 * that they don't hold, and last the ones that can't be tagged here. Found rows only ever come after the first rows, so
 * the highlighted row stays put as they arrive.
 */
export function threadTagRows(query: string, sources: ThreadTagSources, limit = THREAD_TAG_ROW_LIMIT): ThreadTagRow[] {
  const needle = query.trim().toLowerCase()
  const projectName = new Map(sources.projects.map((project) => [project.id, project.name]))
  const rows: ThreadTagRow[] = []
  const seen = new Set<string>()
  const add = (row: ThreadTagRow) => {
    if (seen.has(row.linkId) || rows.length >= limit) return
    seen.add(row.linkId)
    const refused = sources.refusal?.(row.threadId)
    rows.push(refused ? { ...row, refused } : row)
  }
  const listed = sources.threads
    .filter((thread) => thread.id !== sources.exclude && !thread.botOwned && !isSubagentThread(thread))
    .filter((thread) => !needle || titleOf(thread.name).toLowerCase().includes(needle))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  for (const thread of listed) {
    const node = thread.node ?? parseQualifiedId(thread.id)?.node
    const computer = node ? sources.computers[node] : undefined
    const reach = node ? threadComputerState(thread, computer) : 'online'
    add({
      linkId: referenceIdOf(thread.id, node),
      threadId: thread.id,
      title: titleOf(thread.name),
      ...(thread.projectId && projectName.has(thread.projectId) ? { project: projectName.get(thread.projectId) } : {}),
      ...(node ? { computer: computer?.name ?? UNKNOWN_COMPUTER_NAME } : {}),
      state: reach !== 'online' ? reach : thread.archivedAt ? 'archived' : null
    })
  }
  for (const result of sources.found ?? []) {
    if (result.matchType !== 'thread' || result.threadId === sources.exclude) continue
    const node = result.node
    const threadId = node && !isQualifiedId(result.threadId) ? qualifyId(node, result.threadId) : result.threadId
    add({
      linkId: referenceIdOf(threadId, node),
      threadId,
      title: titleOf(result.threadName),
      ...(result.projectName ? { project: result.projectName } : {}),
      ...(node ? { computer: sources.computers[node]?.name ?? UNKNOWN_COMPUTER_NAME } : {}),
      state: result.archived ? 'archived' : null
    })
  }
  // A greyed row never takes the highlight Enter picks: rows that can't be tagged here go last.
  return [...rows.filter((row) => !row.refused), ...rows.filter((row) => row.refused)]
}

/** A row's second line: "<project> · <computer>", then its state, or why it can't be tagged. */
export function threadTagDetail(row: ThreadTagRow): string {
  if (row.refused) return row.refused
  const parts = [row.project, row.computer].filter(Boolean)
  if (row.state === 'archived') parts.push('Archived')
  else if (row.state === 'offline') parts.push('offline')
  else if (row.state === 'not-shared') parts.push('not sharing')
  return parts.join(' · ')
}

const SKIP_WORDS: Record<ThreadSearchSkipped['reason'], string> = {
  offline: 'offline',
  slow: 'too slow',
  unavailable: 'unavailable',
  refused: 'not sharing',
  replaced: 'interrupted'
}

/** The line under the rows naming the computers the search did not reach: "Not searched: Laptop (offline)". */
export function threadTagFooter(skipped: readonly ThreadSearchSkipped[]): string | null {
  const named = skipped.filter((entry) => entry.reason !== 'replaced')
  if (!named.length) return null
  return `Not searched: ${named.map((entry) => `${entry.name} (${SKIP_WORDS[entry.reason]})`).join(', ')}`
}

export interface ThreadTagSearch {
  query: string
  results: ThreadSearchResult[]
  skipped: ThreadSearchSkipped[]
}

/**
 * The title search for the `#query` being typed, after a short pause: this computer's threads, archived ones too, and
 * each other computer's within its deadline. An empty query asks nothing (the listed threads are the rows), and an
 * answer is kept only while it is still for the query typed.
 */
export function useThreadTagSearch(query: string | null): { search: ThreadTagSearch | null; pending: boolean } {
  const [search, setSearch] = useState<ThreadTagSearch | null>(null)
  const current = useRef(query)
  current.current = query
  const text = query?.trim() ?? ''
  useEffect(() => {
    if (!text) return
    let cancelled = false
    const timer = setTimeout(() => {
      const request = window.mousse?.threads?.search
      if (!request) return
      request(text, SEARCH_LIMIT, { titlesOnly: true }).then(
        (response) => {
          if (cancelled || current.current?.trim() !== text) return
          setSearch({ query: text, results: response.results, skipped: response.skipped ?? [] })
        },
        () => {
          if (cancelled || current.current?.trim() !== text) return
          setSearch({ query: text, results: [], skipped: [] })
        }
      )
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [text])
  const answered = search && search.query === text ? search : null
  return { search: answered, pending: Boolean(text) && !answered }
}
