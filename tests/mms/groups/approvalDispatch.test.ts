import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { approvalHandlers } from '../../../src/mms/groups/runtime/nativeApprovals'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

const list = 'groups.approvals.list'
const decide = 'groups.approvals.decide'
const groupId = '1'.repeat(32)
const botId = '2'.repeat(32)
const askerId = '3'.repeat(32)
const tap = { approvalId: '4'.repeat(32), digest: '5'.repeat(64), opId: 'press', decision: 'today' as const }
const services: GroupService[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(services.splice(0).map(service => service.close()))
})

// Native owns signed publication and receipt lookup. Only filtered profile
// methods are offered here, without keeper or generic publication capabilities.
function setup(hosted = false) {
  const card = {
    groupId, botId, askerId, approvalId: tap.approvalId, digest: tap.digest,
    channelId: '6'.repeat(32), conversationId: '7'.repeat(32), messageId: '8'.repeat(32),
    askerName: 'Pat', botName: 'Scout', question: 'When?', text: 'Friday', files: [],
    expires: Date.now() + 60_000, state: 'open', canToday: true,
    audience: {
      version: 2, everyone: false, laterReadEarlier: false, bots: [{ botId, name: 'Scout' }],
      readers: [{ memberId: askerId, name: 'Pat', why: 'chosen' },
        { memberId: '9'.repeat(32), name: 'Sam', why: 'you' }]
    }
  }
  const receipt = { ...card, state: 'today', canToday: false, sentAs: 'a'.repeat(32), until: card.expires }
  const attempts: unknown[] = []
  let needsPass = hosted
  let lost = false
  const stdout = new PassThrough()
  const receive = (frame: object) => stdout.emit('data', Buffer.from(jsonFrame(frame)))
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stdin: new Writable({
      write(bytes: Buffer, _, done) {
        const { id: re, op, input } = JSON.parse(bytes.subarray(5).toString())
        done()
        queueMicrotask(() => {
          if (op === 'hello') return receive({ re, result: { version: 2, capabilities: [...GROUP_CHAT_METHODS, list, decide] } })
          if (op === list) return receive({ re, result: { cards: [card], agreements: [] } })
          attempts.push({ op, input })
          if (op !== decide) return receive({ re, error: 'unsupported' })
          if (needsPass) {
            receive({ ev: 'pass.needed', purpose: 'bot', groupId, spaceId: groupId,
              botKeyHash: 'b'.repeat(64), botPublicKey: '04' + 'c'.repeat(128) })
            return receive({ re, error: 'pass_required' })
          }
          if (lost) return receive({ re, error: 'cannot_check' })
          receive({ re, result: receipt })
        })
      }
    }),
    kill() { return child.emit('close') }
  })
  const groups = new GroupService('profile', 'home', vi.fn(), () => child)
  services.push(groups)
  if (hosted) groups.setPassBroker(async events => {
    if (events.length === 1 && events[0].purpose === 'bot' && events[0].groupId === groupId) needsPass = false
  })
  return {
    attempts, loseReceipt: (value: boolean) => { lost = value },
    resolve: async () => approvalHandlers((await groups.approvalSession())!)
  }
}

it.each([false, true])('supplies the local offset only after validation, hosted %s', async hosted => {
  vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-330)
  const { resolve, attempts } = setup(hosted)
  const handlers = await resolve()
  expect((await handlers[list]!({})).cards.map(c => c.approvalId)).toEqual([tap.approvalId])
  await expect(handlers[decide]!({ ...tap, ...{ utcOffsetMs: 0 } })).rejects.toMatchObject({ code: 'cannot_check' })
  expect(attempts).toHaveLength(0)
  expect((await handlers[decide]!(tap)).sentAs).toBe('a'.repeat(32))
  const expected = { op: decide, input: { ...tap, utcOffsetMs: 19_800_000 } }
  expect(attempts).toEqual(hosted ? [expected, expected] : [expected])
})

it('does not replay an uncertain publication and preserves the operation for explicit receipt recovery', async () => {
  const { resolve, attempts, loseReceipt } = setup()
  loseReceipt(true)
  await expect((await resolve())[decide]!(tap)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(attempts).toHaveLength(1)
  loseReceipt(false)
  expect((await (await resolve())[decide]!(tap)).state).toBe('today')
  expect(attempts).toEqual([attempts[0], attempts[0]])
})
