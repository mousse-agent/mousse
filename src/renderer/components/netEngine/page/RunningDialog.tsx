import type { RunningAnswer, RunningWork } from '../../../../shared/bridge/workRunning'
import { Modal } from '../../ui/Modal'

/** A change the computer has not made yet, because the device's threads still run there. */
export interface RunningAsk {
  /** The device that started them. */
  name: string
  work: RunningWork
  /**
   * What the change does: `lower` its access; turn it `off`, or
   * `give_up` this computer's own there, which stops them, so they can't finish first; `remove` it.
   */
  change: 'lower' | 'off' | 'give_up' | 'remove'
  /** The computer they run on, when it isn't this one. */
  place?: string
  /** What the person picked; nothing for Cancel, and nothing has changed then. */
  onChoose: (choice?: RunningAnswer['then']) => void
}

/** What becomes of the threads a device runs here when its access is lowered, or it is turned off or removed. */
export function RunningDialog({ ask: { name, work, change, place, onChoose } }: { ask: RunningAsk }) {
  const one = work.count === 1
  const it = one ? 'it' : 'them'
  const which = work.name ? `“${work.name}”` : one ? 'A thread' : `${work.count} threads`
  const runs = `${which} from ${name} ${one ? 'is' : 'are'} still running`
  const says = {
    lower: `${runs} with the access it had. Stop ${it}, or let ${it} finish like that?`,
    off: `${runs}. Turning ${name} off stops ${it}.`,
    give_up: `${runs}. Giving up its access stops ${it}.`,
    remove: `${runs}. Stop ${it}, or remove ${name} and let ${it} finish?`
  }
  const stop = { lower: `Stop ${it}`, off: `Stop ${it} and turn off`, give_up: `Stop ${it} and give up`, remove: `Stop ${it} and remove` }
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
          {change !== 'off' && change !== 'give_up' && (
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
            {stop[change]}
          </button>
        </>
      }
    >
      <div className="devices-dialog" data-mousse-decision="">
        <p>{says[change]}</p>
      </div>
    </Modal>
  )
}
