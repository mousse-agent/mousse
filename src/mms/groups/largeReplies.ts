import { randomUUID } from 'node:crypto'
import { GROUP_LARGE_REPLIES, GROUP_REPLY_PART_SIZE, type GroupLargeReply } from '../../shared/groupLargeReplies'
import { DomainRpcError, type DomainConnectionContext } from '../protocol/domainRegistry'

/** As many answers as one connection may leave unread: the oldest goes, and reading it is refused. */
const UNREAD = 8

/**
 * The answers too large for one envelope, kept until their last part is read (`groups.reply.part`). They belong to one
 * connection's hold on one profile: once it closes or changes profile, nothing can read them and they are let go.
 */
export class LargeReplies {
  private readonly held = new WeakMap<AbortSignal, Map<string, string>>()

  constructor(private readonly size = GROUP_REPLY_PART_SIZE) {}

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
    if (mine.size >= UNREAD) mine.delete(mine.keys().next().value!)
    const id = randomUUID()
    mine.set(id, text)
    return { largeReply: { id, parts: Math.ceil(text.length / this.size) } }
  }

  part(connection: DomainConnectionContext | undefined, { id, n }: { id: string; n: number }): { part: string } {
    const mine = connection?.lifetime && this.held.get(connection.lifetime)
    const text = mine?.get(id)
    if (!mine || text === undefined || n * this.size >= text.length) throw new DomainRpcError('unavailable', 'Group request could not be completed')
    if ((n + 1) * this.size >= text.length) mine.delete(id)
    return { part: text.slice(n * this.size, (n + 1) * this.size) }
  }
}
