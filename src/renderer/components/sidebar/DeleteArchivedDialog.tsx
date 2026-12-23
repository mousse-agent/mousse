import { createPortal } from 'react-dom'
import { deleteDialogCopy, type DeleteRequest } from '../../lib/archivedThreads'
import { Modal } from '../ui/Modal'

/**
 * Confirms a permanent delete of archived threads. Focus starts on the dialog, never on Delete, so a stray Enter
 * does nothing; Escape, Cancel and the close button delete nothing. Delete closes it at once: the sidebar hides the
 * rows and a refusal comes back as a toast.
 */
export function DeleteArchivedDialog({ request, onConfirm, onCancel }: {
  request: DeleteRequest
  onConfirm: () => void
  onCancel: () => void
}) {
  const copy = deleteDialogCopy(request)
  // In the document's body: the sidebar it opens from is a size container, which pins a fixed overlay inside it.
  return createPortal(
    <Modal
      open
      title={copy.title}
      className="archived-delete-dialog"
      onClose={onCancel}
      footer={<>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn btn-danger" data-testid="archived-delete-confirm" onClick={onConfirm}>
          {copy.confirm}
        </button>
      </>}
    >
      <p className="archived-delete-body">{copy.body}</p>
    </Modal>,
    document.body
  )
}
