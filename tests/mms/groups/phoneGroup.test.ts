import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import { newId, type NodeId } from '../../../src/shared/net'

/**
 * Which Group a phone means. Its own `groupId` holds on the phone alone, so it names the Group by the owner's member ID
 * there, the same on all of their devices. What is lost here is a bot that goes to another Group than the one on the phone,
 * or one that can't be added though this computer is in that Group.
 */
const OURS = 'a'.repeat(32), OTHER = 'b'.repeat(32), ME = 'c'.repeat(32), ME_THERE = 'd'.repeat(32)
const joined = (groupId: string, myMemberId: string) => ({
  groupId, name: 'Bakery', revision: '1', myMemberId, role: 'member', membersCanAddChannels: true, membersCanInvite: true,
  channels: [{ channelId: 'f'.repeat(32), name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }]
})
const heardOf = (groupId: string) => ({ groupId, spaceId: 'e'.repeat(32), name: 'Bakery', discovered: true, owned: false, epoch: 0, channels: [] })
const away = (groupId: string, unreachable = 'offline') => ({ groupId, name: 'Bakery', unreachable, channels: [] })

class Client extends EventEmitter {
  /** Every request that names a Group, by the ID it names. */
  readonly asked: unknown[] = []
  /** Its list, one page after the other. */
  pages: object[][] = [[]]
  listed = 0
  readonly stdin = new Writable({ write: (bytes: Buffer, _encoding, done) => {
    const { id, op, input } = JSON.parse(bytes.subarray(5).toString()) as { id: number; op: string; input?: { groupId?: string; cursor?: string } }
    if (input?.groupId) this.asked.push(input.groupId)
    const answer = op === 'hello' ? { result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, 'groups.watch', 'groups.features'] } }
      : op === 'groups.list' ? { result: this.page(Number(input?.cursor ?? 0)) } : { error: 'access_denied' }
    setImmediate(() => this.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...answer }))))
    done()
  } })
  private page(at: number) {
    this.listed++
    return { groups: this.pages[at], ...(this.pages[at + 1] ? { next: String(at + 1) } : {}) }
  }
  readonly stdout = new PassThrough()
  readonly kill = vi.fn(() => this.emit('close'))
}

let service: GroupService
afterEach(() => service.close())
/** A window reads the whole list. */
async function list(client: Client, ...pages: object[][]) {
  client.pages = pages
  for (let cursor: string | undefined, first = true; first || cursor; first = false)
    cursor = (await service.call('groups.list', cursor ? { cursor } : {})).next
}
function start() {
  const client = new Client()
  service = new GroupService('p', 'home', vi.fn(), () => client)
  return client
}
/** A phone asks for the bots of the Group in which its owner is `memberId`: the refusal, and the Groups the client was asked about for it. */
async function asks(client: Client, memberId: string) {
  const node = newId('node') as NodeId
  const code = await service.phoneRequest('groups.phone.personal.list', { memberId }, {
    caller: { node, starter: node, user: 'owner', fullControl: true }, agent: false, phone: 'Phone', lifetime: new AbortController().signal,
    evidence: () => ({ device: 'phone', computer: 'computer', pairing: 'pair', period: '1'.repeat(32) })
  }).then(() => 'answered', (error: { code: string }) => error.code)
  return { code, groups: [...new Set(client.asked)] }
}

// This client answers nothing about a Group: a phone that gets that far is told `access_denied`.
const ASKED = 'access_denied', NOT_IN = 'not_in_group', NOT_NOW = 'not_available'
it.each<[string, string, object[][], string, string[]]>([
  ['the one the owner is that member of', ME, [[joined(OTHER, ME_THERE), joined(OURS, ME)]], ASKED, [OURS]],
  ['none the owner is somebody else in', ME, [[joined(OTHER, ME_THERE)]], NOT_IN, []],
  ['none it only heard of', ME, [[heardOf(OURS)]], NOT_IN, []],
  ['none it was removed from', ME, [[joined(OURS, ME)], [away(OURS, 'access_denied')]], NOT_IN, []],
  // Which one it is can't be read. "Not in it" would be a word too many.
  ['none that can’t be read any more', ME, [[joined(OURS, ME)], [away(OURS)]], NOT_NOW, []],
  ['the one of now, after the owner left it and joined again', ME, [[joined(OTHER, ME)], [joined(OURS, ME)]], ASKED, [OURS]],
  // Whoever runs the other server can give the owner any ID there, also the one they have here.
  ['neither of two that both say so', ME, [[joined(OURS, ME), joined(OTHER, ME)]], NOT_NOW, []],
  // As the phone knows it. Another device's ID of a Group is never taken for one of this computer.
  ['none by the ID it has on a device', OURS, [[joined(OURS, ME)]], NOT_IN, []]
])('a phone is answered about %s', async (_, memberId, lists, code, groups) => {
  const client = start()
  for (const now of lists) await list(client, now)
  const { listed } = client
  expect(await asks(client, memberId)).toEqual({ code, groups })
  expect(client.listed).toBe(listed)
})

it('reads the whole list itself, once, when none was read since Mousse started', async () => {
  const client = start()
  client.pages = [[heardOf('9'.repeat(32)), joined(OTHER, ME_THERE)], [joined(OURS, ME)]]
  expect(await asks(client, ME)).toEqual({ code: ASKED, groups: [OURS] })
  expect(client.listed).toBe(2)
  await asks(client, ME)
  await asks(client, 'f'.repeat(32))
  expect(client.listed).toBe(2)
})

it('goes by the last whole list while a window reads a new one', async () => {
  const client = start()
  await list(client, [joined(OTHER, ME_THERE)], [joined(OURS, ME)])
  await service.call('groups.list', {})
  expect(await asks(client, ME)).toEqual({ code: ASKED, groups: [OURS] })
})
