import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useGroupsStore } from '../../stores/groupsStore'
import { Modal } from '../ui/Modal'

/**
 * Leave a Group, or delete it as its owner. Both revoke this device once they commit, so each asks first; delete
 * also asks for the Group's name. The dialog follows the store's pending departure, not the open view: a lost reply
 * keeps it open with "Can't confirm yet" and Check again, which reads the receipt under the same operation before
 * anything is sent (Rule 4), even after the Group left the list.
 */
export function GroupDeparture() {
  const { departure, online, save, closeDeparture } = useGroupsStore()
  const [typed, setTyped] = useState('')
  if (!departure) return null
  const { view, kind, stage, error } = departure
  const { group } = view
  const leaving = kind === 'leave'
  const title = leaving ? 'Leave Group' : 'Delete Group'
  const busy = stage === 'busy'
  const unsure = stage === 'uncertain'
  const ready = leaving || typed === group.name
  // A retry repeats the very same request, so it reads the same frozen operation.
  const send = () =>
    void save(
      view,
      leaving ? { kind: 'leave' } : { kind: 'delete', name: unsure ? group.name : typed }
    )
  return createPortal(
    <Modal
      open
      title={title}
      className="group-dialog"
      closeDisabled={busy || unsure}
      keepOnBackdrop
      onClose={closeDeparture}
      footer={
        unsure ? (
          <button className="settings-btn" disabled={!online} onClick={send}>
            Check again
          </button>
        ) : (
          <button
            className="settings-btn danger"
            aria-label={(leaving ? 'Confirm leaving ' : 'Confirm deleting ') + group.name}
            disabled={busy || !online || !ready}
            onClick={send}
          >
            {title}
          </button>
        )
      }
    >
      {unsure ? null : leaving ? (
        <p>Leave {group.name}? You need a new invitation to join again.</p>
      ) : (
        <>
          <p>Delete {group.name} and all its messages for everyone? This cannot be undone.</p>
          <label>
            Type the Group name to confirm
            <input
              aria-label="Type the Group name"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
        </>
      )}
      {error && <p role={unsure ? 'status' : 'alert'}>{error}</p>}
    </Modal>,
    document.body
  )
}
