import type { ReactNode } from 'react'
import mousseMark from '../../../assets/mousse_mark.svg'
import { Globe, Laptop, Link2, Server, Smartphone, TerminalSquare, Wifi } from '../../../lib/icons'
import type { DeviceWay } from '../../../../shared/netEngine/local'

/** Mousse's mouse, head only: what came with the Mousse ID, and Mousse's own relay. */
export const MousseMark = ({ size = 16, className }: { size?: number; className?: string }) => (
  <img src={mousseMark} width={size} height={size} alt="" draggable={false} className={className} />
)

/** Tailscale's nine dots, in the text's colour. */
export const TailscaleMark = ({ size = 15 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    {[0, 1, 2].flatMap((row) =>
      [0, 1, 2].map((column) => (
        <circle
          key={`${row}${column}`}
          cx={5 + column * 7}
          cy={5 + row * 7}
          r={2.3}
          opacity={row === 1 || (row === 2 && column === 1) ? 1 : 0.35}
        />
      ))
    )}
  </svg>
)

const WAY_ICON: Readonly<Record<DeviceWay, (size: number) => ReactNode>> = {
  lan: (size) => <Wifi size={size} />,
  tailnet: (size) => <TailscaleMark size={size} />,
  public: (size) => <Globe size={size} />,
  tunnel: (size) => <Link2 size={size} />,
  ssh: (size) => <TerminalSquare size={size} />,
  relay: (size) => <MousseMark size={size + 3} />
}

export const WayIcon = ({ way, ownRelay, size = 15 }: { way: DeviceWay; ownRelay?: boolean; size?: number }) => (
  <>{way === 'relay' && ownRelay ? <Server size={size} /> : WAY_ICON[way](size)}</>
)

export const DeviceIcon = ({ phone, size = 15 }: { phone: boolean; size?: number }) =>
  phone ? <Smartphone size={size} /> : <Laptop size={size} />
