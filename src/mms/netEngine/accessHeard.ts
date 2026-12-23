import type { NodeId } from '../../shared/net'
import type { BridgeAccessThere } from '../../shared/net/local'
import type { AccessHeard } from '../../shared/netEngine/deviceAccess'
import { engineLimits } from './limits'

export interface HeardAccessPort {
  /** Asks `node` now (`bridge.access.there`); a failure is a state of the answer. */
  ask(node: NodeId): Promise<BridgeAccessThere>
  /** Whether this computer's calls get to `node` now. */
  online(node: NodeId): boolean
  /** What `node` lets this computer do, or whether that still counts, changed. */
  changed(node: NodeId, heard: AccessHeard): void
}

/** At most how many times the wait after a failed read doubles. */
const SLOWEST = 4

/**
 * What each other computer last said this one may do there. It is read when a connection comes up and whenever that
 * computer says something changed; the last answer stays for a computer that is away, marked as old.
 */
export class HeardAccess {
  private readonly said = new Map<NodeId, AccessHeard>()
  /** The read begun last for each, which alone counts, and how many failed since one did not. */
  private readonly reads = new Map<NodeId, { failed: number; retry?: ReturnType<typeof setTimeout> }>()

  constructor(private readonly port: HeardAccessPort) {}

  of(node: NodeId): AccessHeard | undefined {
    return this.said.get(node)
  }

  async read(node: NodeId): Promise<BridgeAccessThere> {
    const before = this.reads.get(node)
    clearTimeout(before?.retry)
    const read: { failed: number; retry?: ReturnType<typeof setTimeout> } = { failed: before?.failed ?? 0 }
    this.reads.set(node, read)
    const answer = await this.port.ask(node)
    if (this.reads.get(node) !== read) return answer
    if (answer.state === 'known' || answer.state === 'refused') {
      read.failed = 0
      this.set(node, { answer, fresh: true })
    } else {
      this.old(node)
      if (this.port.online(node)) {
        read.retry = setTimeout(() => void this.read(node), engineLimits().pairingRetryMs * 2 ** Math.min(read.failed++, SLOWEST))
        read.retry.unref?.()
      }
    }
    return answer
  }

  /** It says that something changed: what it said before counts no more. */
  changedThere(node: NodeId): Promise<BridgeAccessThere> {
    this.old(node)
    return this.read(node)
  }

  /** The connection it was heard over is gone. */
  closed(node: NodeId): void {
    clearTimeout(this.reads.get(node)?.retry)
    this.reads.delete(node)
    this.old(node)
  }

  /** The pairing is over. */
  forget(node: NodeId): void {
    clearTimeout(this.reads.get(node)?.retry)
    this.reads.delete(node)
    this.said.delete(node)
  }

  clear(): void {
    for (const node of [...this.reads.keys(), ...this.said.keys()]) this.forget(node)
  }

  private old(node: NodeId): void {
    const said = this.said.get(node)
    if (said?.fresh) this.set(node, { ...said, fresh: false })
  }

  private set(node: NodeId, heard: AccessHeard): void {
    if (JSON.stringify(this.said.get(node)) === JSON.stringify(heard)) return
    this.said.set(node, heard)
    this.port.changed(node, heard)
  }
}
