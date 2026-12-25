import type { Starter } from '../../src/shared/accessByPerson'
import type { StarterAccess } from '../../src/mms/access/PersonAccess'
import { workExit, type WorkClients, type WorkExit } from '../../src/mms/access/workExit'
import type { RemoteComputersPort } from '../../src/mms/protocol/remoteComputersPort'

/** The way out as the bridge builds it, over a test's own port. `leaves`: whose work may, this computer's alone by default. */
export function exitOver(computers: RemoteComputersPort, leaves: (starter: Starter) => boolean = (starter) => starter === 'local'): WorkExit {
  const access: StarterAccess = { mayStart: () => true, sameStarter: (a, b) => a === b, mayLeave: leaves }
  return workExit({ computers, bots: {} } as WorkClients, access, () => 'LAPTOP')
}
