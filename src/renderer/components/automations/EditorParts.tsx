import { useEffect, useRef, useState } from 'react'
import { runWithToast } from '../../lib/actionToast'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'
import { AUTOSAVE_DELAY_MS, fixIssuesLabel, publishImpactLine, SAVE_STATE_LABELS, type DefinitionSaveState } from './editorState'
import './automations.css'

/** The draft's state next to the editor title. `data-editor-status` is what scripted checks read. */
export function SaveStateLabel({ state, extra }: { state: DefinitionSaveState; extra?: string | null }) {
  return (
    <span className="automation-save-state" data-editor-status="" data-state={state}>
      {SAVE_STATE_LABELS[state]}
      {extra ? <span className="automation-save-state__extra"> · {extra}</span> : null}
    </span>
  )
}

/** Shown while blocking issues keep Publish disabled: names the count, and takes you to the first one. */
export function FixIssuesLink({ id, issues, onShow }: { id?: string; issues: readonly { message: string }[]; onShow: () => void }) {
  if (issues.length === 0) return null
  return (
    <button type="button" id={id} className="automation-issue-link" data-action="show-blocking-issue" title={issues[0].message} onClick={onShow}>
      {fixIssuesLabel(issues.length)}
    </button>
  )
}

/**
 * Archive asks only when it would discard unsaved edits; a clean draft archives at once, with Undo.
 * Focus starts on the dialog, not on Archive, and Escape or Cancel leaves the definition as it was.
 */
export function ArchiveDefinitionDialog({
  open,
  kind,
  name,
  onCancel,
  onConfirm
}: {
  open: boolean
  kind: 'agent' | 'workflow'
  name: string
  onCancel: () => void
  onConfirm: () => void
}) {
  const library = kind === 'agent' ? 'Agents' : 'Workflows'
  return (
    <Modal
      open={open}
      title={`Archive “${name}”?`}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn" data-action="cancel-archive" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger" data-action="confirm-archive" onClick={onConfirm}>
            Archive
          </button>
        </>
      }
    >
      <p>It leaves the {library} library. Your unsaved edits are discarded.</p>
    </Modal>
  )
}

/** "Archived <name>" once an archive went through; Undo, when the client can put it back, does so. */
export function showArchivedToast(name: string, undo: (() => Promise<unknown>) | undefined): void {
  showToast({ message: `Archived ${name}`, ...(undo ? { action: { label: 'Undo', run: () => void runWithToast('restore', undo) } } : {}) })
}

/**
 * Autosave: an edit saves itself once typing pauses. `save` resolves false when it failed; that draft is not tried again
 * by itself (the editor shows the error with Retry), and the next edit tries again.
 */
export function useAutosave<T>(draft: T, { dirty, canSave, save }: { dirty: boolean; canSave: boolean; save: () => Promise<boolean> }): void {
  const failed = useRef<T | null>(null)
  const latest = useRef(save)
  latest.current = save
  useEffect(() => {
    if (!dirty || !canSave || failed.current === draft) return
    const handle = window.setTimeout(() => {
      void latest.current().then((ok) => { failed.current = ok ? null : draft })
    }, AUTOSAVE_DELAY_MS)
    return () => window.clearTimeout(handle)
  }, [draft, dirty, canSave])
}

/** A save that failed: said plainly, with Retry. */
export function SaveFailed({ message, busy, onRetry }: { message: string; busy?: boolean; onRetry: () => void }) {
  return (
    <div className="automation-save-failed" role="alert" data-testid="editor-save-error">
      <span>{`Not saved: ${message}`}</span>
      <button type="button" className="btn btn-sm" data-action="retry-save" disabled={busy} onClick={onRetry}>Retry</button>
    </div>
  )
}

/** One automation that uses what is being published. */
export interface PublishUser { id: string; name: string }

/** The automations that use the definition `key` names, read when it opens; none while `key` is null. */
export function usePublishUsers(read: () => Promise<PublishUser[]>, key: string | null): readonly PublishUser[] {
  const [users, setUsers] = useState<readonly PublishUser[]>([])
  const latest = useRef(read)
  latest.current = read
  useEffect(() => {
    setUsers([])
    if (!key) return
    let live = true
    void latest.current().then((next) => { if (live) setUsers(next) })
    return () => { live = false }
  }, [key])
  return users
}

/**
 * Beside the draft's state while it has changes that are not live: "Used by N automations · they get this on their
 * next run", their names in the tooltip. Publish itself acts at once.
 */
export function PublishImpact({ users }: { users: readonly PublishUser[] }) {
  if (users.length === 0) return null
  return (
    <span className="automation-publish-impact" data-testid="publish-impact" title={users.map((user) => user.name).join(', ')}>
      {publishImpactLine(users.length)}
    </span>
  )
}
