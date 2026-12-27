import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { describeFile, prepareAnswer } from '../../../src/mms/groups/approvals/answer'

describe('private draft bytes', () => {
  it('keeps the complete text, strips photo metadata even with a misleading name and flags other files', async () => {
    const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } })
      .withExif({ IFD0: { Make: 'PRIVATE CAMERA' } }).jpeg().toBuffer()
    expect((await sharp(image).metadata()).exif).toBeDefined()
    const text = '😀'.repeat(4000)
    const answer = await prepareAnswer(text, [{ name: 'photo.bin', bytes: image }, { name: 'note.txt', bytes: Buffer.from('ok') }])
    expect(answer.text).toBe(text)
    expect(answer.files).toHaveLength(2)
    const photo = Buffer.from(answer.files[0].base64, 'base64')
    expect((await sharp(photo).metadata()).exif).toBeUndefined()
    expect(describeFile(answer.files[0]).preview).toBe('data:image/png;base64,' + photo.toString('base64'))
    expect(describeFile(answer.files[1]).hiddenDetails).toBe(true)
    expect(Buffer.from(answer.files[1].base64, 'base64').toString()).toBe('ok')
  })

  it.each(['a\u202eb', 'a\u200bb', 'a\ufe0fb', '\ud800', ' ', 'x'.repeat(4001)])('does not offer unsafe or oversized text %#', async text => {
    expect(await prepareAnswer(text, [])).toMatchObject({ nothing: expect.any(String), text: '', files: [] })
  })

  it('refuses the whole answer for an unsafe file or too many files', async () => {
    const file = { name: 'ok.txt', bytes: Buffer.from('content') }
    expect((await prepareAnswer('', Array(10).fill(file))).files).toHaveLength(10)
    for (const files of [Array(11).fill(file), [{ ...file, name: 'a\u202eb' }], [{ ...file, name: 'bad.jpg' }]]) {
      expect(await prepareAnswer('safe', files)).toMatchObject({ nothing: expect.any(String), text: '', files: [] })
    }
  })
})

import { GroupApprovals, type ApprovalPorts, type DraftContext, type Delivery, type OwnerRecord } from '../../../src/mms/groups/approvals'

// Two instances share only a conditional owner stream and the publisher's receipt index.
// Inputs: owner, asker stay, reader changes, question/rights/source versions, draft outcome,
// disconnect before/after acceptance, owner races, service restart and trusted time.
function setup() {
  let now = new Date(2026, 11, 27, 23, 50).getTime()
  const context: DraftContext = {
    groupId: 'team', channelId: 'room', conversationId: 'private', botId: 'Scout',
    askerId: 'Priya', askerName: 'Priya', messageId: 'm', question: 'Free on Thursday?',
    ownerId: 'Sam', requestId: 'signed-slip', started: now, questionVersion: '1',
    rightsVersion: 'r1', sourceVersion: 's1', lastAddition: 1,
    audience: { version: 1, everyone: false, laterReadEarlier: false,
      readers: ['Priya', 'Sam', 'Ana'].map(memberId => ({ memberId, name: memberId, why: 'chosen' })),
      bots: [{ botId: 'Scout', name: 'Scout' }] },
    stays: ['p1', 's1', 'a1'], canToday: true, release: 'approval'
  }
  const rows = new Map<string, OwnerRecord>()
  const sent = new Map<string, Delivery>()
  const file = Buffer.from('plan')
  const ports: ApprovalPorts = {
    ownerId: 'Sam',
    now: () => now,
    agreements: async () => [],
    stream: {
      load: async () => structuredClone([...rows.values()]),
      append: async row => {
        const previous = rows.get(row.context.requestId)
        if (row.revision !== (previous?.revision ?? 0) + 1) return false
        rows.set(row.context.requestId, structuredClone(row))
        return true
      }
    },
    current: async () => structuredClone(context),
    isolatedDraft: async () => ({ text: 'Yes\nhttps://example.org/', files: [{ name: 'plan.txt', bytes: file }] }),
    lookup: async id => sent.has(id) ? { sentAs: 'id-' + id } : 'absent',
    publish: async delivery => {
      if (sent.has(delivery.id)) throw new Error('duplicate')
      sent.set(delivery.id, delivery)
      return { sentAs: 'id-' + delivery.id }
    }
  }
  const restart = () => new GroupApprovals(ports)
  const service = restart()
  const open = async () => {
    const { approvalId, digest } = await service.propose(context.requestId)
    return { approvalId, digest, opId: 'tap' }
  }
  return { service, restart, ports, open, sent, context, file, tick: (ms: number) => { now += ms } }
}

