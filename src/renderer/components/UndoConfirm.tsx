import { useRef, type RefObject } from 'react'
import type { RestoreReview } from '../../shared/promptHistory'
import { FileExtIcon } from '../chat/components/agent-elements/icons/file-ext-icon'
import { splitPath } from './filesSearchState'
import { CardPopover } from './sideCard/CardPopover'
import './sideCard/gitSection.css'
import './undoConfirm.css'

interface UndoConfirmProps {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  review: RestoreReview
  onConfirm: () => void
  onClose: () => void
}

/** Asked at the Undo button before a turn is undone: the files Undo would change now, and what it does to each. */
export function UndoConfirm({ open, anchorRef, review, onConfirm, onClose }: UndoConfirmProps) {
  const confirmRef = useRef<HTMLButtonElement>(null)
  const count = review.files.length + (review.moreFiles ?? 0)
  return (
    <CardPopover open={open} anchorRef={anchorRef} placement="below-end" label="Undo this turn" className="side-card-git-branch-popover" initialFocusRef={confirmRef} sizeKey={count} onClose={onClose}>
      <p className="side-card-git-branch-message">Undo this turn? {count === 1 ? '1 file' : `${count} files`} will change.</p>
      <ul className="undo-confirm-files" tabIndex={0} aria-label="Files Undo changes">
        {review.files.map(({ path, change }) => {
          const { dir, name } = splitPath(path)
          return (
            <li key={path} title={path}>
              <FileExtIcon filename={name} className="undo-confirm-icon" />
              <span className="undo-confirm-name">{name}</span>
              <span className="undo-confirm-folder">{dir.slice(0, -1)}</span>
              <span className="undo-confirm-change">{change}</span>
            </li>
          )
        })}
        {review.moreFiles ? <li className="undo-confirm-more">and {review.moreFiles} more</li> : null}
      </ul>
      <div className="side-card-git-popover-actions">
        <button type="button" className="side-card-git-submit side-card-git-submit-quiet" onClick={() => { onClose(); anchorRef.current?.focus() }}>
          Cancel
        </button>
        <button ref={confirmRef} type="button" className="side-card-git-submit" onClick={() => { onClose(); onConfirm() }}>
          Undo
        </button>
      </div>
    </CardPopover>
  )
}
