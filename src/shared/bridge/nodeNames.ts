/**
 * How two computers name the computers they both know. On the new networking each computer gives every computer it pairs
 * with a node id of its own (`NetEngineService.endpointOf`), so an id one of them writes in a link (`<node>:<id>`) means
 * nothing to the other. Only the helper identity (endpoint) is the same everywhere. A computer that serves another one
 * says how it names computers (`ComputerNames`, in `net.info`), and the other one translates through the endpoints.
 */

/** What a computer says of the names it uses, to one of its engine pairings (`net.info`'s `names`). */
export interface ComputerNames {
  /** Its own node id. */
  self: string
  /** Its name for the computer that asked. */
  you?: string
  /** Its serving pairings: its node id for each, and that computer's helper identity. */
  peers: Record<string, string>
}

/**
 * The translation between the owner's node ids and this computer's. `null` means the plain id: this computer (on the
 * way in) or the owner (on the way out). `undefined` means it can't be told, so the id stays as written.
 */
export interface NodeNames {
  /** A node id the owner wrote, as this computer names that computer. */
  incoming(node: string): string | null | undefined
  /** A node id this computer uses, as the owner names that computer. */
  outgoing(node: string): string | null | undefined
  /** The owner's own id (its `self`), for a link to its thread that has to keep naming it (`ownerLinksNamed`). */
  ownerSelf?: string
}

/** This computer's own side of the translation (`NetEngineService`). */
export interface EndpointsHere {
  endpointOf(node: string): string | undefined
  nodeOfEndpoint(endpoint: string): string | 'self' | undefined
}

export function parseComputerNames(value: unknown): ComputerNames | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { self, you, peers } = value as Record<string, unknown>
  if (typeof self !== 'string' || !self) return undefined
  const named: Record<string, string> = {}
  if (peers && typeof peers === 'object' && !Array.isArray(peers))
    for (const [node, endpoint] of Object.entries(peers)) if (typeof endpoint === 'string' && endpoint) named[node] = endpoint
  return { self, ...(typeof you === 'string' && you ? { you } : {}), peers: named }
}

/**
 * The translation for the owner `owner` (this computer's id for it), from what it said (`names`). `self` is this
 * computer's own id. `missed` hears of an id the owner's table does not hold, so the table is read again.
 */
export function nodeNames(
  owner: string,
  names: ComputerNames,
  self: string | undefined,
  here: EndpointsHere,
  missed?: () => void
): NodeNames {
  const ownerNodeOf = (endpoint: string): string | undefined =>
    Object.keys(names.peers).find((node) => names.peers[node] === endpoint)
  return {
    ownerSelf: names.self,
    incoming(node) {
      // This computer's own id (text written before the owner translated ids keeps it): a plain id here.
      if (self && node === self) return null
      // This computer's id for the owner: an id already named here (the router qualifies the owner's plain ids first).
      if (node === names.self || node === owner) return owner
      if (node === names.you) return null
      const endpoint = names.peers[node]
      if (!endpoint) {
        missed?.()
        return undefined
      }
      const local = here.nodeOfEndpoint(endpoint)
      return local === 'self' || (local && local === self) ? null : local
    },
    outgoing(node) {
      if (node === owner) return null
      if (self && node === self) return names.you
      const endpoint = here.endpointOf(node)
      if (!endpoint) return undefined
      const there = ownerNodeOf(endpoint)
      if (!there) missed?.()
      return there
    }
  }
}
