import { Select } from '../ui/Select'
import '../../styles/providers.css'

/** One of the user's other computers in the picker, with the words its option carries. */
export interface PickerComputer {
  node: string
  name: string
  /** After the name, in brackets: "offline", "needs update". */
  note?: string
  disabled?: boolean
}

/**
 * "Applying settings for", the computer a settings page acts on: this device, or another of the user's computers.
 * Settings → Providers and Settings → Devices share it. `onOpen` lets a page read what its options need only once
 * the list opens. Nothing shows when there is no other computer.
 */
export function ComputerPicker({
  value,
  computers,
  onChange,
  onOpen,
  title = 'Changes on this page apply to the chosen computer'
}: {
  /** The node shown, `''` for this device. */
  value: string
  computers: readonly PickerComputer[]
  onChange: (node: string) => void
  onOpen?: () => void
  title?: string
}) {
  if (!computers.length) return null
  return (
    <span className="prov-scope" title={title}>
      <span className="prov-scope-label">Applying settings for</span>
      <Select
        ariaLabel="Computer"
        size="small"
        value={value}
        onChange={onChange}
        onOpen={onOpen}
        options={[
          { value: '', label: 'This device' },
          ...computers.map((entry) => ({
            value: entry.node,
            label: entry.note ? `${entry.name} (${entry.note})` : entry.name,
            textValue: entry.name,
            disabled: entry.disabled && entry.node !== value
          }))
        ]}
      />
    </span>
  )
}
