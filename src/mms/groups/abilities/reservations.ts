import { randomUUID } from 'node:crypto'
import type { AbilityWork } from './actions'
import { digest } from './inputs'

export type ActionRecord = { digest: string; attempt: string; eventId?: string }

/**
 * One verified, sealed stream per owner, shared across devices. Append is conditional
 * on the exact predecessor (undefined means absent), never a local/offline write.
 * An operation retry carries the same attempt. A new worker always has a new attempt.
 */
export interface ActionJournal {
  read(id: string): Promise<ActionRecord | undefined>
  append(id: string, expected: ActionRecord | undefined, next: ActionRecord): Promise<boolean>
}

/** One instance per execution. Only the winner may dispatch or complete this effect. */
export function reservations(journal: ActionJournal): Pick<AbilityWork, 'reserve' | 'finish'> {
  const idFor = (group: string, request: string) => digest(['group-action', group, request])
  let winner: { id: string; pending: ActionRecord } | undefined
  return {
    async reserve(key) {
      const id = idFor(key.group, key.requestId)
      let row = await journal.read(id)
      if (row === undefined) {
        const pending = { digest: key.digest, attempt: randomUUID() }
        if (await journal.append(id, undefined, pending) === true) {
          winner = { id, pending }
          return 'new'
        }
        row = await journal.read(id)
      }
      if (!row) return 'unknown'
      if (row.digest !== key.digest) return 'conflict'
      return row.eventId ? { eventId: row.eventId } : 'unknown'
    },
    async finish(key, eventId) {
      const id = idFor(key.group, key.requestId)
      if (!winner || winner.id !== id || winner.pending.digest !== key.digest)
        throw new Error('Missing action reservation')
      const { pending } = winner
      winner = undefined
      try {
        if (await journal.append(id, pending, { ...pending, eventId }) === true) return
      } catch {
        // A lost acknowledgement is recoverable only from this exact sealed attempt.
      }
      const row = await journal.read(id)
      if (!row || row.attempt !== pending.attempt || row.digest !== pending.digest || row.eventId !== eventId)
        throw new Error('Action receipt unavailable')
    }
  }
}
