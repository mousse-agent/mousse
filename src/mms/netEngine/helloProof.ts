import type { ComputerIdentity } from '../identity/computer'
import type { HelloProofPort } from './computerProof'
import { EngineComputers } from './computers'
import type { EnginePeerStore } from './store'

/**
 * The hello proof's port over this profile's computer key, its pairing rows and `computers.ts`. A pairing's first proof
 * pins its computer and records the aliases; a refusal marks the row with its reason, and a proof clears it.
 */
export function helloProofPort(options: {
  identity: ComputerIdentity
  peers: EnginePeerStore
  /** This computer's endpoint (the helper's identity) while the helper runs. */
  endpoint(): string | undefined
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
      const outcome = computers.pin(pairing, computer, { name: name ?? '', at: options.now?.() ?? Date.now() })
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
