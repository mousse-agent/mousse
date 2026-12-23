import type { ComputerIdentity } from '../identity/computer'
import { accountLabel } from './account'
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
   * fenced in the same write as the new pin; `retired` then ends its work and takes its grant. The new row takes the
   * older one's access in that write too (`carry`); `byHand`: its owner made it, not the account by itself.
   */
  holder?: {
    mayRetire(holder: NodeId): boolean
    carry?(holder: NodeId, to: NodeId, byHand: boolean): void
    retired(holder: EnginePeerRow): void
  }
  /** Called when a proven hello updates a peer row's displayed name. */
  changed?(): void
  now?(): number
}): HelloProofPort {
  const computers = new EngineComputers(options.peers)
  /** A removed pairing whose computer is still to hear so: its hello proves who hears it, and pins nothing. */
  const told = (pairing: NodeId): EnginePeerRow | undefined => {
    const row = options.peers.get(pairing)
    return row?.state === 'removed' && row.telling !== undefined ? row : undefined
  }
  return {
    self: () => {
      const computer = options.identity.id()
      const computerKey = options.identity.publicKey()
      if (!computer || !computerKey) return undefined
      return { computer, computerKey, sign: (data) => options.identity.sign(data) }
    },
    endpoint: () => options.endpoint(),
    row: (pairing) => {
      const row = options.peers.serving(pairing) ?? told(pairing)
      if (!row) return undefined
      // Both directions must keep proving the pinned key, including a direct pairing
      // that arrived after the automatic one. Never downgrade it to a plain hello.
      const pinned = computers.computerOf(pairing) ?? options.peers.all()
        .filter(other => other.localId !== pairing && other.endpoint === row.endpoint &&
          !!other.computerBinding !== !!row.computerBinding && options.peers.serving(other.localId))
        .map(other => computers.computerOf(other.localId)).find(Boolean)
      return { ownEnrollment: row.ownEnrollment, ...(row.computerBinding ? { required: true } : {}), ...(pinned ? { pinned } : {}) }
    },
    proven: (pairing, computer, name) => {
      if (told(pairing)) return undefined
      const seen = { name: name ?? '', at: options.now?.() ?? Date.now() }
      // That computer paired again from a new endpoint (its network key was lost): the new pairing retires the old
      // row, which is not connected now, and takes the computer, in one write.
      const candidate = options.peers.serving(pairing)
      const owner = computers.pairingOf(computer)
      const pinned = owner && owner !== pairing ? options.peers.serving(owner) : undefined
      // Only a signed hello for the very same authenticated endpoint can share a pin.
      // Keep both grants and both policies, even when the original route is temporarily down.
      const alternate = candidate && pinned &&
        candidate.state === 'connected' && pinned.state === 'connected' &&
        !candidate.deviceKind && !pinned.deviceKind &&
        !!candidate.computerBinding !== !!pinned.computerBinding &&
        candidate.endpoint === pinned.endpoint && /^[a-f0-9]{64}$/.test(candidate.endpoint)
      const holder = alternate ? undefined : options.holder
      const mayRetire = (node: NodeId): boolean => {
        if (!holder?.mayRetire(node)) return false
        holder.carry?.(node, pairing, !candidate?.computerBinding)
        return true
      }
      const outcome = computers.pin(
        pairing,
        computer,
        seen,
        holder ? { may: mayRetire, done: (row) => holder.retired(row) } : undefined
      )
      if (outcome === 'taken') {
        if (!alternate || pinned.proofRefused) return 'computer_taken'
        // The unique pin still belongs to the original pairing. Keep the pin collision for
        // the route projection, while allowing this hello under its own authenticated grant.
        if (candidate.proofRefused?.reason !== 'computer_taken' || candidate.proofRefused.computer !== computer) {
          options.peers.update(pairing, { proofRefused: { reason: 'computer_taken', computer, at: seen.at } })
          options.changed?.()
        }
        return undefined
      }
      if (outcome === 'changed' || outcome === 'not_serving') return 'computer_changed'
      const row = options.peers.get(pairing)
      if (row) {
        // User-set nicknames live in deviceNicknames and always win over row.name.
        const cleaned = name ? accountLabel(name) : ''
        const changes: { proofRefused?: null; name?: string } = {}
        if (row.proofRefused) changes.proofRefused = null
        if (cleaned && row.source === 'account' && row.name !== cleaned) changes.name = cleaned
        if (changes.proofRefused !== undefined || changes.name !== undefined) {
          options.peers.update(pairing, changes)
          if (changes.name !== undefined) options.changed?.()
        }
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
