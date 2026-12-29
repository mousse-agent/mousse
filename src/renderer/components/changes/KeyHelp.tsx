import { Modal } from '../ui/Modal'

/** `?`: the keys that work here and what each does. */
export function KeyHelp({ open, keys, onClose }: { open: boolean; keys: ReadonlyArray<readonly [string, string]>; onClose: () => void }) {
  return (
    <Modal open={open} title="Keyboard shortcuts" onClose={onClose} className="changes-help">
      <dl className="changes-help-list">
        {keys.map(([key, text]) => (
          <div key={key} className="changes-help-row">
            <dt><kbd>{key}</kbd></dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  )
}
