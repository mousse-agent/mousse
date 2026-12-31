import type { WorktreeFolderStatus } from '../../../shared/storage'
import { ChevronRight } from '../../lib/icons'
import { SettingsRow } from '../settings/SettingsRow'

/** What the Worktree folder row says under its title. */
function folderDescription(status: WorktreeFolderStatus | undefined) {
  if (!status) return 'Loading…'
  const earlier = status.previous.length > 0 && <span className="storage-rule-line">
    Worktrees made earlier stay where they are: {status.previous.map((entry, index) => <span key={entry.folder}>{index > 0 && ', '}<code className="storage-folder-path">{entry.folder}</code>{!entry.connected && ' (drive not connected)'}</span>)}.
  </span>
  if (!status.folder) return <>
    <span className="storage-rule-line">New worktrees go in Mousse's own folder, <code className="storage-folder-path">{status.defaultFolder}</code>.</span>
    {earlier}
  </>
  return <>
    <span className="storage-rule-line">New worktrees go in <code className="storage-folder-path">{status.folder}</code>, one folder per project.</span>
    {!status.connected && <span className="storage-rule-line storage-folder-offline" data-testid="storage-worktree-folder-offline">Drive not connected. Threads with worktrees there wait for it, and new worktrees go in Mousse's own folder until it is back.</span>}
    {earlier}
  </>
}

/**
 * Settings → Storage → Worktree folder: where new worktrees go, on another drive for example. Choosing a folder opens the
 * system's folder picker; Use default goes back to Mousse's own folder. Worktrees already made never move.
 */
export function WorktreeFolderRow({ status, busy, refusal, onChoose, onReset }: {
  status: WorktreeFolderStatus | undefined
  busy: boolean
  /** Why the folder just picked was refused, shown under the row's description. */
  refusal?: string
  onChoose: () => void
  onReset: () => void
}) {
  return <SettingsRow
    data-testid="storage-worktree-folder"
    title="Worktree folder"
    anchor="storage-worktree-folder"
    description={<>
      {folderDescription(status)}
      {refusal && <span className="storage-rule-line storage-error" role="alert" data-testid="storage-worktree-folder-refused">{refusal}</span>}
    </>}
    control={<>
      {status?.folder && <button type="button" className="storage-link" data-testid="storage-worktree-folder-reset" disabled={busy} onClick={onReset}>Use default</button>}
      <button type="button" className="storage-link" aria-label="Choose worktree folder" data-testid="storage-worktree-folder-choose" disabled={busy || !status} onClick={onChoose}>{status?.folder ? 'Choose…' : 'Default'} <ChevronRight size={14} /></button>
    </>}
  />
}
