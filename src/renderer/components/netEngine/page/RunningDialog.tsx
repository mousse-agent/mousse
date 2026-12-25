import type { RunningAnswer, RunningWork } from '../../../../shared/bridge/workRunning'
import { Modal } from '../../ui/Modal'

/** A removal the computer has not made yet, because the device's threads still run there. */
export interface RunningAsk {
  /** The device that started them. */
  name: string
  work: RunningWork
  /** What the person picked; nothing for Cancel, and nothing has changed then. */
  onChoose: (choice?: RunningAnswer['then']) => void
}

/** What becomes of the threads a device runs here when it is removed. */
export function RunningDialog({ ask: { name, work, onChoose } }: { ask: RunningAsk }) {
  const one = work.count === 1
  const it = one ? 'it' : 'them'
  const which = work.name ? `“${work.name}”` : one ? 'A thread' : `${work.count} threads`
  const button = 'settings-btn devices-dialog-btn'
  return (
    <Modal
      open
      title={`${name} is working here`}
      onClose={() => onChoose()}
      footer={
        <>
          <button type="button" className={button} onClick={() => onChoose()}>
            Cancel
          </button>
          <button type="button" className={button} data-action="finish" onClick={() => onChoose('finish')}>
            Let {it} finish
          </button>
          <button
            type="button"
            className={`${button} danger-fill`}
            data-action="stop"
            onClick={() => onChoose('stop')}
          >
            Stop {it} and remove
          </button>
        </>
      }
    >
      <div className="devices-dialog" data-mousse-decision="">
        <p>
          {which} from {name} {one ? 'is' : 'are'} still running. Stop {it}, or remove {name} and let {it} finish?
        </p>
      </div>
    </Modal>
  )
}
