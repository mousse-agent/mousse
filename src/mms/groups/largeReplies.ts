import { randomUUID } from 'node:crypto'
import { GROUP_LARGE_REPLIES, GROUP_REPLY_PART_SIZE, type GroupLargeReply } from '../../shared/groupLargeReplies'
import { DomainRpcError, type DomainConnectionContext } from '../protocol/domainRegistry'

/** As many answers as one connection may leave unread, and how much they may hold together (UTF-16 units). */
const UNREAD = 8
const HELD = 256 * 1024 * 1024

type Held = { text: string; profileId?: string; epoch?: number }

/**
 * The answers too large for one envelope, kept until their last part is read (`groups.reply.part`). They belong to one
 * connection and the profile they were asked for: once it closes or changes profile, nothing can read them. Past the
 * bounds above, what was read longest ago goes, and reading it is refused. The newest always stays, whatever its size.
 */
export class LargeReplies {
  private readonly held = new WeakMap<AbortSignal, Map<string, Held>>()

  constructor(
    private readonly size = GROUP_REPLY_PART_SIZE,
    private readonly most = HELD
  ) {}

  /** `result` itself when it fits, or when this client can't read parts. */
  answer<T>(connection: DomainConnectionContext | undefined, result: T): T | GroupLargeReply {
    const lifetime = connection?.lifetime
    if (!lifetime || lifetime.aborted || !connection.capabilities.has(GROUP_LARGE_REPLIES)) return result
    const text = JSON.stringify(result)
    if (text.length <= this.size) return result
    let mine = this.held.get(lifetime)
    if (!mine) {
      this.held.set(lifetime, (mine = new Map()))
      lifetime.addEventListener('abort', () => this.held.delete(lifetime), { once: true })
    }
    let total = text.length
    for (const other of mine.values()) total += other.text.length
    for (const [id, other] of mine) {
      if (mine.size < UNREAD && total <= this.most) break
      mine.delete(id)
      total -= other.text.length
    }
    const id = randomUUID()
    mine.set(id, { text, profileId: connection.binding?.profileId, epoch: connection.binding?.epoch })
    return { largeReply: { id, parts: Math.ceil(text.length / this.size) } }
  }

  part(connection: DomainConnectionContext | undefined, { id, n }: { id: string; n: number }): { part: string } {
    const mine = connection?.lifetime && this.held.get(connection.lifetime)
    const held = mine?.get(id)
    // A connection that named no profile works on the only one, and may name another later without closing.
    const same = held && held.profileId === connection?.binding?.profileId && held.epoch === connection?.binding?.epoch
    if (!mine || !same || n * this.size >= held.text.length) throw new DomainRpcError('unavailable', 'Group request could not be completed')
    // The last read goes to the end: the first is what was read longest ago.
    mine.delete(id)
    if ((n + 1) * this.size < held.text.length) mine.set(id, held)
    return { part: held.text.slice(n * this.size, (n + 1) * this.size) }
  }
}
