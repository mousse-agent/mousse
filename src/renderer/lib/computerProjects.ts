import { useEffect } from 'react'
import { create } from 'zustand'
import type { ComputerProjectList, ProjectListFailure } from '../../shared/bridge/computerProjects'
import type { Project } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { useComputersStore } from './computers'
import { profileBound } from './readAfterBinding'

/**
 * Each other computer's project list as this window holds it (stage 4 of #2287). Every picker that offers other
 * computers' projects (Run on, the side card's computer menu, Add to machine, Clone into) reads it here, so they
 * cannot disagree.
 *
 * - `unknown`: the service has said nothing of it yet.
 * - `loading`: its list is not here yet, or not matched with this computer's projects yet.
 * - `ready`: its project rows (`projects`, from the one projects list the window holds); `live` is false for the copy
 *   kept from an earlier answer.
 * - `failed`: reading it failed, and there is nothing to show.
 *
 * The service keeps the state (`MergedLists`) and pushes it with every change of the project rows
 * (`projects:computers`); the window reads it when it starts following, after a profile switch, and whenever one of
 * the computers comes online. Nothing reads it on a timer.
 */
export type ComputerProjects =
  | { kind: 'unknown' }
  | { kind: 'loading'; revision: number }
  | { kind: 'ready'; revision: number; live: boolean; projects: readonly Project[] }
  | { kind: 'failed'; revision: number; failure: ProjectListFailure; code?: string }

export interface ComputerProjectsState {
  /**
   * Whether the service has answered: `unknown` before its first answer, `answered` once it has (a read or a push), and
   * `failed` when the first read failed. It decides what a computer the service does not name shows
   * (`computerProjectsOf`).
   */
  service: 'unknown' | 'answered' | 'failed'
  /** What the service last said of each computer, by node. */
  lists: Readonly<Record<string, ComputerProjectList>>
  /** The same with the project rows, by node: what pickers read (`computerProjectsOf`). */
  byNode: Readonly<Record<string, ComputerProjects>>
  /** The computers a Retry is reading again now. */
  retrying: Readonly<Record<string, true>>
}

/** What pickers read of the store. */
export type ComputerListsView = Pick<ComputerProjectsState, 'service' | 'byNode'>

const EMPTY: ComputerProjectsState = { service: 'unknown', lists: {}, byNode: {}, retrying: {} }
const UNKNOWN: ComputerProjects = { kind: 'unknown' }
/** A computer whose lists the service does not merge: it lists no projects here. */
const NOT_LISTED: ComputerProjects = { kind: 'ready', revision: 0, live: false, projects: [] }
/** The service could not be asked: nothing is known of any computer. */
const NOT_READ: ComputerProjects = { kind: 'failed', revision: 0, failure: 'error' }

export const useComputerProjectsStore = create<ComputerProjectsState>(() => EMPTY)

/**
 * One computer's projects as pickers read them. A computer the service does not name is `unknown` until it has
 * answered, lists nothing once it has, and is `failed` while it could not be asked (Retry asks again).
 */
export function computerProjectsOf(lists: ComputerListsView, node: string): ComputerProjects {
  return lists.byNode[node] ?? (lists.service === 'answered' ? NOT_LISTED : lists.service === 'failed' ? NOT_READ : UNKNOWN)
}

/**
 * The states with each ready computer's rows, taken from the one projects list the window holds. A computer a Retry is
 * reading again is loading until the answer.
 */
export function withRows(
  lists: ComputerProjectsState['lists'],
  projects: readonly Project[],
  retrying: ComputerProjectsState['retrying'] = {}
): Record<string, ComputerProjects> {
  const rows = new Map<string, Project[]>()
  for (const project of projects) {
    if (!project.node) continue
    const list = rows.get(project.node)
    if (list) list.push(project)
    else rows.set(project.node, [project])
  }
  const byNode: Record<string, ComputerProjects> = {}
  for (const [node, list] of Object.entries(lists)) {
    const { node: _node, models: _models, devices: _devices, ...state } = list
    byNode[node] = retrying[node] ? { kind: 'loading', revision: state.revision } : state.kind === 'ready' ? { ...state, projects: rows.get(node) ?? [] } : state
  }
  return byNode
}

/**
 * Takes what the service said: the whole set (a push or a read) replaces the computers it names and drops the ones it
 * no longer lists; one computer (a Retry's answer) only replaces that one. A state older than the one held is
 * dropped, so a slow read never undoes a push.
 */
