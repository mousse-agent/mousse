import { useEffect, useState } from 'react'
import { useAppStore } from '../../stores/appStore'
import { useComposerNotice, type ComposerNoticeProps } from '../../components/ComposerNotice'
import { ipcErrorMessage } from '../../utils/voiceErrors'
import { archiveBlockerText, archiveKeptTitle, archiveMoreText, type ThreadArchiveKept } from '../../../shared/archiveBlockers'
import { archiveTime } from '../../lib/archiveBlockers'
import { archiveThread, dismissArchiveKept } from '../../lib/threadActions'

export interface ArchiveKeptNoticeInput {
  kept: ThreadArchiveKept
  busy: boolean
  error: string | null
  onArchive: () => void
  onDismiss: () => void
}

/**
 * A thread its agent asked to archive at the end of its turn that stayed open (`Thread.archiveKept`), as the composer's
 * notice: the first thing that still runs in one line, the rest counted, all of them in the tooltip; Stop and archive
 * archives it anyway, stopping them, and Dismiss forgets it.
 */
export function archiveKeptNotice({ kept, busy, error, onArchive, onDismiss }: ArchiveKeptNoticeInput): ComposerNoticeProps {
  const title = archiveKeptTitle(kept.blockers, archiveTime)
  const more = archiveMoreText(kept.blockers)
  const tooltip = ['Archiving would stop:', ...kept.blockers.map((blocker) => `- ${archiveBlockerText(blocker, archiveTime)}`)].join('\n')
  return {
    tone: 'warning',
    label: 'Not archived',
    title: error ?? title,
    ...(!error && more ? { detail: more } : {}),
    tooltip: error ? `${error}\n${tooltip}` : tooltip,
    actions: [{ label: 'Stop and archive', title: 'Stop what still runs, then archive this thread', primary: true, blocked: busy, busy, onClick: onArchive }],
    onDismiss
  }
}

/** Why the thread its agent asked to archive stayed open, from the thread's record; undefined when it did not. */
export function useArchiveKept(threadId: string | null | undefined): ThreadArchiveKept | undefined {
  return useAppStore((state) => (threadId ? state.threads.find((thread) => thread.id === threadId)?.archiveKept : undefined))
}

/** The notice for a thread whose archive was kept because it still runs something. Shows nothing otherwise. */
export function ArchiveKeptNotice({ threadId }: { threadId?: string | null }) {
  const kept = useArchiveKept(threadId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Another thread, or a new kept archive, starts clean.
  useEffect(() => { setBusy(false); setError(null) }, [threadId, kept?.at])
  const archive = async (): Promise<void> => {
    if (busy || !threadId) return
    setBusy(true)
    setError(null)
    try {
      await archiveThread(threadId, { force: true })
    } catch (failed) {
      setError(ipcErrorMessage(failed) || "Couldn't archive it.")
    } finally {
      setBusy(false)
    }
  }
  const dismiss = async (): Promise<void> => {
    if (!threadId) return
    setError(null)
    try {
      await dismissArchiveKept(threadId)
    } catch (failed) {
      setError(ipcErrorMessage(failed) || "Couldn't dismiss it.")
    }
  }
  useComposerNotice(kept ? archiveKeptNotice({ kept, busy, error, onArchive: () => void archive(), onDismiss: () => void dismiss() }) : null)
  return null
}
