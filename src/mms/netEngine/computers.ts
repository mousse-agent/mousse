import type { NodeId } from '../../shared/net'
import type { ComputerId, Ref } from '../../shared/ref'
import { isServingState, type EnginePeerRow, type EnginePeerStore } from './store'

/** Why a reference cannot be opened: the closed set of "Honest failures" (`docs/plans/computer-ids.md`, rule 9). */
export type ResolveReason = 'deleted_here' | 'offline' | 'needs_pairing' | 'removed' | 'unknown_computer' | 'not_found'

/** Where a reference is opened: on this computer, through a pairing, or not, with the sentence a person reads. */
export type Resolution =
  | { outcome: 'here' }
  | { outcome: 'pairing'; pairing: NodeId }
  | { outcome: 'failed'; reason: ResolveReason; sentence: string }

/** Each reason's sentence, as the plan's table words it. `name` is the computer's known name. */
export function resolveSentence(reason: ResolveReason, name: string): string {
  switch (reason) {
    case 'deleted_here':
      return 'This thread was deleted.'
    case 'offline':
      return `${name} is offline.`
    case 'needs_pairing':
      return `${name} needs to be paired again.`
    case 'removed':
      return `${name} was removed from this device.`
    case 'unknown_computer':
      return "This is on a computer this device isn't connected to."
    case 'not_found':
      return `Deleted, or ${name} doesn't share it with this device.`
  }
}

/** The name a computer is shown under when this one never learned it. */
const UNNAMED = 'The other computer'

/** One computer id proven from two endpoints: the pairing holding it, and the newer one refused for it. */
export interface ComputerConflict {
  computer: ComputerId
  name: string
  /** The serving pairing proven by the computer, which keeps it. */
  holder: NodeId
  /** The pairing whose proof of the same computer was refused (`computer_taken`). */
  refused: NodeId
  at: number
}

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
  pin(
    pairing: NodeId,
    computer: ComputerId,
    /** What the proven hello named the computer, recorded in `known_computers` with the time (display only). */
    seen?: { name: string; at: number },
    /**
     * Another serving row holds the computer and may give way (`replace`): `may` says whether it can now (it is not
     * connected); then it is fenced (`replaced`) in the same write as the pin, and `done` runs after that write.
     */
    holder?: { may(holder: NodeId): boolean; done(holder: EnginePeerRow): void }
  ): 'pinned' | 'same' | 'taken' | 'changed' | 'not_serving' {
    const row = this.peers.serving(pairing)
    if (!row) return 'not_serving'
    let fenced: EnginePeerRow | undefined
    const outcome = this.peers.computerTransaction((tx) => {
      const pinned = this.peers.computerColumn(pairing)
      if (pinned === computer) return 'same'
      if (pinned) return 'changed'
      const other = this.peers.servingByComputer(computer)
      if (other && other !== pairing) {
        const older = this.peers.get(other)
        if (!older || !holder?.may(other) || !tx.fence(other)) return 'taken'
        fenced = older
      }
      tx.set(pairing, computer)
      this.alias(tx, row.localId, computer, 'pairing')
      this.alias(tx, row.endpoint, computer, 'endpoint')
      return 'pinned' as const
    })
    if (fenced) holder?.done(fenced)
    if (seen && (outcome === 'pinned' || outcome === 'same')) this.peers.rememberComputer(computer, seen.name, seen.at)
    return outcome
  }

  /** The name a computer is shown under: what its proven hello said, else its pairing's, else a stand-in. */
  nameOf(computer: ComputerId): string {
    return this.peers.knownComputer(computer)?.name || this.peers.rowsOfComputer(computer).at(-1)?.name || UNNAMED
  }

  /** What `known_computers` holds for a computer: its name and when it was last proven here. */
  known(computer: ComputerId): { name: string; lastSeen: number } | undefined {
    return this.peers.knownComputer(computer)
  }

  /**
   * Where `ref` is opened (rule 9: a failure is one of the closed set, and "not connected" comes only from the pairing
   * join, never from the form of the string). `self`: this computer's id; `online`: whether a pairing can be called now;
   * `deletedHere`: whether a local thread is gone.
   */
  resolve(
    ref: Ref,
    context: { self: ComputerId; online(pairing: NodeId): boolean; deletedHere?(id: string): boolean }
  ): Resolution {
    if (ref.computer === context.self)
      return context.deletedHere?.(ref.id) ? this.failed('deleted_here', ref.computer) : { outcome: 'here' }
    const pairing = this.pairingOf(ref.computer)
    if (pairing) return context.online(pairing) ? { outcome: 'pairing', pairing } : this.failed('offline', ref.computer)
    // The newest pairing decides; a retired one never outranks a newer one. A key-replaced pairing needs pairing again
    // only while the computer has not been proven since it was retired (a newer pairing since, even one swept, proved it).
    const newest = this.peers.rowsOfComputer(ref.computer).at(-1)
    const known = this.peers.knownComputer(ref.computer)
    if (newest?.state === 'key_replaced' && (known?.lastSeen ?? 0) <= (newest.retiredAt ?? newest.pairedAt))
      return this.failed('needs_pairing', ref.computer)
    if (newest || known) return this.failed('removed', ref.computer)
    return this.failed('unknown_computer', ref.computer)
  }

  /** The owner answered `not_found` (absent, private and no access all answer the same). */
  notFound(computer: ComputerId): Resolution & { outcome: 'failed' } {
    return this.failed('not_found', computer)
  }

  /**
   * Computers proven from two endpoints at once: the newer pairing's proof was refused (`computer_taken`) and it is not
   * used for the computer. For Devices: "Two computers say they are <name>".
   */
  conflicts(): ComputerConflict[] {
    return this.peers
      .all()
      // Two live claims at once: the refused pairing still serves, and so does the one holding the computer, whose
      // peer last proved it. A retired or removed pairing claims nothing.
      .filter((row) => isServingState(row.state) && row.proofRefused?.reason === 'computer_taken' && row.proofRefused.computer)
      .flatMap((row) => {
        const computer = row.proofRefused!.computer!
        const holder = this.pairingOf(computer)
        if (!holder || holder === row.localId) return []
        // The holder's pin is a live claim only while its peer's last hello proved it: a refused one (that computer
        // started as a new one and now says another id) claims the old id no more.
        if (this.peers.get(holder)?.proofRefused) return []
        return [{ computer, name: this.nameOf(computer), holder, refused: row.localId, at: row.proofRefused!.at }]
      })
  }

  private failed(reason: ResolveReason, computer: ComputerId): Resolution & { outcome: 'failed' } {
    return { outcome: 'failed', reason, sentence: resolveSentence(reason, this.nameOf(computer)) }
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
