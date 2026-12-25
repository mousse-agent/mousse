import type { RunningWork } from '../../../../shared/bridge/workRunning'
import { Modal } from '../../ui/Modal'

/** A removal the computer has not made yet, because the device's threads still run there. */
export interface RunningAsk {
  /** The device that started them. */
  name: string
  work: RunningWork
  /** Whether to remove it; nothing has changed when not. */
  onChoose: (remove: boolean) => void
}

/** Asks before a device is removed whose threads still run here: they stop with it. */
export function RunningDialog({ ask: { name, work, onChoose } }: { ask: RunningAsk }) {
  const one = work.count === 1
  const it = one ? 'it' : 'them'
  const which = work.name ? `“${work.name}”` : one ? 'A thread' : `${work.count} threads`
  const button = 'settings-btn devices-dialog-btn'
  return (
    <Modal
      open
      title={`${name} is working here`}
      onClose={() => onChoose(false)}
      footer={
        <>
          <button type="button" className={button} onClick={() => onChoose(false)}>
            Cancel
          </button>
          <button
            type="button"
            className={`${button} danger-fill`}
            data-action="stop"
            onClick={() => onChoose(true)}
          >
            Stop {it} and remove
          </button>
        </>
      }
    >
      <div className="devices-dialog" data-mousse-decision="">
        <p>
          {which} from {name} {one ? 'is' : 'are'} still running. Removing {name} stops {it}.
        </p>
      </div>
    </Modal>
  )
}
