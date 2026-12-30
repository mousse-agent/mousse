import { randomBytes } from 'node:crypto'
import type { NodeId } from '../../shared/net'
import type { EnginePeerRow } from '../netEngine/store'

/** Whether the other device is on this computer's Mousse ID: its account lets it in, or links the two computers. */
export const onThisAccount = (row: Pick<EnginePeerRow, 'source' | 'accountGrant' | 'computerBinding'>): boolean =>
  row.source === 'account' || row.accountGrant !== undefined || row.computerBinding !== undefined

/**
 * Moves when this computer made, joined, left or deleted a Group, so the other devices of its Mousse ID ask Plus for
 * their Groups at once, and when a Group bot that it runs changed, so a window there that shows the bot reads it again.
 * It is random and says nothing of a Group or a bot. It gives no access either: Plus, the Group's node and this
 * computer decide that, as they do without it.
 */
export class GroupsMark {
  private value = randomBytes(12).toString('base64url')
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly linked: () => boolean,
    private readonly rows: () => readonly EnginePeerRow[]
  ) {}

  revision(): string {
    return this.value
  }

  /** Read at each use: a device that left the Mousse ID is told nothing more, and is not heard. */
  shared(node: NodeId): boolean {
    try {
      return this.linked() && this.rows().some((row) => row.localId === node && onThisAccount(row))
    } catch {
      return false
    }
  }

  /** Who is told now, to notice a device that joined the Mousse ID after its lists were first read. Never sent. */
  audience(): string {
    try {
      return this.linked() ? this.rows().filter(onThisAccount).map((row) => row.localId).sort().join() : ''
    } catch {
      return ''
    }
  }

  moved(): void {
    this.value = randomBytes(12).toString('base64url')
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One follower's failure never keeps the others from hearing.
      }
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}
