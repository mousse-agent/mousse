import { archiveBlockerText, type ArchiveBlocker, type ArchiveBlockerKind, type ArchiveTimeFormat } from '../../shared/archiveBlockers'
import type { ToastItem, ToastItemIcon } from '../components/ui/Toast'

/** A time as the person's locale says it ("3:00 PM"), with its day when it is not today (a wake-up may be days ahead). */
export const archiveTime: ArchiveTimeFormat = (iso) => {
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) return iso
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : at.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
}

const ICONS: Record<ArchiveBlockerKind, ToastItemIcon> = {
  turn: 'turn',
  queued: 'turn',
  subagent: 'subagent',
  command: 'command',
  monitor: 'command',
  provider: 'command',
  wake: 'wake',
  question: 'question',
  approval: 'question'
}

/** What an Archive would stop, as the lines of a toast: an icon for its kind, and its words. */
export function archiveBlockerItems(blockers: readonly ArchiveBlocker[]): ToastItem[] {
  return blockers.map((blocker) => ({ icon: ICONS[blocker.kind], text: archiveBlockerText(blocker, archiveTime) }))
}
