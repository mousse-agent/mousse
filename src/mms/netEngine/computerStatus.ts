import type { NodeId } from '../../shared/net'
import type {
  ComputerLinks,
  ComputerStatus,
  ComputerStatusFacts,
  ComputerStatusKind,
  OutLink
} from '../../shared/netEngine/computerStatus'

export type { ComputerStatus } from '../../shared/netEngine/computerStatus'

/** One thing that changed about a paired computer (`docs/plans/online-status.md`, Events). */
export type ComputerStatusEvent =
  | { type: 'out'; link: OutLink }
  | { type: 'in'; up: boolean }
  | { type: 'version'; cutOff?: 'there' | 'here' }
  | { type: 'accepted'; accepted: boolean }
  | { type: 'calls'; calls: boolean }

/** The links and facts as they are now, read from the sessions, the pairing and the refusals. */
export interface ObservedComputer {
  links: ComputerLinks
  facts: ComputerStatusFacts
}

/** A computer nothing is known of yet: no link, called, accepted. */
export function unknownComputerStatus(now: number, lastSeenAt?: number): ComputerStatus {
  return {
    kind: 'offline',
    since: now,
    ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
    links: { out: 'down', in: false },
    facts: { calls: true, accepted: true },
    revision: 0
  }
}

/**
 * The kind the links and facts make (rules 3–6 of the plan): a version refusal wins over everything, a computer this
 * one never calls is `not_used` whatever its links, and a ready connection of this computer's wins over an older
 * "not accepted".
 */
function kindOf(links: ComputerLinks, facts: ComputerStatusFacts): ComputerStatusKind {
  if (facts.cutOff) return 'update'
  if (!facts.calls) return 'not_used'
  if (links.out === 'ready') return 'online'
  if (!facts.accepted) return 'denied'
  if (links.out === 'opening' || links.in) return 'connecting'
  return 'offline'
}

const anyLink = (links: ComputerLinks): boolean => links.out !== 'down' || links.in

/**
 * The one transition of a computer's status. Answers `status` itself when the event changes nothing, so a listener
 * hears only real changes.
 */
export function nextComputerStatus(status: ComputerStatus, event: ComputerStatusEvent, now: number): ComputerStatus {
  let links = status.links
  let facts = status.facts
  switch (event.type) {
    case 'out':
      if (links.out === event.link) return status
      links = { ...links, out: event.link }
      break
    case 'in':
      if (links.in === event.up) return status
      links = { ...links, in: event.up }
      break
    case 'version': {
      if (facts.cutOff === event.cutOff) return status
      const { cutOff: _old, ...rest } = facts
      facts = event.cutOff ? { ...rest, cutOff: event.cutOff } : rest
      break
    }
    case 'accepted':
      if (facts.accepted === event.accepted) return status
      facts = { ...facts, accepted: event.accepted }
      break
    case 'calls':
      if (facts.calls === event.calls) return status
      facts = { ...facts, calls: event.calls }
      break
  }
  const kind = kindOf(links, facts)
  const seen = anyLink(status.links) || anyLink(links)
  const base = {
    since: kind === status.kind ? status.since : now,
    ...(seen ? { lastSeenAt: now } : status.lastSeenAt !== undefined ? { lastSeenAt: status.lastSeenAt } : {}),
    links,
    facts,
    // A catch-up after a wake goes on through a link that changes, until the computer is offline.
    ...(status.catchingUpSince !== undefined && kind !== 'offline' ? { catchingUpSince: status.catchingUpSince } : {}),
    // The book numbers what it tells; the transition itself keeps the number it was given.
    revision: status.revision
  }
  if (kind === 'update') {
    const side = facts.cutOff ?? 'there'
    // Same kind, other side: a change all the same.
    return { ...base, kind, side, since: status.kind === 'update' && status.side === side ? status.since : now }
  }
  return { ...base, kind }
}

/** The events that take `status` to what was observed, facts first, so a link that comes up is judged by the facts of now. */
export function eventsToward(status: ComputerStatus, observed: ObservedComputer): ComputerStatusEvent[] {
  const events: ComputerStatusEvent[] = []
  const { facts, links } = observed
  if (status.facts.cutOff !== facts.cutOff) events.push({ type: 'version', ...(facts.cutOff ? { cutOff: facts.cutOff } : {}) })
  if (status.facts.accepted !== facts.accepted) events.push({ type: 'accepted', accepted: facts.accepted })
  if (status.facts.calls !== facts.calls) events.push({ type: 'calls', calls: facts.calls })
  if (status.links.in !== links.in) events.push({ type: 'in', up: links.in })
  if (status.links.out !== links.out) events.push({ type: 'out', link: links.out })
  return events
}

export type ComputerStatusListener = (node: NodeId, status: ComputerStatus | undefined, before: ComputerStatus | undefined) => void

/**
 * The status of each paired computer of one profile: its only owner. Moves go through `nextComputerStatus`; each
 * real change is told to every listener once.
 */
export class ComputerStatusBook {
  private readonly statuses = new Map<NodeId, ComputerStatus>()
  private readonly listeners = new Set<ComputerStatusListener>()
  private revision = 0

  constructor(private readonly now: () => number = Date.now) {}

  get(node: NodeId): ComputerStatus | undefined {
    return this.statuses.get(node)
  }

  all(): Map<NodeId, ComputerStatus> {
    return new Map(this.statuses)
  }

  /**
   * Feeds what is observed of `node` now, one event at a time. A computer seen for the first time starts offline,
   * from `lastSeenAt` (the time kept on disk).
   */
  observe(node: NodeId, observed: ObservedComputer, lastSeenAt?: () => number | undefined): ComputerStatus {
    const now = this.now()
    const before = this.statuses.get(node)
    let status = before ?? unknownComputerStatus(now, lastSeenAt?.())
    for (const event of eventsToward(status, observed)) status = nextComputerStatus(status, event, now)
    // Each event changes a link or a fact, so a status that moved is a real change.
    if (status === before) return status
    // Grows with each change, and never below the time of it, so it keeps growing across a restart of the service.
    this.revision = Math.max(this.revision + 1, now)
    status = { ...status, revision: this.revision }
    this.statuses.set(node, status)
    this.tell(node, status, before)
    return status
  }

  /**
   * Marks `node` as catching up after a wake from `since` (ms), or no longer (undefined). Told like any change; a
   * computer with no status, or one already so, is left as it is.
   */
  catchingUp(node: NodeId, since: number | undefined): void {
    const before = this.statuses.get(node)
    if (!before || before.catchingUpSince === since) return
    const { catchingUpSince: _was, ...rest } = before
    this.revision = Math.max(this.revision + 1, this.now())
    const status = { ...rest, ...(since === undefined ? {} : { catchingUpSince: since }), revision: this.revision } as ComputerStatus
    this.statuses.set(node, status)
    this.tell(node, status, before)
  }

  /** The pairing went away (removed, or the engine stopped): it has no status. */
  remove(node: NodeId): void {
    const before = this.statuses.get(node)
    if (!before) return
    this.statuses.delete(node)
    this.tell(node, undefined, before)
  }

  /** Every status goes (the engine stopped). */
  clear(): void {
    for (const node of [...this.statuses.keys()]) this.remove(node)
  }

  onChange(listener: ComputerStatusListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private tell(node: NodeId, status: ComputerStatus | undefined, before: ComputerStatus | undefined): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(node, status, before)
      } catch {
        // One listener's failure does not keep the others from hearing.
      }
    }
  }
}
