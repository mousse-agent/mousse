import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { wireMessage, wirePage } from '../../fixtures/groups/messages'

export const hex = (n: number) => n.toString(16).padStart(32, '0')
export const [GROUP, LEAD, DESIGN, SITE, ME, ANN, BO, BOT, OP] = [1, 2, 3, 4, 10, 11, 12, 20, 30].map(hex) as [string, string, string, string, string, string, string, string, string]
export const DAY = 24 * 60 * 60_000
export const no = (code: string) => new DomainRpcError(code, code)
type Said = { messageId: string; memberId: string; text: string }

/** Three channels of one Group: `lead` above, `design` and `site` below. Nothing in it is real. */
export class FakeGroup {
  revision = 5
  bots: { botId: string; name: string; ownerMemberId: string; online: boolean; inactive?: true }[] = [{ botId: BOT, name: 'Helper', ownerMemberId: BO, online: true }]
  /** Whoever owns the Group. */
  owner = ME
  channels: Record<string, { name: string; memberIds: string[]; botIds: string[]; log: Said[]; general?: true }> = {
    [LEAD]: { name: 'lead', memberIds: [ME, ANN], botIds: [], log: [] },
    [DESIGN]: { name: 'design', memberIds: [ME, ANN], botIds: [], log: [] },
    [SITE]: { name: 'site', memberIds: [ME, ANN, BO], botIds: [], log: [] }
  }
  before: (method: string, input: Record<string, any>) => unknown = () => undefined
  /** After the Group did it: a throw here loses the answer. */
  after: (method: string) => unknown = () => undefined

  say(channelId: string, text: string, memberId = ANN) {
    const { log } = this.channels[channelId]!
    log.push({ messageId: hex(1000 * parseInt(channelId, 16) + log.length), memberId, text })
  }
  /** What the schedules posted in the upper channel. */
  get posts() {
    return this.channels[LEAD]!.log.filter((one) => one.memberId === ME).map((one) => one.text)
  }
  offers = ['groups.send.recoverable', 'groups.send.guarded']
  async capabilities() {
    return this.offers
  }
  async offersIn(_groupId: string, op: string) {
    return this.offers.includes(op)
  }
  async call(method: string, input: Record<string, any>, _signal?: AbortSignal, _chat?: boolean, guard?: { still(): boolean }): Promise<any> {
    await this.before(method, input)
    if (guard && !guard.still()) throw no('withdrawn')
    const answer = this.answer(method, input)
    await this.after(method)
    return answer
  }
  private answer(method: string, input: Record<string, any>) {
    const revision = String(this.revision)
    if (method === 'groups.list') return { groups: [] }
    if (method === 'groups.info')
      return {
        groupId: GROUP, revision, myMemberId: ME, role: 'owner', bots: structuredClone(this.bots),
        members: [{ memberId: ME, name: 'Mina' }, { memberId: ANN, name: 'Ann' }, { memberId: BO, name: 'Bo' }]
          .map((one) => ({ ...one, role: one.memberId === this.owner ? 'owner' : 'member' }))
      }
    const channel = this.channels[input.channelId]
    if (!channel?.memberIds.includes(ME)) throw no('access_denied')
    const { log, general, ...shown } = channel
    if (method === 'groups.channels.info') return { groupId: GROUP, channelId: input.channelId, revision, isGeneral: !!general, adminsOnly: false, ...structuredClone(shown) }
    if (method === 'groups.history') {
      const end = input.before === undefined ? log.length : Math.min(log.length, Number(BigInt(input.before) - 1n))
      const start = Math.max(0, end - 12)
      const messages = log.slice(start, end).map((one, i) => wireMessage({ ...one, sequence: String(start + i + 1) }))
      return wirePage({ groupId: GROUP, channelId: input.channelId as string }, messages, { head: String(log.length), ...(start ? { older: true } : {}) }, input)
    }
    if (method !== 'groups.send') throw no('unsupported')
    const { clientMessageId: messageId, text, expectedRevision } = input
    const kept = log.find((one) => one.messageId === messageId)
    if (kept && kept.text !== text) throw no('id_conflict')
    // One that is there already is told, whatever the revision is now.
    if (!kept && expectedRevision !== revision) throw no('stale_revision')
    if (!kept) log.push({ messageId, memberId: ME, text })
    return { clientMessageId: messageId, messageId }
  }
}
