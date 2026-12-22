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
 * Settings → Providers and Settings → Devices share it. Nothing shows when there is no other computer.
 */
export function ComputerPicker({
  value,
  computers,
  onChange,
  allComputersValue,
  title = 'Changes on this page apply to the chosen computer',
  label = 'Applying settings for',
  own = 'This device'
}: {
  /** The node shown, `''` for this device. */
  value: string
  computers: readonly PickerComputer[]
  onChange: (node: string) => void
  allComputersValue?: string
  title?: string
  /** The words before the picker. */
  label?: string
  /** This computer, as the list names it. */
  own?: string
}) {
  if (!computers.length) return null
  return (
    <span className="prov-scope" title={title}>
      <span className="prov-scope-label">{label}</span>
      <Select
        ariaLabel="Computer"
        size="small"
        value={value}
        onChange={onChange}
        options={[
          ...(allComputersValue ? [{ value: allComputersValue, label: 'All computers' }] : []),
          { value: '', label: own },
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
