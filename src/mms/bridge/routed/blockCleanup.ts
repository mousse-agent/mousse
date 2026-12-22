import type { NodeId } from '../../../shared/net'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { runsOfDevice, stopDeviceRun, type DeviceRun } from './deviceRuns'
import { remoteChainPrefix } from './remoteAgent'

export interface BlockCleanup {
  /** Queued messages the device sent that had not started, now removed. */
  queued: number
  /** Standing "Always for this thread" rules a person on the device made, now revoked. */
  rules: number
  /** Turns the device started that were still running, now stopped. */
  turns: number
  /** Messages its agents sent that waited for a person here (issue #2045), now dropped as Stop would. */
  held: number
}

/**
 * What a device that has just been blocked leaves behind on this computer, taken away: the messages
 * it queued that no turn has started, the "Always for this thread" rules it made (they would answer
 * the owner's own turns without asking), and the turns it started that are still running. Its
 * streams, terminals and held results are closed by the network layer; this is the work only the
 * owner's data can say. Each step goes on when another fails.
 */
export async function cleanUpBlockedDevice(
  services: MmsProfileServices,
  node: string
): Promise<BlockCleanup> {
  const done: BlockCleanup = { queued: 0, rules: 0, turns: 0, held: 0 }
  const warn = (what: string, error: unknown): void =>
    console.warn(`blocking a device could not ${what}`, {
      node,
      error: error instanceof Error ? error.message : String(error)
    })
  let threadIds: string[] = []
  try {
    threadIds = services.threads.listAllThreads().map((thread) => thread.id)
  } catch (error) {
    warn('list the threads', error)
  }
  for (const threadId of threadIds) {
    try {
      for (const item of services.orchestrator.listQueue(threadId)) {
        // A message a turn has claimed or drained has started; only what still waits goes.
        if (item.sentFrom?.node !== node || (item.state !== 'pending' && item.state !== 'steering')) continue
        if (services.orchestrator.removeQueuedItem(threadId, item.id)) done.queued += 1
      }
    } catch (error) {
      warn('remove its queued messages', error)
    }
  }
  let runs: DeviceRun[] = []
  try {
    runs = runsOfDevice(services, node)
  } catch (error) {
    warn('find its turns', error)
  }
  for (const run of runs) {
    try {
      await stopDeviceRun(services, run)
      done.turns += 1
    } catch (error) {
      warn('stop its turns', error)
    }
  }
  try {
    done.held = services.orchestrator.stopHeldFrom(remoteChainPrefix(node as NodeId))
  } catch (error) {
    warn('drop its held messages', error)
  }
  try {
    done.rules = services.orchestrator.clearApprovalRulesMadeBy(node)
  } catch (error) {
    warn('revoke its rules', error)
  }
  return done
}
