import type { AccessRow } from '../../../../shared/access'
import { DeviceIcon, MousseMark } from './marks'
import type { Tone } from './pairState'
import { Dot } from './parts'
import './access.css'

/** What a device's pill shows beside its name. */
export interface PillState {
  tone: Tone
  /** Its state in words, for the tooltip. */
  status: string
}

/** One device of the list; `level` is left out of what the page of a computer can't say. */
export type ListedDevice = Pick<AccessRow, 'device' | 'name' | 'kind'> & Partial<AccessRow>

interface ListProps {
  /** The device that is open. */
  opened?: string
  onOpen: (device: string) => void
  pill: (device: ListedDevice) => PillState
}

function DevicePill({ device, opened, onOpen, pill }: ListProps & { device: ListedDevice }) {
  const { tone, status } = pill(device)
  const on = opened === device.device
  return (
    <button
      type="button"
      className={`dp-pill${on ? ' selected' : ''}${tone === 'off' ? ' dim' : ''}`}
      aria-pressed={on}
      title={`${device.name}: ${status}`}
      data-device-node={device.device}
      onClick={() => onOpen(device.device)}
    >
      <DeviceIcon phone={device.kind === 'phone'} />
      <span>{device.name}</span>
      {(tone === 'ask' || tone === 'warn') && <Dot tone={tone} title={tone === 'ask' ? 'Needs an answer' : 'Needs a look'} />}
    </button>
  )
}

/** The devices on the Mousse ID in a row of their own, then the ones paired by hand. */
export function DeviceRows({ account, others, ...list }: ListProps & { account: readonly ListedDevice[]; others: readonly ListedDevice[] }) {
  return [account, others].map((devices, index) => {
    const mark = devices === account
    return devices.length ? (
      <div key={index} className="dp-row" role="group" aria-label={mark ? 'On the Mousse ID' : 'Paired by hand'}>
        {mark && (
          <span className="dp-row-mark" title="On the Mousse ID">
            <MousseMark size={18} />
          </span>
        )}
        <div className="dp-pills">
          {devices.map((device) => (
            <DevicePill key={device.device} device={device} {...list} />
          ))}
        </div>
      </div>
    ) : null
  })
}
