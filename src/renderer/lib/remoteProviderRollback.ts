import type { InstanceSnapshot } from '../../shared/harness/status'
import type { ChatMessage } from '../../shared/types'
import { offersRollback } from '../chat/adapters/mousseToUI'
import { providersApi } from './providersComputer'
import { currentProfileBinding, DEVICE_SCOPE, followRemoteProviders, isCurrentProfileBinding, loadProviderSnapshots, operationOutcome } from './providerSnapshots'
import { UNKNOWN_COMPUTER_NAME, useComputersStore } from './computers'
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

/** How long a rollback there is followed before this window reads that computer's list to learn how it ended. */
export const REMOTE_ROLLBACK_CONFIRM_MS = 5 * 60_000

type Finished = Awaited<ReturnType<typeof operationOutcome>>

/** The name a person knows `node` by. */
const nameOf = (node: string): string => useComputersStore.getState().byNode[node]?.name ?? UNKNOWN_COMPUTER_NAME

/**
 * How a rollback there ended, read from that computer's list when its operation's end never came (its events could not
 * be read): done once the entry no longer offers that version (it runs it now), else not confirmed, never left waiting.
 */
async function reconcile(node: string, started: ProviderOperationStarted, version: string): Promise<Finished> {
  const unconfirmed = (): Finished => ({
    operationId: started.operationId,
    instanceId: started.instanceId,
    kind: started.kind,
    phase: 'failed',
    error: { code: 'protocol', message: `Couldn’t confirm the rollback on ${nameOf(node)}. Check Settings → Providers there.`, instanceId: started.instanceId }
  } as Finished)
  try {
    const entry = (await providersApi(node).snapshots(DEVICE_SCOPE)).find((snapshot) => snapshot.instanceId === started.instanceId)
    if (!entry || entry.install.state === 'installing' || entry.rollback?.version === version) return unconfirmed()
    return { operationId: started.operationId, instanceId: started.instanceId, kind: started.kind, phase: 'completed' } as Finished
  } catch {
    return unconfirmed()
  }
}

/**
 * The calls a rollback on `node` makes: started there once this window follows that computer's operations, and only
 * while the window is still bound to the profile it was asked in; over when that operation ends there, or, when its end
 * never comes, as that computer's list then reads (`reconcile`). Its list is read again at the end, so the offer it no
 * longer has goes.
 */
export function remoteRollbackCalls(node: string, confirmMs = REMOTE_ROLLBACK_CONFIRM_MS): {
  start: (instanceId: string, version: string) => Promise<ProviderOperationStarted>
  outcome: typeof operationOutcome
} {
  let stop: (() => void) | undefined
  let asked: string | undefined
  return {
    start: async (instanceId, version) => {
      stop?.()
      const binding = currentProfileBinding()
      await new Promise<void>((ready) => {
        const timer = setTimeout(ready, FIRST_READ_WAIT_MS)
        stop = followRemoteProviders(node, () => {
          clearTimeout(timer)
          ready()
        })
      })
      try {
        // The window moved to another profile meanwhile: nothing is sent for the profile it left.
        if (!isCurrentProfileBinding(binding)) throw new Error('The window switched profiles, so nothing was rolled back.')
        asked = version
        return await providersApi(node).instances.update(instanceId, version)
      } catch (error) {
        stop?.()
        stop = undefined
        throw error
      }
    },
    outcome: async (started) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), confirmMs) })
        const ended = await Promise.race([operationOutcome(started), late])
        return ended === 'late' ? await reconcile(node, started, asked ?? '') : ended
      } finally {
        clearTimeout(timer)
        stop?.()
        stop = undefined
        void loadProviderSnapshots(DEVICE_SCOPE, node)
      }
    }
  }
}
