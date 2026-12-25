import type { BridgeAccessThere } from '../../../../shared/net/local'
import type { AccessThere } from '../../../../shared/netEngine/deviceAccess'
import type { AskedLevel, Level } from '../../../../shared/people'

/** What this computer may do on another one, as far as that is known, whatever stands in the way of using it now. */
export const levelThere = (there: AccessThere): Level | undefined =>
  (there.kind === 'level' ? there.level : there.kind === 'offline' || there.kind === 'reading' ? there.last : undefined) as Level | undefined

/** The levels it can ask for now. */
export const askable = (there: AccessThere): AskedLevel[] => (there.kind === 'level' ? (there.raise as AskedLevel[]) : [])

/** The same for a computer of the older network; undefined until it answered. */
export const levelOnOld = (there: BridgeAccessThere | undefined): Level | undefined =>
  there?.state === 'known' ? (there.access as { level?: Level }).level : there ? 'off' : undefined
