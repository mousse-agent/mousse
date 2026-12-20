import { FolderOpen, GitFork } from '../lib/icons'

/** A new chat offers direct project actions while there is no project at all, on whichever computer it runs. */
export const offersAddProject = (projectCount: number): boolean => projectCount === 0

/** Direct actions of an empty new chat with no projects: open a folder or clone a repository. */
export function EmptyThreadAddProject({ onOpenFolder, onCloneRepo }: { onOpenFolder: () => void; onCloneRepo: () => void }) {
  return (
    <div className="chat-empty-add-project">
      <button type="button" className="chat-empty-action chat-empty-project-action" onClick={onOpenFolder}>
        <FolderOpen size={14} aria-hidden="true" />
        <span>Open folder</span>
      </button>
      <button type="button" className="chat-empty-action chat-empty-project-action" onClick={onCloneRepo}>
        <GitFork size={14} aria-hidden="true" />
        <span>Clone repo</span>
      </button>
    </div>
  )
}