export function takeComputerProjects(computers: readonly ComputerProjectList[], whole = true): void {
  const state = useComputerProjectsStore.getState()
  const lists: Record<string, ComputerProjectList> = whole ? {} : { ...state.lists }
  for (const computer of computers) {
    if (!computer || typeof computer.node !== 'string') continue
    const held = state.lists[computer.node]
    lists[computer.node] = held && held.revision > computer.revision ? held : computer
  }
  useComputerProjectsStore.setState({ service: 'answered', lists, byNode: withRows(lists, useAppStore.getState().projects, state.retrying) })
}

const request = <T>(method: Parameters<typeof window.mousse.platformRequest.request>[0], params: unknown) =>
  window.mousse.platformRequest.request<T>(method, params)

let reading: Promise<void> | undefined

/** Reads every computer's state; a read already running is shared. Without an answer the states held stay. */
export function readComputerProjects(): Promise<void> {
  if (reading) return reading
  const profile = useAppStore.getState().profileId
  reading = request<{ computers?: ComputerProjectList[] }>('bridge.computerProjects', {})
    .then((answer) => {
      if (useAppStore.getState().profileId === profile && Array.isArray(answer?.computers)) takeComputerProjects(answer.computers)
    })
    .catch(() => {
      // Without an answer the states held stay; with none held, pickers say the computers could not be read.
      if (useAppStore.getState().profileId === profile && useComputerProjectsStore.getState().service !== 'answered')
        useComputerProjectsStore.setState({ service: 'failed' })
    })
    .finally(() => { reading = undefined })
  return reading
}

/** Reads one computer's projects again now (Retry). Its new state comes back, and a list that follows is pushed. */
export async function retryComputerProjects(node: string): Promise<void> {
  const profile = useAppStore.getState().profileId
  const mark = (on: boolean) => {
    const { lists, retrying: held } = useComputerProjectsStore.getState()
    const retrying = { ...held }
    if (on) retrying[node] = true
    else delete retrying[node]
    useComputerProjectsStore.setState({ retrying, byNode: withRows(lists, useAppStore.getState().projects, retrying) })
  }
  mark(true)
  try {
    // The service could not be asked before: ask it for every computer first.
    if (useComputerProjectsStore.getState().service !== 'answered') await readComputerProjects()
    const answer = await request<{ computer?: ComputerProjectList }>('bridge.computerProjects.retry', { node })
    if (useAppStore.getState().profileId === profile && answer?.computer) takeComputerProjects([answer.computer], false)
  } catch {
    // The state held says what is known; the person can try again.
  } finally {
    mark(false)
  }
}

let following = false

/**
 * Follows the states for the window's lifetime: the pushes, a read now, a read after a profile switch and a read when
 * a computer comes online (its list is being read then). Safe to call more than once.
 */
export function followComputerProjects(): void {
  if (following || typeof window === 'undefined' || !window.mousse?.projects?.onComputers) return
  following = true
  window.mousse.projects.onComputers((computers) => {
    if (profileBound()) takeComputerProjects(computers)
  })
  // The rows of a ready computer follow the projects list the window holds.
  useAppStore.subscribe((state, previous) => {
    if (state.projects !== previous.projects) {
      const { lists, retrying } = useComputerProjectsStore.getState()
      useComputerProjectsStore.setState({ byNode: withRows(lists, state.projects, retrying) })
    }
    if (state.profileId !== previous.profileId) {
      useComputerProjectsStore.setState(EMPTY)
      if (state.profileReady) void readComputerProjects()
    } else if (state.profileReady && !previous.profileReady) void readComputerProjects()
  })
  useComputersStore.subscribe((state, previous) => {
    if (state.statuses === previous.statuses) return
    const cameOnline = Object.entries(state.statuses).some(
      ([node, status]) => status.kind === 'online' && previous.statuses[node]?.kind !== 'online'
    )
    if (cameOnline && profileBound()) void readComputerProjects()
  })
  if (profileBound()) void readComputerProjects()
}

/** The other computers' project lists, followed while a view that offers them is mounted (`enabled`). */
export function useComputerProjects(enabled = true): ComputerProjectsState {
  useEffect(() => {
    if (enabled) followComputerProjects()
  }, [enabled])
  return useComputerProjectsStore()
}
