import type { NodeId } from '../../../shared/net'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { runsOfDevice, stopDeviceRuns } from './deviceRuns'
import { remoteChainPrefix } from './remoteAgent'

export interface DeviceCleanup {
  /** Queued messages the device sent that had not started, now removed. */
  queued: number
  /** Standing "Always for this thread" rules a person on the device made, now revoked. */
  rules: number
  /** Turns that worked here for the device, now stopped. */
  turns: number
  /** Messages its agents sent that waited for a person here (issue #2045), now dropped as Stop would. */
  held: number
}

/**
 * What a device that may no longer work on threads here (it was blocked, removed, or made view only) leaves behind on
 * this computer, taken away: the messages it queued that no turn has started, the "Always for this thread" rules it made
 * (they would answer the owner's own turns without asking), what its agents sent that waits for a person, and with
 * `runs` the turns at work for it. Without `runs` a person was asked about those (`Running`). Its streams, terminals and
 * held results are closed by the network layer; this is the work only the owner's data can say. Each step goes on when
 * another fails.
 */
export async function cleanUpDevice(
  services: MmsProfileServices,
  node: string,
  { runs: withRuns }: { runs: boolean }
): Promise<DeviceCleanup> {
  const done: DeviceCleanup = { queued: 0, rules: 0, turns: 0, held: 0 }
  const warn = (what: string, error: unknown): void =>
    console.warn(`cleaning up after a device could not ${what}`, {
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
  try {
    const runs = withRuns ? runsOfDevice(services, [node]) : []
    await stopDeviceRuns(services, runs)
    done.turns = runs.length
  } catch (error) {
    warn('stop its turns', error)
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
