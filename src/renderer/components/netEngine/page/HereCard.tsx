import { useState, type ReactNode } from 'react'
import type { PersonRow, Whose } from '../../../../shared/people'
import { deviceOf, isMe } from '../../../lib/people'
import { ChevronDown } from '../../../lib/icons'
import type { DeviceView } from './deviceView'
import { DeviceIcon } from './marks'
import { usePage } from './pageApi'
import { CardHead, Line, Popup, Side, SideName, TextButton } from './parts'
import { PlaceBox } from './People'
import { shortVersion } from './versions'

const useAbout = () => {
  const { platform, current } = usePage()
  return [platform, current && `Mousse ${shortVersion(current)}`].filter(Boolean).join(' · ')
}

/** The top of this computer's card in Add a device. */
export const ThisComputerHead = ({ children }: { children?: ReactNode }) => (
  <CardHead icon={<DeviceIcon phone={false} size={17} />} name="This computer" sub={useAbout()}>
    {children}
  </CardHead>
)

/** Why a device that doesn't use this computer can't be let in now (`AccessHere.change`). */
const CANNOT = {
  now: undefined,
  offline: 'It needs to be connected first.',
  link: 'It needs pairing first.',
  one_way: 'You added it over SSH, so only you use it.'
} as const

/** The left card: this computer, and whose the device is, which says what it may do here. */
export function HereCard({ view, person }: { view: DeviceView; person?: PersonRow }) {
  const page = usePage()
  const { people } = page
  const [moving, setMoving] = useState(false)
  const { name, node, behind, engine } = view
  const device = deviceOf(people, [node, ...view.others])
  const here = engine?.access.here
  const level = person?.level ?? people?.unplaced.find((item) => item.device === device?.device)?.level
  // It was never let in, though the one it belongs to may do things here: it is only used from here.
  const out = view.inside === 'never' && !!level && level !== 'off'
  const let_ = (whose: Whose) => void page.change(`${name} can use this computer`, { method: 'netEngine.access.let', params: { node, whose } })
  return (
    <Side id="here" label="This computer">
      <SideName name="This computer" sub={useAbout()} />
      <div className="dp-uses">
        <Line label="Whose">
          {device && people ? (
            <span className="pp-move">
              <button type="button" className="dp-text" data-popup="" aria-expanded={moving} disabled={!people.mayChange} title={`Say whose ${name} is`} onClick={() => setMoving(!moving)}>
                {person ? (isMe(person.id) ? 'Mine' : person.name) : 'Not said yet'}
                <ChevronDown size={12} aria-hidden="true" />
              </button>
              {moving && (
                <Popup label={`Whose is ${name}?`} form onClose={() => setMoving(false)}>
                  <PlaceBox device={device} people={people} current={person} onDone={page.reload} onClose={() => setMoving(false)} />
                </Popup>
              )}
            </span>
          ) : null}
        </Line>
        {out && (
          <Line label="Doesn’t use it" title={here && CANNOT[here.change]}>
            {here?.change === 'now' && person && (
              <TextButton className="accent" disabled={page.busy} onClick={() => let_(person.id)}>
                Let it
              </TextButton>
            )}
          </Line>
        )}
        {out && here && CANNOT[here.change] && <p className="dp-muted">{CANNOT[here.change]}</p>}
        {here?.unused && level !== 'off' && <p className="dp-muted">It doesn’t use this computer yet{behind ? ': it needs an update first' : ''}.</p>}
      </div>
    </Side>
  )
}
