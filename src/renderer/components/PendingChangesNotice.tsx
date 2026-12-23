import { useState } from 'react'
import { AGENT_WORKING_MESSAGE } from '../../shared/types'
import type { PendingChangesDetails } from '../../shared/workspace'
import { useActiveProjectLocation } from '../hooks/useActiveProjectPath'
import { gitScopeFor } from '../lib/activeProject'
import { ipcErrorLine } from '../lib/errorText'
import { useGitStatus } from '../stores/gitStatusStore'
import { useComposerNotice } from './ComposerNotice'
import { showToast } from './ui/Toast'

/**
 * A conflict Mousse can't work around in the thread worktree, as the composer's notice, with Discard: it drops
 * the changes at once (a copy is kept, and a toast says so, with how to bring files back in its tooltip), then
 * retries what was refused (`onResolved`). Files that changed after Discard was pressed are left as they are; the
 * notice then names them instead, and Discard stays offered.
 */
export function PendingChangesNotice({ threadId, message, details, onResolved, onDismiss }: {
  threadId: string
  message: string
  details: PendingChangesDetails
  onResolved: () => void
  onDismiss?: () => void
}) {
  const location = useActiveProjectLocation(threadId)
  const agentWorking = useGitStatus(location.key, gitScopeFor(location)).status?.agentWorking === true
  const [working, setWorking] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [left, setLeft] = useState<string | null>(null)
  const discard = async () => {
    if (working) return
    setWorking(true)
    setFailure(null)
    setLeft(null)
    try {
      const result = await window.mousse.workspace.discardPendingChanges(threadId)
      showToast({ message: 'Discarded · copy kept', ...(result?.notice ? { detail: result.notice } : {}) })
      if (result?.left) setLeft(result.left)
      else onResolved()
    } catch (cause) {
      setFailure(ipcErrorLine(cause) || String(cause))
    } finally {
      setWorking(false)
    }
  }
  const text = failure ?? left ?? message
  useComposerNotice({
    tone: 'error',
    title: text,
    tooltip: `${text} (${details.path})`,
    ...(details.discard ? { actions: [{ label: 'Discard', title: agentWorking ? AGENT_WORKING_MESSAGE : 'Discard the changes (a copy is kept), then try again', disabled: working || agentWorking, busy: working, onClick: () => void discard() }] } : {}),
    ...(onDismiss ? { onDismiss } : {})
  })
  return null
}
