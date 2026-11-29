import type { InstanceSnapshot } from '../../shared/harness/status'
import { rollbackRunnable } from '../../shared/harness/status'
import type { ProviderOperationEvent, ProviderOperationStarted } from '../../shared/harness/types'
import type { RollbackAction } from '../chat/components/agent-elements/turn-actions'
import { formatVersion } from '../components/providers/providerView'
import { readableError } from './errorText'

type Finished = Extract<ProviderOperationEvent, { phase: 'completed' | 'failed' | 'cancelled' }>

/**
 * "Go back to <version>" for a failed turn's error: the thread's provider entry on this computer, while its snapshot
 * offers a version to go back to that Mousse can install itself. Undefined otherwise (no offer, a command to run by
 * hand, or no entry). `run` starts it (`providers.instances.update` with the version), waits for it to end, and says
 * how it went.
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
    label: `Go back to ${shown}`,
    title: `Install ${name} ${shown}, the last version that finished a turn here`,
    run: async () => {
      try {
        const end = await calls.outcome(await calls.start(snapshot.instanceId, offer.version))
        if (end.phase === 'completed') calls.say('success', `${name} is back on ${shown}.`)
        else if (end.phase === 'failed') calls.say('error', end.error.message)
      } catch (error) {
        calls.say('error', readableError(error, `${name} couldn't go back to ${shown}.`))
      }
    }
  }
}
