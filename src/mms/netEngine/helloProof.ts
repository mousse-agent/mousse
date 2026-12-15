import type { ComputerIdentity } from '../identity/computer'
import type { HelloProofPort } from './computerProof'
import { EngineComputers } from './computers'
import type { EnginePeerStore } from './store'
import type { NodeId } from '../../shared/net'

/**
 * The hello proof's port over this profile's computer key, its pairing rows and `computers.ts`. A pairing's first proof
 * pins its computer and records the aliases; a refusal marks the row with its reason, and a proof clears it.
 */
export function helloProofPort(options: {
  identity: ComputerIdentity
  peers: EnginePeerStore
  /** This computer's endpoint (the helper's identity) while the helper runs. */
  endpoint(): string | undefined
  /**
   * An older pairing holds the computer this hello proved: it is retired (`replace`) and true answered, unless it is
   * connected right now, when both are live claims and the newer one is refused (`computer_taken`).
   */
  retireHolder?(holder: NodeId): boolean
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
      return { ownEnrollment: row.ownEnrollment, ...(pinned ? { pinned } : {}) }
    },
    proven: (pairing, computer, name) => {
      const seen = { name: name ?? '', at: options.now?.() ?? Date.now() }
      let outcome = computers.pin(pairing, computer, seen)
      // That computer paired again from a new endpoint (its network key was lost): the new pairing retires the old
      // row, which is not connected now, and takes the computer.
      if (outcome === 'taken') {
        const holder = computers.pairingOf(computer)
        if (holder && holder !== pairing && options.retireHolder?.(holder)) outcome = computers.pin(pairing, computer, seen)
      }
      if (outcome === 'taken') return 'computer_taken'
      if (outcome === 'changed' || outcome === 'not_serving') return 'computer_changed'
      if (options.peers.get(pairing)?.proofRefused) options.peers.update(pairing, { proofRefused: null })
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
