import type { RoutedReply } from '../../../shared/bridge/routed'

export interface ReportingElsewhereDeps {
  /** `ReportingLines.learned`. */
  learned(account: string, groupId: string, device: string, said: unknown): void
  /** The Groups that this computer runs bots in. */
  groups(): string[]
  /** Whose bots they are. Undefined while signed out, or while that can't be told. */
  account(): string | undefined
  computers(): string[]
  /** Its proven pairing, while it is signed in to the same Mousse ID. */
  paired(node: string): { device: string; pairing: string } | undefined
  spaceOf(groupId: string): string | undefined
  call(node: string, method: 'groups.computer.responders.reporting', params: { spaceId: string }, options: { deadlineMs: number }): Promise<RoutedReply>
}

const ASK_MS = 15_000

/**
 * Reads who reports to whom from the owner's other computers, for the bots that run here.
 *
 * - Only a computer of the same Mousse ID is asked, and it answers only one that has Full on it.
 * - What it says can only hold a bot back (`ReportingLines.learned`). So an old answer, or none from a computer that is
 *   off, gives nobody anything; what was learned before stays until that computer says otherwise.
 * - Nothing asks on a timer: a computer says when something changed, and that also comes when it can be reached again.
 */
export class ReportingElsewhere {
  /** What was answered since Mousse started, by account, computer and Group. */
  private readonly answered = new Set<string>()
  /** One after the other for each computer, so an earlier answer never lands on a later one. */
  private readonly asking = new Map<string, Promise<void>>()

  constructor(private readonly deps: ReportingElsewhereDeps) {}

  /** With `node`: that computer says that something changed. Without: only what was never answered is asked. Never rejects. */
  async refresh(node?: string): Promise<void> {
    let nodes: string[]
    try {
      nodes = node ? [node] : this.deps.computers()
    } catch {
      return
    }
    await Promise.all(nodes.map((one) => {
      const next = (this.asking.get(one) ?? Promise.resolve()).then(() => this.askAll(one, !!node))
      this.asking.set(one, next)
      return next
    }))
  }

  private async askAll(node: string, again: boolean): Promise<void> {
    try {
      for (const groupId of this.deps.groups()) await this.ask(node, groupId, again)
    } catch {
      // Out of reach, without access to it, or an older one: what was learned of it before stays.
    }
  }

  private async ask(node: string, groupId: string, again: boolean): Promise<void> {
    const account = this.deps.account()
    const peer = this.deps.paired(node)
    const spaceId = this.deps.spaceOf(groupId)
    if (!account || !peer || !spaceId) return
    const key = JSON.stringify([account, peer.device, groupId])
    if (!again && this.answered.has(key)) return
    const reply = await this.deps.call(node, 'groups.computer.responders.reporting', { spaceId }, { deadlineMs: ASK_MS })
    const now = this.deps.paired(node)
    if (!reply.ok || this.deps.account() !== account || now?.device !== peer.device || now.pairing !== peer.pairing) return
    this.deps.learned(account, groupId, peer.device, reply.result)
    this.answered.add(key)
  }
}
