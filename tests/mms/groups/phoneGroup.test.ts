import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import { newId, type NodeId } from '../../../src/shared/net'

/**
 * Which Group a phone means. Its own `groupId` holds on the phone alone, so it names the Group by the owner's member ID
 * there, the same on all of their devices. What is lost here is a bot that goes to another Group than the one on the phone.
 */
const OURS = 'a'.repeat(32), OTHER = 'b'.repeat(32), ME = 'c'.repeat(32), ME_THERE = 'd'.repeat(32)
const joined = (groupId: string, myMemberId: string) => ({
  groupId, name: 'Bakery', revision: '1', myMemberId, role: 'member', membersCanAddChannels: true, membersCanInvite: true,
  channels: [{ channelId: 'f'.repeat(32), name: 'general', isGeneral: true, unread: 0 }]
})
const heardOf = (groupId: string) => ({ groupId, spaceId: 'e'.repeat(32), name: 'Bakery', discovered: true, owned: false, epoch: 0, channels: [] })
const away = (groupId: string) => ({ groupId, name: 'Bakery', unreachable: 'offline', channels: [] })

class Client extends EventEmitter {
  /** Every request that names a Group, by the ID it names. */
  readonly asked: unknown[] = []
  groups: object[] = []
  readonly stdin = new Writable({ write: (bytes: Buffer, _encoding, done) => {
    const { id, op, input } = JSON.parse(bytes.subarray(5).toString()) as { id: number; op: string; input?: { groupId?: string } }
    if (input?.groupId) this.asked.push(input.groupId)
    const answer = op === 'hello' ? { result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, 'groups.watch', 'groups.features'] } }
      : op === 'groups.list' ? { result: { groups: this.groups } } : { error: 'access_denied' }
    setImmediate(() => this.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...answer }))))
    done()
  } })
  readonly stdout = new PassThrough()
  readonly kill = vi.fn(() => this.emit('close'))
}

let service: GroupService
afterEach(() => service.close())
/** The Groups the client is asked about once a phone asks for the bots of the Group in which its owner is `memberId`. */
async function asked(memberId: string, ...lists: object[][]) {
  const client = new Client()
  service = new GroupService('p', 'home', vi.fn(), () => client)
  for (const groups of lists) {
    client.groups = groups
    await service.call('groups.list', {})
  }
  const node = newId('node') as NodeId
  await expect(service.phoneRequest('groups.phone.personal.list', { memberId }, {
    caller: { node, starter: node, user: 'owner', fullControl: true }, agent: false, phone: 'Phone', lifetime: new AbortController().signal,
    evidence: () => ({ device: 'phone', computer: 'computer', pairing: 'pair', period: '1'.repeat(32) })
  })).rejects.toMatchObject({ code: expect.stringMatching(/^(not_available|access_denied)$/) })
  return [...new Set(client.asked)]
}

it.each<[string, string, object[][], string[]]>([
  ['the one the owner is that member of', ME, [[joined(OTHER, ME_THERE), joined(OURS, ME)]], [OURS]],
  ['none it was never told of', ME, [], []],
  ['none the owner is somebody else in', ME, [[joined(OTHER, ME_THERE)]], []],
  ['none it only heard of', ME, [[heardOf(OURS)]], []],
  ['none that can’t be read any more', ME, [[joined(OURS, ME)], [away(OURS)]], []],
  ['the one of now, after the owner left it and joined again', ME, [[joined(OTHER, ME)], [joined(OURS, ME)]], [OURS]],
  // Whoever runs the other server can give the owner any ID there, also the one they have here.
  ['neither of two that both say so', ME, [[joined(OURS, ME), joined(OTHER, ME)]], []],
  // As the phone knows it. Another device's ID of a Group is never taken for one of this computer.
  ['none by the ID it has on a device', OURS, [[joined(OURS, ME)]], []]
])('a phone is answered about %s', async (_, memberId, lists, expected) => {
  expect(await asked(memberId, ...lists)).toEqual(expected)
})
