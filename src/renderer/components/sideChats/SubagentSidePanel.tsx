import { useMemo } from 'react'
import type { SubagentSummary } from '../../../shared/subagents'
import { useAppStore } from '../../stores/appStore'
import { useOpenSubagent } from '../../stores/sideThreadStore'
import { openThread } from '../../lib/openThread'
import { closeSubagentSideTab } from '../../lib/sideThreadActions'
import { SideThreadColumn } from './SideThreadColumn'
import { NativeSubagentPanel } from '../NativeSubagentPage'
import './sideChats.css'

/**
 * A subagent opened beside its parent agent thread in the right-hand panel (`mainView: 'subagent'`).
 * Shows the full subagent transcript and composer with pop-out ("Open in main view") and close controls; a native
 * subagent, which has no thread, shows its page there instead.
 */
export function SubagentSidePanel() {
  const parentId = useAppStore((state) => state.activeThreadId)
  const parentName = useAppStore((state) => state.threads.find((entry) => entry.id === state.activeThreadId)?.name.trim())
  const open = useOpenSubagent(parentId)
  // A forked subagent (a review) shows where it came from and offers its takeaway; any other shows neither. Read as
  // its row's text, so a list update that changes only its siblings (each pushed row is a new object) draws nothing.
  const forkedRow = useAppStore((state) => {
    if (!parentId || !open) return undefined
    const row = state.subagentsByParent[parentId]?.find((entry) => entry.childThreadId === open.id)
    return row?.forkedFrom ? JSON.stringify(row) : undefined
  })
  const forkedSubagent = useMemo(() => (forkedRow ? (JSON.parse(forkedRow) as SubagentSummary) : undefined), [forkedRow])
  const forked = useMemo(() => (parentId && forkedSubagent ? { parentThreadId: parentId, subagent: forkedSubagent } : undefined), [parentId, forkedSubagent])
  if (!parentId || !open) return null
  if (open.native) return <div className="side-chats-panel"><NativeSubagentPanel threadId={parentId} view={open.native} /></div>

  const close = () => closeSubagentSideTab(parentId)
  const popOut = () => {
    closeSubagentSideTab(parentId)
    void openThread(open.id)
  }

  return (
    <div className="side-chats-panel">
      <SideThreadColumn
        key={open.id}
        threadId={open.id}
        {...(open.thread ? { thread: open.thread } : {})}
        kind="subagent"
        fallbackTitle={open.title}
        subtitle={parentName ? `Subagent of ${parentName}` : 'Subagent'}
        onOpenFull={popOut}
        onClose={close}
        {...(forked ? { forked } : {})}
      />
    </div>
  )
}
