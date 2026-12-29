import { useEffect } from 'react'
import { create } from 'zustand'
import {
  REPOSITORY_LIST_MAX, REPOSITORY_LIST_PAGE,
  type RepositoryListFilter, type RepositoryListKind, type RepositoryListPart, type RepositoryListPartRead, type RepositoryListRead, type RepositoryListRequest
} from '../../shared/repositoryLists'
import { ipcErrorLine } from '../lib/errorText'
import { failureReason, failureResetAt } from '../lib/githubSignIn'
import { anyTurnEnded } from '../lib/turnEnded'
import { useAppStore } from './appStore'
import { useGitPullRequestStore } from './pullRequestStore'

/**
 * The lists of the GitHub tab, by project, kind and filter. Each is read when it is shown and older than a minute, and
 * while it is shown when the window gets focus or a run ends; nothing polls. What was read stays through a failed read.
 */

export interface RepositoryListEntry {
  read: RepositoryListRead | null
  /** When `read` was read. */
  checkedAt: number | null
  /** The host's message when the last read failed. */
  error: string | null
  errorReason: string | null
  resetAt: string | null
  /** When it was last asked. */
  askedAt: number
  /** The part a next page is on its way for, and why the last one failed. */
  more: { part: RepositoryListPart; error: string | null } | null
}

export interface RepositoryListScope {
  projectId: string
  kind: RepositoryListKind
  filter: RepositoryListFilter | null
}

export const useRepositoryListStore = create<{ entries: Record<string, RepositoryListEntry> }>(() => ({ entries: {} }))

const MAX_AGE_MS = 60_000
/** GitHub works out whether a pull request can merge once it is asked; it is asked again when it had the time. */
const MERGE_STATE_WAIT_MS = 6_000
const MAX_ENTRIES = 40
const NEVER: RepositoryListEntry = { read: null, checkedAt: null, error: null, errorReason: null, resetAt: null, askedAt: 0, more: null }

export const repositoryListKey = ({ projectId, kind, filter }: RepositoryListScope): string => JSON.stringify([projectId, kind, filter])

const entryOf = (key: string): RepositoryListEntry => useRepositoryListStore.getState().entries[key] ?? NEVER

function setEntry(key: string, next: Partial<RepositoryListEntry>): void {
  useRepositoryListStore.setState(({ entries: { [key]: before = NEVER, ...others } }) => {
    // The one written last is last, so the ones asked for longest ago go first.
    const entries = { ...others, [key]: { ...before, ...next } }
    for (const old of Object.keys(entries).slice(0, -MAX_ENTRIES)) delete entries[old]
    return { entries }
  })
}

/** `more` after `rows`, without the ones that moved up meanwhile. */
function joined(rows: RepositoryListPartRead['rows'], more: RepositoryListPartRead['rows']): RepositoryListPartRead['rows'] {
  const there = new Set(rows.map((row) => row.url))
  return [...rows, ...more.filter((row) => !there.has(row.url))]
}

/** A list read again: rows past what one read can bring stay under it, and so does a part that was only counted. */
export function withOlderRows(read: RepositoryListRead, before: RepositoryListRead | null): RepositoryListRead {
  const parts = Object.fromEntries(Object.entries(read.parts).map(([part, next]) => {
    const old = before?.parts[part as RepositoryListPart]
    return [part, old && next.after !== null && old.rows.length > next.rows.length ? { ...next, rows: joined(next.rows, old.rows.slice(next.rows.length)), after: old.after } : next]
  }))
  return { ...read, parts }
}

/** What a refresh asks for: as many rows of each part as are there. */
export function rowsToRead(read: RepositoryListRead | null): RepositoryListRequest['rows'] {
  const rows = Object.entries(read?.parts ?? {})
    .filter(([part, { rows }]) => rows.length > (part === 'recent' ? 0 : REPOSITORY_LIST_PAGE))
    .map(([part, { rows }]) => [part, Math.min(Math.ceil(rows.length / REPOSITORY_LIST_PAGE) * REPOSITORY_LIST_PAGE, REPOSITORY_LIST_MAX)])
  return rows.length > 0 ? Object.fromEntries(rows) : undefined
}

const running = new Map<string, Promise<void>>()

/** One read of a list at a time: a page asked for during a refresh goes under what that brings. */
function inTurn(key: string, read: () => Promise<void>): Promise<void> {
  const next = (running.get(key) ?? Promise.resolve()).then(read).finally(() => { if (running.get(key) === next) running.delete(key) })
  running.set(key, next)
  return next
}

