import type { BridgeAccessThere } from '../../shared/net/local'
import type { AccessThere } from '../../shared/netEngine/deviceAccess'
import type { AskedLevel, Level } from '../../shared/access'

export { levelThere } from '../../shared/netEngine/deviceAccess'

/** The levels it can ask for now. */
export const askable = (there: AccessThere): AskedLevel[] => (there.kind === 'level' ? there.raise : [])

/** The same for a computer of the older network; undefined until it answered. */
export const levelOnOld = (there: BridgeAccessThere | undefined): Level | undefined =>
  there?.state === 'known' ? there.access.level : there ? 'off' : undefined
