import { useEffect } from 'react'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type { PullRequestCommit, PullRequestFileContent, PullRequestFiles } from '../../shared/pullRequestFiles'
import type { PullRequestTarget } from '../../shared/pullRequestChanges'
import { pullRequestIdentityKey, type PullRequestIdentity } from '../../shared/pullRequests'
import type { PullRequestPlace } from '../components/pullRequestFiles/pullRequestPlace'
import { ipcErrorLine } from '../lib/errorText'

/**
 * The changed files and commits of pull requests, read through the daemon once their page is opened. A list belongs to the
 * commit the pull request was at; it is read again when the page shows a newer one, or when someone asks.
 */

interface HostList<T> {
  value: T | null
  error: string | null
  reading: boolean
  /** The pull request's newest commit when this was asked for. */
  askedAt: string
}

export interface CommitList {
  commits: PullRequestCommit[]
  total: number
  before: string | null
}

export type FilesRead = HostList<PullRequestFiles>
export type CommitsRead = HostList<CommitList>

interface FilesState {
  /** By `listKey`. */
  files: Record<string, FilesRead>
  commits: Record<string, CommitsRead>
  /** Where a clicked link leads in a pull request, until its page took it; by `pullRequestIdentityKey`. */
  places: Record<string, PullRequestPlace>
}

export const usePullRequestFilesStore = create<FilesState>(() => ({ files: {}, commits: {}, places: {} }))

interface FilesView {
  split: boolean
  wrap: boolean
  showTests: boolean
}

/** How files are shown, for every pull request; kept over a restart. */
export const usePullRequestFilesView = create<FilesView>()(persist((): FilesView => ({ split: false, wrap: false, showTests: false }), {
  name: 'mousse-pull-request-files',
  storage: createJSONStorage(() => (typeof window !== 'undefined' && window.localStorage ? window.localStorage : { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }))
}))

/** Lists kept in memory; the ones asked for longest ago go first. */
const MAX_LISTS = 20

/** One computer's reading of a pull request, or of one of its commits. */
export function listKey(target: PullRequestTarget, commit: string | null = null): string {
  return [pullRequestIdentityKey(target), target.threadId ?? '', target.projectId ?? '', commit ?? ''].join('\u0000')
}

function withList<T>(all: Record<string, HostList<T>>, key: string, next: HostList<T>): Record<string, HostList<T>> {
  const { [key]: _previous, ...others } = all
  const keys = Object.keys(others)
  return Object.fromEntries([...keys.slice(Math.max(0, keys.length + 1 - MAX_LISTS)).map((other) => [other, others[other]]), [key, next]])
}

/** Reads on their way: whoever asks for the same list meanwhile waits for the same one. */
const flights = new Map<string, Promise<void>>()

function readList<K extends 'files' | 'commits'>(which: K, key: string, askedAt: string, read: () => Promise<NonNullable<FilesState[K][string]['value']>>): Promise<void> {
  const name = `${which}\u0000${key}`
  const flight = flights.get(name) ?? (async () => {
    const value = (usePullRequestFilesStore.getState()[which][key] as HostList<unknown> | undefined)?.value ?? null
    const set = (next: HostList<unknown>) => usePullRequestFilesStore.setState((state) => ({ [which]: withList(state[which] as Record<string, HostList<unknown>>, key, next) }))
    set({ value, error: null, reading: true, askedAt })
    try {
      set({ value: await read(), error: null, reading: false, askedAt })
    } catch (error) {
      set({ value, error: ipcErrorLine(error) || 'GitHub could not be read.', reading: false, askedAt })
    }
  })().finally(() => flights.delete(name))
  flights.set(name, flight)
  return flight
}

export function readPullRequestFiles(target: PullRequestTarget, commit: string | null, headSha: string, force = false): Promise<void> {
  return readList('files', listKey(target, commit), headSha, () => window.mousse.pullRequests.files(target, { ...(commit ? { commit } : {}), ...(force ? { force } : {}) }))
}

export function readPullRequestCommits(target: PullRequestTarget, headSha: string, force = false): Promise<void> {
  return readList('commits', listKey(target), headSha, () => window.mousse.pullRequests.commits(target, force ? { force } : undefined))
}

