// The Chats sidebar's mark on a project: the group's automation runs that need the person (unresolved Needs you
// items assigned to them), on every computer that holds the group's projects. Clicking it opens the Automations page with only that project's.
import { useEffect } from 'react'
import { dotLabel, projectDotCount } from './inboxModel'
import { openProjectRuns, refreshCounts, useInboxStore } from './inboxStore'
import { useComputersStore } from '../../../lib/computers'
import { MessageQuestion } from '../../../lib/icons'
import './inbox.css'

/** How often the dots are read again while other computers count: nothing tells this one when theirs change. */
export const REMOTE_COUNTS_MS = 60_000

/** Whether other computers' runs may count: they are linked here, or the last counts came partly from them. */
function otherComputersCount(): boolean {
  const computers = useComputersStore.getState()
  return (computers.routed && Object.keys(computers.byNode).length > 0) || Boolean(useInboxStore.getState().counts?.remote)
}

/**
 * The dots read their counts once per window, and again when the scheduler or the inbox changes; and every minute
 * while other computers are linked, even when a read failed.
 */
let subscribed = false
function subscribeCounts(): void {
  if (subscribed || typeof window === 'undefined' || !window.mousse?.scheduled?.onUpdated) return
  subscribed = true
  void refreshCounts()
  window.mousse.scheduled.onUpdated(() => { void refreshCounts() })
  setInterval(() => { if (otherComputersCount()) void refreshCounts() }, REMOTE_COUNTS_MS)
}

export function ProjectRunsDot({ name, projectIds }: { name: string; projectIds: string[] }) {
  const counts = useInboxStore((s) => s.counts)
  useEffect(subscribeCounts, [])
  const count = projectDotCount(counts, projectIds)
  if (!count) return null
  const label = dotLabel(count)
  return (
    <button
      type="button"
      className="inbox-project-asks"
      data-testid="inbox-project-dot"
      title={label}
      aria-label={`${name}: ${label}`}
      tabIndex={-1}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => { event.stopPropagation(); openProjectRuns({ name, projectIds }) }}
    >
      <MessageQuestion size={14} aria-hidden="true" />
    </button>
  )
}
