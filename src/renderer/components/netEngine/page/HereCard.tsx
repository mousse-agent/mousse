import type { ReactNode } from 'react'
import type { AccessRow } from '../../../../shared/access'
import type { DeviceView } from './deviceView'
import { DeviceIcon } from './marks'
import { DeviceMode } from './Mode'
import { usePage } from './pageApi'
import type { Place } from './place'
import { CardHead, Side, SideName } from './parts'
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

/** Why the mode of a device that doesn't use this computer can't be changed now (`AccessHere.change`). */
const cannot = ({ node, name }: Place) => ({
  now: undefined,
  offline: 'It needs to be connected first.',
  link: 'It needs pairing first.',
  one_way: `You added it over SSH, so only ${node ? `${name} uses` : 'you use'} it.`
})

/** The left card: the computer whose page it is, and what the device may do on it. The card stays; what it says of a device is new. */
export function HereCard({ view, row }: { view: DeviceView; row?: AccessRow }) {
  const { place, can } = usePage()
  const { node, behind, engine } = view
  const here = engine?.access.here
  const why = here && cannot(place)[here.change]
  const level = here?.level ?? row?.level
  return (
    <Side id="here" label={place.start}>
      <SideName name={place.start} sub={useAbout()} />
      <div key={node} className="dp-uses">
        {row && <DeviceMode row={row} now={row.fresh && !why ? {} : { level, projects: row.projects }} fixed={!!why || !can('deviceAccess.set')} />}
        {why && <p className="dp-muted">{why}</p>}
        {here?.unused && <p className="dp-muted">It doesn’t use {place.name} yet{behind ? ': it needs an update first' : ''}.</p>}
      </div>
    </Side>
  )
}
