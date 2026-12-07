import type { NodeId } from '../../shared/net'
import { isId } from '../../shared/net/ids'
import type { Clock } from './contracts'
import type { NodeKind } from './enrollment/service'
import type { NetDatabase } from './store/database'

/**
 * The account's authority answers it with what it recorded about each device (`EnrollmentService.nodeKind`): a phone
 * from the invite it issued ("Add phone", a Mousse ID phone's request), a computer, or the owner's own statement. Only
 * the authority records kinds, so the owner's other computers ask it, over their own authenticated session with the
 * device the signed roster names as authority, and keep the answer (`AuthorityNodeKinds`).
 */
export const NODE_KINDS_METHOD = 'net.nodeKinds'
/** More than an account holds devices, and within one store transaction's rows; an answer with more is not read. */
export const NODE_KINDS_MAX = 256

export interface NodeKindsAnswer {
  v: 1
  kinds: Array<{ node: NodeId; kind: NodeKind }>
}

/** Reads the authority's answer; anything off makes the whole answer unread (undefined), never half trusted. */
export function parseNodeKinds(value: unknown): Array<{ node: NodeId; kind: NodeKind }> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const answer = value as { v?: unknown; kinds?: unknown }
  if (answer.v !== 1 || !Array.isArray(answer.kinds) || answer.kinds.length > NODE_KINDS_MAX) return undefined
  const kinds = new Map<NodeId, NodeKind>()
  for (const row of answer.kinds as unknown[]) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined
    const { node, kind } = row as { node?: unknown; kind?: unknown }
    if (typeof node !== 'string' || !isId('node', node) || (kind !== 'computer' && kind !== 'phone')) return undefined
    kinds.set(node as NodeId, kind)
  }
  return [...kinds].map(([node, kind]) => ({ node, kind }))
}

/**
 * What the account's authority last told this computer each device is (`net_authority_node_kinds`). Read only where
 * this computer has no record of its own (it is not the authority): to tell a phone of the account, so a phone with
 * bot access finds the bots here too (`offerBotsToPhones`). Each answer replaces the last one whole; an answer from a
 * device that is not the authority now is never kept (the caller checks).
 */
export class AuthorityNodeKinds {
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly db: NetDatabase,
    private readonly clock: Pick<Clock, 'now'>
  ) {}

  /** What `authority` said `node` is; an answer from any other device (an authority before a transfer) is not read. */
  kind(node: NodeId | string, authority: NodeId): NodeKind | undefined {
    const row = this.db.database
      .prepare('SELECT kind FROM net_authority_node_kinds WHERE node=? AND authority=?')
      .get(node, authority) as { kind: NodeKind } | undefined
    return row?.kind
  }

  /** Keeps `authority`'s answer in place of the last one; true (and every listener told) when anything changed. */
  replace(authority: NodeId, kinds: ReadonlyArray<{ node: NodeId; kind: NodeKind }>): boolean {
    const held = this.db.database.prepare('SELECT node, kind, authority FROM net_authority_node_kinds').all() as Array<{
      node: string
      kind: string
      authority: string
    }>
    const next = new Map(kinds.map((row) => [row.node as string, row.kind as string]))
    const same =
      held.length === next.size && held.every((row) => row.authority === authority && next.get(row.node) === row.kind)
    if (same) return false
    this.db.transaction(() => {
      this.db.charge(1 + next.size, 64 * next.size)
      this.db.database.exec('DELETE FROM net_authority_node_kinds')
      const insert = this.db.database.prepare(
        'INSERT INTO net_authority_node_kinds(node,kind,authority,at) VALUES(?,?,?,?)'
      )
      const at = Math.trunc(this.clock.now())
      for (const [node, kind] of next) insert.run(node, kind, authority, at)
    })
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // One listener that fails does not keep the others from hearing it.
      }
    }
    return true
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}
