import type { ReactNode } from 'react'
import { Plus } from '../../../lib/icons'

/** From here a Find field helps more than it is in the way. */
export const FIND_FROM = 10

/** The page's title, whose devices it shows, and Add a device. */
export function DevicesHead({
  computerMenu,
  find,
  onAdd,
  addDisabled
}: {
  computerMenu?: ReactNode
  /** Find a device by name, once there are many. */
  find?: { text: string; onText: (text: string) => void }
  /** Absent where nothing can be added from here, and on the Add page itself. */
  onAdd?: () => void
  addDisabled?: boolean
}) {
  return (
    <header className="dp-title">
      <h2>Devices</h2>
      {computerMenu}
      <span className="dp-title-end">
        {find && (
          <input
            className="settings-input dp-find"
            type="search"
            placeholder="Find"
            aria-label="Find a device"
            value={find.text}
            onChange={(event) => find.onText(event.target.value)}
          />
        )}
        {onAdd && (
          <span data-settings-anchor="let-device-in">
            <button type="button" className="settings-btn" disabled={addDisabled} onClick={onAdd}>
              <Plus size={14} aria-hidden="true" /> Add a device
            </button>
          </span>
        )}
      </span>
    </header>
  )
}
