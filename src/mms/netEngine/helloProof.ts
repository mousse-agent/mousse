import type { ComputerIdentity } from '../identity/computer'
import type { HelloProofPort } from './computerProof'
import { EngineComputers } from './computers'
import type { EnginePeerRow, EnginePeerStore } from './store'
import type { NodeId } from '../../shared/net'

/**
 * The hello proof's port over this profile's computer key, its pairing rows and `computers.ts`. A pairing's first proof
 * pins its computer. A refusal marks the row with its reason, and a proof clears it.
 */
export function helloProofPort(options: {
  identity: ComputerIdentity
  peers: EnginePeerStore
  /** This computer's endpoint (the helper's identity) while the helper runs. */
  endpoint(): string | undefined
  /**
   * An older pairing holds the computer this hello proved: it is retired (`replace`), unless it is connected right now
   * (`mayRetire` false), when both are live claims and the newer one is refused (`computer_taken`). The holder is
   * fenced in the same write as the new pin; `retired` then ends its work and takes its grant.
   */
  holder?: { mayRetire(holder: NodeId): boolean; retired(holder: EnginePeerRow): void }
  now?(): number
}): HelloProofPort {
  const computers = new EngineComputers(options.peers)
  return {
    self: () => {
      const computer = options.identity.id()
      const computerKey = options.identity.publicKey()
      if (!computer || !computerKey) return undefined
      return { computer, computerKey, sign: (data) => options.identity.sign(data) }
    },
    endpoint: () => options.endpoint(),
    row: (pairing) => {
      const row = options.peers.serving(pairing)
      if (!row) return undefined
      const pinned = computers.computerOf(pairing)
      return { ownEnrollment: row.ownEnrollment, ...(row.computerBinding ? { required: true } : {}), ...(pinned ? { pinned } : {}) }
    },
    proven: (pairing, computer, name) => {
      const seen = { name: name ?? '', at: options.now?.() ?? Date.now() }
      // That computer paired again from a new endpoint (its network key was lost): the new pairing retires the old
      // row, which is not connected now, and takes the computer, in one write.
      const holder = options.peers.serving(pairing)?.computerBinding ? undefined : options.holder
      const outcome = computers.pin(
        pairing,
        computer,
        seen,
        holder ? { may: (node) => holder.mayRetire(node), done: (row) => holder.retired(row) } : undefined
      )
      if (outcome === 'taken') return 'computer_taken'
      if (outcome === 'changed' || outcome === 'not_serving') return 'computer_changed'
      const row = options.peers.get(pairing)
      if (row) {
        const trimmed = name?.trim()
        const changes: { proofRefused?: null; name?: string } = {}
        if (row.proofRefused) changes.proofRefused = null
        if (trimmed && row.source === 'account' && row.name !== trimmed) changes.name = trimmed
        if (changes.proofRefused !== undefined || changes.name !== undefined) options.peers.update(pairing, changes)
      }
      return undefined
    },
    refused: (pairing, reason, computer) => {
      if (options.peers.serving(pairing))
        options.peers.update(pairing, {
          proofRefused: { reason, at: options.now?.() ?? Date.now(), ...(computer ? { computer } : {}) }
        })
    }
  }
}
