import { useEffect } from 'react'
import { visibleThreads } from '../../shared/threadLineage'
import { isThreadStarted } from '../../shared/threadTitle'
import { useAppStore } from '../stores/appStore'
import { useThreadFilterStore } from '../stores/threadFilterStore'
import { groupProjects } from './projectGroups'
import { placeProjects, projectSortDue, sortByThreads } from './projectPlaces'

const CHECK_EVERY_MS = 5 * 60_000
const USE_EVENTS = ['pointermove', 'pointerdown', 'wheel', 'keydown'] as const

/** Sorts the Projects tab by threads, as the sidebar lists them without its filter. */
function sortProjects(now: number): void {
  const { projects, threads, projectPlaces, setProjectPlaces } = useAppStore.getState()
  if (projects.length === 0) return
  const { groups, groupOf } = groupProjects(projects)
  const counts = new Map<string, number>()
  for (const thread of visibleThreads(threads)) {
    const group = thread.projectId && !thread.archivedAt && !thread.hidden && isThreadStarted(thread) ? groupOf.get(thread.projectId) : undefined
    if (group) counts.set(group, (counts.get(group) ?? 0) + 1)
  }
  // An unticked project keeps its place too, so a dragged one is not moved by rows nobody sees.
  const stay = new Set([...projectPlaces.dragged, ...useThreadFilterStore.getState().hiddenProjects])
  const order = sortByThreads(placeProjects(groups, projectPlaces.order), (id) => counts.get(id) ?? 0, (group) => Boolean(group.project.pinnedAt) || stay.has(group.id))
  setProjectPlaces({ ...projectPlaces, order, sortedAt: now })
}

/** Keeps the Projects tab sorted by threads, moving its rows only while nobody is looking (`projectSortDue`). */
export function useProjectSort(): void {
  // Until the workspace is ready its threads are still being read, and every project would count as empty.
  const ready = useAppStore((state) => state.workspaceReady && state.projects.length > 0)
  useEffect(() => {
    if (!ready) return
    let lastUsedAt = Date.now()
    const used = () => { lastUsedAt = Date.now() }
    const check = () => {
      const now = Date.now()
      const { sortedAt } = useAppStore.getState().projectPlaces
      if (projectSortDue({ sortedAt, now, lastUsedAt, windowHidden: document.hidden })) sortProjects(now)
    }
    check()
    const timer = window.setInterval(check, CHECK_EVERY_MS)
    document.addEventListener('visibilitychange', check)
    for (const event of USE_EVENTS) window.addEventListener(event, used, { capture: true, passive: true })
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      for (const event of USE_EVENTS) window.removeEventListener(event, used, { capture: true })
    }
  }, [ready])
}
