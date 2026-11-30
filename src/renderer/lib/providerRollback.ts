import type { InstanceSnapshot } from '../../shared/harness/status'
import { rollbackRunnable } from '../../shared/harness/status'
import type { ProviderOperationEvent, ProviderOperationStarted } from '../../shared/harness/types'
import type { RollbackAction } from '../chat/components/agent-elements/turn-actions'
import { formatVersion } from '../components/providers/providerView'
import { readableError } from './errorText'

type Finished = Extract<ProviderOperationEvent, { phase: 'completed' | 'failed' | 'cancelled' }>

/**
 * "Roll back to <version>" for a failed turn's error: the thread's provider entry on this computer, while it offers
 * an earlier version Mousse can roll back to itself (a version its own install kept, or a command it can run).
 * Undefined otherwise (no offer, a command to run by hand, or no entry). `run` starts it (`providers.instances.update`
 * with the version), waits for it to end, and says how it went.
 */
export function providerRollbackAction(
  snapshot: InstanceSnapshot | undefined,
  calls: {
    start: (instanceId: string, version: string) => Promise<ProviderOperationStarted>
    outcome: (started: ProviderOperationStarted) => Promise<Finished>
    say: (tone: 'success' | 'error', message: string) => void
  }
): RollbackAction | undefined {
  const offer = snapshot?.rollback
  if (!snapshot || !offer || !rollbackRunnable(offer)) return undefined
  const shown = formatVersion(offer.version) ?? offer.version
  const name = snapshot.displayName
  return {
    label: `Roll back to ${shown}`,
    title: `Roll ${name} back to ${shown}, the version before its last update`,
    run: async () => {
      try {
        const end = await calls.outcome(await calls.start(snapshot.instanceId, offer.version))
        if (end.phase === 'completed') calls.say('success', `${name} is back on ${shown}.`)
        else if (end.phase === 'failed') calls.say('error', end.error.message)
      } catch (error) {
        calls.say('error', readableError(error, `${name} couldn't roll back to ${shown}.`))
      }
    }
  }
}
