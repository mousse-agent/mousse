import type { Starter } from '../../src/shared/access'
import { ONLY_HERE, type StarterAccess } from '../../src/mms/access/AccessGate'
import { workExit, type WorkClients, type WorkExit } from '../../src/mms/access/workExit'
import type { RemoteComputersPort } from '../../src/mms/protocol/remoteComputersPort'

/** The way out as the bridge builds it, over a test's own port. `leaves`: the work that may, this computer's alone by default. */
export function exitOver(computers: RemoteComputersPort, leaves: (starter: Starter) => boolean = (starter) => starter === 'local'): WorkExit {
  const access: StarterAccess = { ...ONLY_HERE, mayLeave: leaves }
  return workExit(() => ({ computers, bots: {} }) as unknown as WorkClients, access, { identityOf: (node) => node, nameOf: () => 'laptop' })
}