const ask = ({ projectId, kind, filter }: RepositoryListScope, request: Partial<RepositoryListRequest> & { force?: boolean }) =>
  window.mousse.repository.list({ projectId }, { kind, ...(filter ? { filter } : {}), ...request })

const failure = (error: unknown) => ipcErrorLine(error) || 'GitHub could not be read.'

/** Reads a list when it is older than a minute, or in any case with `force`. Never rejects. */
export function refreshRepositoryList(scope: RepositoryListScope, force = false): Promise<void> {
  const key = repositoryListKey(scope)
  return inTurn(key, async () => {
    const { read: before, askedAt } = entryOf(key)
    // What was changed from here since may show in it.
    if (!force && Date.now() - askedAt < MAX_AGE_MS && askedAt > useGitPullRequestStore.getState().hostChangedAt) return
    const rows = rowsToRead(before)
    const asked = Date.now()
    try {
      const read = await ask(scope, { ...(rows ? { rows } : {}), ...(force ? { force } : {}) })
      setEntry(key, { read: withOlderRows(read, before), checkedAt: Date.now(), error: null, errorReason: null, resetAt: null, askedAt: asked, more: null })
    } catch (error) {
      setEntry(key, { error: failure(error), errorReason: failureReason(error), resetAt: failureResetAt(error), askedAt: asked })
    }
  })
}

/** Reads the next page of a part, or the first of one that was only counted. Never rejects. */
export function readMoreRows(scope: RepositoryListScope, part: RepositoryListPart): Promise<void> {
  const key = repositoryListKey(scope)
  setEntry(key, { more: { part, error: null } })
  return inTurn(key, async () => {
    const after = entryOf(key).read?.parts[part]?.after ?? null
    try {
      const next = (await ask(scope, { more: { part, after } })).parts[part]
      const { read } = entryOf(key)
      const held = read?.parts[part]
      setEntry(key, { more: null, ...(read && next ? { read: { ...read, parts: { ...read.parts, [part]: { ...next, rows: after === null ? next.rows : joined(held?.rows ?? [], next.rows) } } } } : {}) })
    } catch (error) {
      setEntry(key, { more: { part, error: failure(error) } })
    }
  })
}

const mergeStateMissing = (read: RepositoryListRead | null): boolean =>
  (['yours', 'asked'] as const).some((part) => read?.parts[part]?.rows.some((row) => row.kind === 'pull' && row.mergeState === 'unknown'))

/** The list while it is on screen, kept up to date; null until it was first asked for, and without a project. */
export function useRepositoryList(scope: RepositoryListScope | null): RepositoryListEntry | null {
  const key = scope ? repositoryListKey(scope) : null
  const entry = useRepositoryListStore((state) => (key ? state.entries[key] ?? null : null))
  const changedAt = useGitPullRequestStore((state) => state.hostChangedAt)
  useEffect(() => { if (scope) void refreshRepositoryList(scope) }, [key, changedAt])
  useEffect(() => {
    if (!scope) return
    const refresh = () => { if (document.visibilityState === 'visible') void refreshRepositoryList(scope) }
    window.addEventListener('focus', refresh)
    const unsubscribe = useAppStore.subscribe((state, previous) => { if (anyTurnEnded(previous.turnStates, state.turnStates)) refresh() })
    return () => {
      window.removeEventListener('focus', refresh)
      unsubscribe()
    }
  }, [key])
  // Asked once more, not until it is known: GitHub can leave one unanswered.
  const asksAgain = !scope?.filter && mergeStateMissing(entry?.read ?? null)
  useEffect(() => {
    if (!scope || !asksAgain) return
    const timer = setTimeout(() => void refreshRepositoryList(scope, true), MERGE_STATE_WAIT_MS)
    return () => clearTimeout(timer)
  }, [key, asksAgain])
  return entry
}

/** The newest read of any of a project's lists: which repository it is, and how many are open there. */
export function useLatestRepositoryRead(projectId: string): RepositoryListRead | null {
  return useRepositoryListStore(({ entries }) => {
    let latest: RepositoryListEntry | null = null
    for (const [key, entry] of Object.entries(entries)) {
      if (entry.read && (JSON.parse(key) as unknown[])[0] === projectId && (entry.checkedAt ?? 0) > (latest?.checkedAt ?? 0)) latest = entry
    }
    return latest?.read ?? null
  })
}