/** The commits before the ones that are listed. */
export function readEarlierCommits(target: PullRequestTarget): Promise<void> {
  const key = listKey(target)
  const { value, askedAt } = usePullRequestFilesStore.getState().commits[key] ?? {}
  if (!value?.before || askedAt === undefined) return Promise.resolve()
  return readList('commits', key, askedAt, async () => {
    const earlier = await window.mousse.pullRequests.commits(target, { before: value.before! })
    return { ...earlier, commits: [...value.commits, ...earlier.commits] }
  })
}

/** Whether a list is of what the page shows. One that was on its way when a push came is asked for again once it is there. */
const isCurrent = (read: HostList<PullRequestFiles> | null | undefined, headSha: string): boolean => Boolean(read) && (read!.askedAt === headSha || read!.value?.headSha === headSha)

/** The pull request's files as its page shows them, read when they were not yet. */
export async function currentPullRequestFiles(target: PullRequestTarget, headSha: string): Promise<PullRequestFiles> {
  const known = () => usePullRequestFilesStore.getState().files[listKey(target)]
  if (known()?.reading) await readPullRequestFiles(target, null, headSha)
  if (!isCurrent(known(), headSha) || !known().value || known().error) await readPullRequestFiles(target, null, headSha, known() !== undefined)
  const { value, error } = known()
  if (!value || error) throw new Error(error ?? 'GitHub could not be read.')
  return value
}

/** The files of the pull request, or of one of its commits; read while something shows them, and again after a push. */
export function usePullRequestFiles(target: PullRequestTarget, commit: string | null, headSha: string): FilesRead | null {
  const key = listKey(target, commit)
  const read = usePullRequestFilesStore((state) => state.files[key] ?? null)
  // A commit never changes.
  const current = commit !== null ? read !== null : isCurrent(read, headSha)
  useEffect(() => {
    if (!current) void readPullRequestFiles(target, commit, headSha, read !== null)
  }, [key, current, headSha, read?.reading])
  return read
}

/** The newest commits, and the earlier ones that were asked for. */
export function usePullRequestCommits(target: PullRequestTarget, headSha: string, wanted = true): CommitsRead | null {
  const key = listKey(target)
  const read = usePullRequestFilesStore((state) => state.commits[key] ?? null)
  const current = !wanted || (read !== null && (read.askedAt === headSha || read.value?.commits[0]?.sha === headSha))
  useEffect(() => {
    if (!current) void readPullRequestCommits(target, headSha, read !== null)
  }, [key, current, headSha, read?.reading])
  return read
}

/** Files read lately, so going back to one, or on to the next, shows it at once. */
const MAX_CONTENTS = 12
const contents = new Map<string, Promise<PullRequestFileContent>>()

export function readPullRequestFile(target: PullRequestTarget, file: { path: string; headSha: string; commit: string | null }): Promise<PullRequestFileContent> {
  const key = [listKey(target, file.commit), file.headSha, file.path].join('\u0000')
  const known = contents.get(key)
  const read = known ?? window.mousse.pullRequests.file(target, { path: file.path, headSha: file.headSha, ...(file.commit ? { commit: file.commit } : {}) })
  contents.delete(key)
  contents.set(key, read)
  if (!known) {
    const forget = () => { if (contents.get(key) === read) contents.delete(key) }
    // A picture's address ends after a few minutes.
    read.then((content) => { if (content.images) forget() }, forget)
  }
  while (contents.size > MAX_CONTENTS) contents.delete(contents.keys().next().value!)
  return read
}

/** Notes where a link leads, for the page of that pull request to go there. */
export function setPullRequestPlace(identity: PullRequestIdentity, place: PullRequestPlace): void {
  usePullRequestFilesStore.setState((state) => ({ places: { ...state.places, [pullRequestIdentityKey(identity)]: place } }))
}

export function clearPullRequestPlace(identity: PullRequestIdentity): void {
  usePullRequestFilesStore.setState((state) => {
    const { [pullRequestIdentityKey(identity)]: _taken, ...places } = state.places
    return { places }
  })
}
