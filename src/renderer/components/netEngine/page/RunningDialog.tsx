import type { RunningChoice, RunningWork } from '../../../../shared/bridge/workRunning'
import { Modal } from '../../ui/Modal'

/** A change the computer has not made yet, because the device's threads run there with more than it would leave. */
export interface RunningAsk {
  /** The device that started them. */
  name: string
  work: RunningWork
  /** It turns the device off there, which stops them: they can't finish first. */
  off: boolean
  /** The computer they run on, when it isn't this one. */
  place?: string
  /** What the person picked; nothing for Cancel, and nothing has changed then. */
  onChoose: (choice?: Exclude<RunningChoice, 'ask'>) => void
}

/** What becomes of the threads a device runs here when its access is lowered, or it is turned off. */
export function RunningDialog({ ask: { name, work, off, place, onChoose } }: { ask: RunningAsk }) {
  const one = work.count === 1
  const it = one ? 'it' : 'them'
  const which = work.name ? `“${work.name}”` : one ? 'A thread' : `${work.count} threads`
  const runs = `${which} from ${name} ${one ? 'is' : 'are'} still running`
  const button = 'settings-btn devices-dialog-btn'
  return (
    <Modal
      open
      title={`${name} is working ${place ? `on ${place}` : 'here'}`}
      onClose={() => onChoose()}
      footer={
        <>
          <button type="button" className={button} onClick={() => onChoose()}>
            Cancel
          </button>
          {!off && (
            <button
              type="button"
              className={button}
              data-action="finish"
              onClick={() => onChoose('finish')}
            >
              Let {it} finish
            </button>
          )}
          <button
            type="button"
            className={`${button} danger-fill`}
            data-action="stop"
            onClick={() => onChoose('stop')}
          >
            {off ? `Stop ${it} and turn off` : `Stop ${it}`}
          </button>
        </>
      }
    >
      <div className="devices-dialog" data-mousse-decision="">
        <p>
          {off
            ? `${runs}. Turning ${name} off stops ${it}.`
            : `${runs} with the access it had. Stop ${it}, or let ${it} finish like that?`}
        </p>
      </div>
    </Modal>
  )
}
