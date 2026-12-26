import { useState, type ReactNode } from 'react'
import type { PersonRow, Whose } from '../../../../shared/people'
import { deviceOf, isMe } from '../../../lib/people'
import { ChevronDown } from '../../../lib/icons'
import type { DeviceView } from './deviceView'
import { DeviceIcon } from './marks'
import { usePage } from './pageApi'
import type { Place } from './place'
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
const cannot = ({ node, name }: Place) => ({
  now: undefined,
  offline: 'It needs to be connected first.',
  link: 'It needs pairing first.',
  one_way: `You added it over SSH, so only ${node ? `${name} uses` : 'you use'} it.`
})

/** The left card: the computer whose page it is, and whose the device is, which says what it may do there. */
export function HereCard({ view, person }: { view: DeviceView; person?: PersonRow }) {
  const page = usePage()
  const { people, place } = page
  const [moving, setMoving] = useState(false)
  const { name, node, behind, engine } = view
  const device = deviceOf(people, [node, ...view.others])
  const here = engine?.access.here
  const level = person?.level ?? people?.unplaced.find((item) => item.device === device?.device)?.level
  // It was never let in, though the one it belongs to may do things here: it is only used from here.
  const out = view.inside === 'never' && !!level && level !== 'off'
  const why = out && here ? cannot(place)[here.change] : undefined
  const let_ = (whose: Whose) =>
    void page.change(`${name} can use ${place.name}`, place.node ? { method: 'people.let', params: { node: place.node, device: node } } : { method: 'netEngine.access.let', params: { node, whose } })
  const whose = person ? (isMe(person.id) ? place.mine : person.name) : 'Not said yet'
  return (
    <Side id="here" label={place.start}>
      <SideName name={place.start} sub={useAbout()} />
      <div className="dp-uses">
        <Line label="Whose">
          {!device || !people ? null : !people.mayChange ? (
            <b>{whose}</b>
          ) : (
            <span className="pp-move">
              <button type="button" className="dp-text" data-popup="" aria-expanded={moving} title={`Say whose ${name} is`} onClick={() => setMoving(!moving)}>
                {whose}
                <ChevronDown size={12} aria-hidden="true" />
              </button>
              {moving && (
                <Popup label={`Whose is ${name}?`} form onClose={() => setMoving(false)}>
                  <PlaceBox device={device} current={person} onClose={() => setMoving(false)} />
                </Popup>
              )}
            </span>
          )}
        </Line>
        {out && (
          <Line label="Doesn’t use it" title={why}>
            {here?.change === 'now' && person && page.can(place.node ? 'people.let' : 'netEngine.access.let') && (
              <TextButton className="accent" disabled={page.busy} onClick={() => let_(person.id)}>
                Let it
              </TextButton>
            )}
          </Line>
        )}
        {why && <p className="dp-muted">{why}</p>}
        {here?.unused && level !== 'off' && <p className="dp-muted">It doesn’t use {place.name} yet{behind ? ': it needs an update first' : ''}.</p>}
      </div>
    </Side>
  )
}
