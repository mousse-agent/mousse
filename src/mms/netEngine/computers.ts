import type { NodeId } from '../../shared/net'
import type { ComputerId } from '../../shared/ref'
import type { EnginePeerStore } from './store'

/**
 * The one join between the two key spaces (`docs/plans/computer-ids.md`, "Two key spaces"): computer ids, public and
 * the same everywhere, and pairing ids (`net_engine_peers.local_id`), private to this computer. Nothing else maps one
 * to the other.
 */
export class EngineComputers {
  constructor(private readonly peers: EnginePeerStore) {}

  /** The serving pairing proven by `computer`, if any. */
  pairingOf(computer: ComputerId): NodeId | undefined {
    return this.peers.servingByComputer(computer)
  }

  /** The computer that proved `pairing`, once one has. */
  computerOf(pairing: NodeId): ComputerId | undefined {
    return this.peers.computerColumn(pairing)
  }

  /**
   * Pins the computer a pairing's hello proved, and at its first proof records the row's `local_id` and endpoint as
   * aliases of that computer (`legacy_alias`), so the mapping outlives the row. `taken`: another serving row is proven
   * by the same computer (two endpoints say they are one computer); `changed`: the row was proven by another
   * computer; `not_serving`: the row was removed. None of those pins anything.
   */
  pin(pairing: NodeId, computer: ComputerId): 'pinned' | 'same' | 'taken' | 'changed' | 'not_serving' {
    const row = this.peers.serving(pairing)
    if (!row) return 'not_serving'
    return this.peers.computerTransaction((tx) => {
      const pinned = this.peers.computerColumn(pairing)
      if (pinned === computer) return 'same'
      if (pinned) return 'changed'
      const other = this.peers.servingByComputer(computer)
      if (other && other !== pairing) return 'taken'
      tx.set(pairing, computer)
      this.alias(tx, row.localId, computer, 'pairing')
      this.alias(tx, row.endpoint, computer, 'endpoint')
      return 'pinned'
    })
  }

  /** The computer an old id (a pairing's `local_id`, or an endpoint) named, from `legacy_alias`. */
  aliasOf(legacyId: string): ComputerId | undefined {
    return this.peers.legacyAlias(legacyId)
  }

  /** The first answer for a legacy id is kept; a different later one is not applied (slice 8 reports it). */
  private alias(
    tx: Parameters<Parameters<EnginePeerStore['computerTransaction']>[0]>[0],
    legacyId: string,
    computer: ComputerId,
    source: string
  ): void {
    if (!legacyId || tx.alias(legacyId)) return
    tx.addAlias(legacyId, computer, source)
  }
}
