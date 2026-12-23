import type { ReactNode } from 'react'
import { DeviceIcon, MousseMark } from './marks'
import type { Tone } from './pairState'
import { Dot } from './parts'

/** One device in the row at the top: a device of the list, or one that waits to be let in. */
export interface Pill {
  node: string
  name: string
  phone: boolean
  tone: Tone
  /** Its state in words, for the tooltip. */
  status: string
  fromAccount: boolean
}

/** Up to here both groups fit side by side. */
const FEW = 5

/** The devices, by name only: the ones the Mousse ID brought in a group of their own, marked by its icon. */
export function DevicePills({ pills, selected, onSelect }: { pills: readonly Pill[]; selected?: string; onSelect: (node: string) => void }) {
  const account = pills.filter((pill) => pill.fromAccount)
  const rest = pills.filter((pill) => !pill.fromAccount)
  const group = (list: readonly Pill[], mark?: ReactNode) =>
    list.length > 0 && (
      <div className="dp-group">
        <i className="dp-group-fill" data-move={mark ? 'group-id' : 'group-rest'} data-move-as="size" />
        {mark}
        <div className="dp-pills">
          {list.map((pill) => (
            <button
              key={pill.node}
              type="button"
              className={`dp-pill${pill.node === selected ? ' selected' : ''}${pill.tone === 'off' ? ' dim' : ''}`}
              aria-pressed={pill.node === selected}
              title={`${pill.name}: ${pill.status}`}
              data-device-node={pill.node}
              data-move={`pill-${pill.node}`}
              onClick={() => onSelect(pill.node)}
            >
              {pill.node === selected && <i className="dp-sel" data-move="selected" data-move-as="size" />}
              <DeviceIcon phone={pill.phone} />
              <span>{pill.name}</span>
              {(pill.tone === 'ask' || pill.tone === 'warn') && <Dot tone={pill.tone} title={pill.tone === 'ask' ? 'Wants in' : 'Needs a look'} />}
            </button>
          ))}
        </div>
      </div>
    )
  return (
    <div className={`dp-groups${pills.length < FEW ? ' few' : ''}`} role="group" aria-label="Devices">
      {group(
        account,
        <span className="dp-group-mark" data-move="group-mark" role="img" aria-label="On your Mousse ID" title="On your Mousse ID">
          <MousseMark size={18} />
        </span>
      )}
      {group(rest)}
    </div>
  )
}
