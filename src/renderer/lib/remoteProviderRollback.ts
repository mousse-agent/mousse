import type { InstanceSnapshot } from '../../shared/harness/status'
import type { ChatMessage } from '../../shared/types'
import { offersRollback } from '../chat/adapters/mousseToUI'
import { providersApi } from './providersComputer'
import { DEVICE_SCOPE, followRemoteProviders, loadProviderSnapshots, operationOutcome } from './providerSnapshots'
import type { ProviderOperationStarted } from '../../shared/harness/types'

/**
 * "Roll back to <version>" beside a failed turn of a thread on another computer: the provider entry the thread runs on
 * there, which that computer rolls back itself (`providers.instances.update` with the version, as its own Providers page
 * does, under its own access checks). Its list is read only while the thread's last turn failed in a way an earlier
 * version may fix, never just for opening the thread.
 */

/** How long a rollback there waits for that computer's first answer about its operations before starting anyway. */
const FIRST_READ_WAIT_MS = 5_000

/** Whether the thread's last turn ended failed, with an error an earlier version of its provider may fix. */
export function lastTurnFailedFixably(messages: readonly ChatMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role === 'user') return false
    if (message.role === 'system' && message.error) return offersRollback(message.error.code)
  }
  return false
}

/** The thread's provider entry in the list of `node`, once read. */
export function remoteRollbackSnapshot(snapshots: readonly InstanceSnapshot[] | undefined, instanceId: string | undefined): InstanceSnapshot | undefined {
  return instanceId ? snapshots?.find((snapshot) => snapshot.instanceId === instanceId) : undefined
}

/**
 * The calls a rollback on `node` makes: started there once this window follows that computer's operations, and over
 * when that operation ends there; its list is read again then, so the offer it no longer has goes.
 */
export function remoteRollbackCalls(node: string): {
  start: (instanceId: string, version: string) => Promise<ProviderOperationStarted>
  outcome: typeof operationOutcome
} {
  let stop: (() => void) | undefined
  return {
    start: async (instanceId, version) => {
      stop?.()
      await new Promise<void>((ready) => {
        const timer = setTimeout(ready, FIRST_READ_WAIT_MS)
        stop = followRemoteProviders(node, () => {
          clearTimeout(timer)
          ready()
        })
      })
      try {
        return await providersApi(node).instances.update(instanceId, version)
      } catch (error) {
        stop?.()
        stop = undefined
        throw error
      }
    },
    outcome: async (started) => {
      try {
        return await operationOutcome(started)
      } finally {
        stop?.()
        stop = undefined
        void loadProviderSnapshots(DEVICE_SCOPE, node)
      }
    }
  }
}
