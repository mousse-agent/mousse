import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'

/**
 * The client takes one request at a time. What shows the channel on screen goes ahead of what else waits, and nothing that
 * can change its Group is passed on the way. Inputs: lists, approvals and rights, another channel or Group, a change of
 * this Group, of another one and of none that is named, an operation nobody listed, and more requests than may go ahead.
 */
const GROUP = 'a'.repeat(32), OTHER = 'b'.repeat(32), CHANNEL = 'c'.repeat(32), SIDE = 'd'.repeat(32)
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

class Client extends EventEmitter {
  readonly sent: { id: number; op: string; input: Record<string, unknown> }[] = []
  readonly stdin = new Writable({ write: (bytes: Buffer, _encoding, done) => (this.sent.push(JSON.parse(bytes.subarray(5).toString())), done()) })
  readonly stdout = new PassThrough()
  readonly kill = vi.fn(() => this.emit('close'))
  async reply(answer: { result: unknown } | { error: string }) {
    this.stdout.emit('data', Buffer.from(jsonFrame({ re: this.sent.at(-1)!.id, ...answer })))
    await flush()
  }
}
const names: Record<string, string> = { [GROUP]: '', [OTHER]: ' of another Group', [CHANNEL]: '', [SIDE]: ' of another channel' }
const said = ({ op, input }: Client['sent'][number]) =>
  op.replace('groups.', '') + [input.groupId, input.channelId].map((id) => names[id as string] ?? '').join('')

/** A window has the channel open, and the client is busy. */
async function opened() {
  const client = new Client()
  const service = new GroupService('p', 'home', vi.fn(), () => client)
  const window = new AbortController()
  const ops = ['groups.features', 'groups.audience', 'groups.approvals.list', 'groups.rights.save', 'groups.hosted.sync', 'groups.files.part', 'groups.made.up']
  const ready = service.capabilities()
  await flush()
  await client.reply({ result: { version: 2, capabilities: [...new Set([...GROUP_CHAT_METHODS, ...ops])] } })
  await ready
  const ask = (op: string, input: object = { groupId: GROUP }) => {
    const chat = (GROUP_CHAT_METHODS as readonly string[]).includes(op)
    void (chat ? service.call(op as 'groups.open', input as never, window.signal) : service.managed(op as never, input as never)).catch(() => {})
    return flush()
  }
  await ask('groups.channels.info', { groupId: GROUP, channelId: CHANNEL, shown: true })
  /** The order in which what was asked meanwhile gets to the client. */
  const order = async () => {
    const from = client.sent.length
    for (let count = -1; count !== client.sent.length; ) {
      count = client.sent.length
      await client.reply({ error: 'limit' })
    }
    return client.sent.slice(from).map(said)
  }
  return { client, window, ask, order }
}
const open = ['groups.open', { groupId: GROUP, channelId: CHANNEL }] as const

it.each<[string, (readonly [string, object?])[], string[]]>([
  ['lists, approvals and rights', [['groups.list', {}], ['groups.approvals.list', {}], ['groups.features'], open], ['open', 'list', 'approvals.list', 'features']],
  ['another channel and another Group', [['groups.open', { groupId: GROUP, channelId: SIDE }], ['groups.info', { groupId: OTHER }], open], ['open', 'open of another channel', 'info of another Group']],
  ['a change of another Group', [['groups.rights.save', { groupId: OTHER }], ['groups.approvals.list', {}], open], ['open', 'rights.save of another Group', 'approvals.list']],
  ['nothing before a change of its own Group', [['groups.approvals.list', {}], ['groups.rights.save'], open], ['approvals.list', 'rights.save', 'open']],
  ['nothing before a change that names no Group', [['groups.files.part', {}], open], ['files.part', 'open']],
  ['nothing before an operation nobody listed', [['groups.made.up'], open], ['made.up', 'open']]
])('the open channel goes ahead of %s', async (_, waiting, expected) => {
  const { ask, order } = await opened()
  for (const [op, input] of waiting) await ask(op, input)
  expect(await order()).toEqual(expected)
})

it('keeps the order of its own requests, and what was passed over still gets its turn', async () => {
  const { ask, order } = await opened()
  await ask('groups.approvals.list', {})
  await ask('groups.list', {})
  for (let n = 1; n <= 20; n++) await ask('groups.open', { groupId: GROUP, channelId: CHANNEL, parentId: n.toString(16).padStart(32, '0') })
  const got = await order()
  expect(got).toHaveLength(22)
  // A channel that never stops asking holds up neither of them for good.
  expect(got.indexOf('approvals.list')).toBe(8)
  expect(got.indexOf('list')).toBe(17)
})

it('takes a channel as open once its messages are asked for, before its details are', async () => {
  const { ask, order } = await opened()
  await ask('groups.approvals.list', {})
  await ask('groups.open', { groupId: GROUP, channelId: SIDE })
  await ask('groups.info')
  await ask('groups.channels.info', { groupId: GROUP, channelId: SIDE, shown: true })
  expect(await order()).toEqual(['open of another channel', 'info', 'channels.info of another channel', 'approvals.list'])
})

it('follows the window to another channel, and nothing goes ahead for a window that closed', async () => {
  const { client, window, ask, order } = await opened()
  await ask('groups.list', {})
  await ask(...open)
  await ask('groups.channels.info', { groupId: GROUP, channelId: SIDE, shown: true })
  await ask('groups.open', { groupId: GROUP, channelId: SIDE })
  expect(await order()).toEqual(['channels.info of another channel', 'open of another channel', 'list', 'open'])
  // The client is not told which channel is shown.
  expect(client.sent.every(({ input }) => !('shown' in input))).toBe(true)
  await ask('groups.approvals.list', {})
  await ask('groups.features')
  await ask('groups.audience', { groupId: GROUP, channelId: SIDE })
  window.abort()
  expect(await order()).toEqual(['features', 'audience of another channel'])
})