it('sends only reviewed bytes once, resolving a lost response from the receipt after restart', async () => {
  const { service, restart, ports, open, sent, file } = setup()
  const tap = { ...await open(), decision: 'once' as const }
  const [shown] = (await service.methods['groups.approvals.list']({})).cards
  file.fill(0)
  shown.text = 'edited by window'
  const publish = ports.publish
  ports.publish = async delivery => { await publish(delivery); throw new Error('lost') }
  await expect(service.methods['groups.approvals.decide'](tap)).rejects.toMatchObject({ code: 'cannot_check' })
  await restart().recover()
  expect(await restart().decide(tap)).toMatchObject({ state: 'sent', sentAs: expect.any(String) })
  expect(sent.size).toBe(1)
  const [message] = sent.values()
  expect(message.text).toBe('Yes\nhttps://example.org/')
  expect(message.mark).toEqual({ okBy: 'Sam' })
  expect(Buffer.from(message.files[0].bytes).toString()).toBe('plan')
  await expect(service.decide({ ...tap, decision: 'reject' })).rejects.toMatchObject({ code: 'stale_revision' })
})

it('keeps failed drafts silent until the owner closes or the deadline passes', async () => {
  const { service, ports, context, open, sent, tick } = setup()
  ports.isolatedDraft = async () => { throw new Error('private') }
  const tap = await open()
  expect((await service.list()).cards[0]).toMatchObject({ state: 'nothing', nothing: 'failed' })
  expect(await service.status(context.requestId)).toBe('waiting_for_owner')
  await expect(service.decide({ ...tap, decision: 'once' })).rejects.toMatchObject({ code: 'approval_void' })
  await service.decide({ ...tap, decision: 'reject' })
  expect(await service.status(context.requestId)).toBe('no_answer')
  context.requestId = 'another'
  await open()
  tick(86_400_000)
  expect(await service.status(context.requestId)).toBe('no_answer')
  expect(sent.size).toBe(0)
})

it.each(['rightsVersion', 'sourceVersion', 'questionVersion'] as const)('voids on a changed %s', async key => {
  const { service, open, sent, context } = setup()
  const tap = await open()
  context[key] += '2'
  await expect(service.decide({ ...tap, decision: 'once' })).rejects.toMatchObject({ code: 'approval_void' })
  expect(sent.size).toBe(0)
  expect((await service.list()).cards[0].digest).not.toBe(tap.digest)
  await expect(service.decide({ ...tap, decision: 'once' })).rejects.toMatchObject({ code: 'approval_void' })
})

it('holds while unconfirmed and refuses a new reader between the tap and publication', async () => {
  const { service, open, sent, context, ports, restart } = setup()
  const tap = await open()
  const lookup = ports.lookup
  ports.lookup = async () => 'unknown'
  await expect(service.decide({ ...tap, decision: 'once' })).rejects.toMatchObject({ code: 'cannot_check' })
  ports.lookup = lookup
  context.audience.readers.push({ memberId: 'Kim', name: 'Kim', why: 'chosen' })
  context.stays.push('k1')
  context.lastAddition = ++context.audience.version
  await restart().recover()
  expect(sent.size).toBe(0)
  expect((await service.list()).cards[0]).toMatchObject({ state: 'open', changed: ['readers'] })
})

it('accepts Once after only a departure and binds a revision to a fresh card', async () => {
  const { service, open, sent, context } = setup()
  const tap = await open()
  const revised = await service.revise({ ...tap, opId: 'edit', text: 'short' })
  await expect(service.decide({ ...tap, decision: 'once' })).rejects.toMatchObject({ code: 'approval_void' })
  context.audience.readers.pop()
  context.stays.pop()
  context.audience.version++
  await service.decide({ approvalId: revised.approvalId, digest: revised.digest, opId: 'tap2', decision: 'once' })
  expect([...sent.values()][0].text).toBe('short')
})

it('prevents two owners’ devices deciding differently, and hides the stream from another identity', async () => {
  const { service, restart, ports, open, sent } = setup()
  const tap = await open()
  const results = await Promise.allSettled([
    service.decide({ ...tap, decision: 'once' }),
    restart().decide({ ...tap, opId: 'other', decision: 'reject' })
  ])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(sent.size).toBeLessThanOrEqual(1)
  await expect(new GroupApprovals({ ...ports, ownerId: 'Ana' }).list()).rejects.toMatchObject({ code: 'cannot_check' })
})
