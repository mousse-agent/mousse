import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { describeFile, prepareAnswer } from '../../../src/mms/groups/approvals/answer'
import { ownerSource, type OwnerRuntime } from '../../../src/mms/groups/runtime/owner'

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
    const uncapped = await prepareAnswer('x'.repeat(4001), Array(11).fill(file), true)
    expect(uncapped.nothing).toBeUndefined()
    expect(uncapped.files).toHaveLength(11)
    expect(await prepareAnswer('a\u202eb', [], true)).toMatchObject({ nothing: expect.any(String), text: '', files: [] })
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

it('recovers a sealed decision by lookup and withholds the response after a Group change', async () => {
  const { ports, context, sent } = setup()
  const lifetime = new AbortController().signal
  let epoch = 'first'
  let enabled = false
  let changeOnRead = false
  const runtime: OwnerRuntime = {
    subscribe: () => () => {},
    isolatedDraft: ports.isolatedDraft,
    verify: async (profileId, groupId) => !enabled ? undefined : {
      profileId, groupId, ownerId: ports.ownerId, lifetime, now: ports.now, epoch: groupId ? epoch : 'login',
      async call(method, input) {
        switch (method) {
          case 'groups.owner.load': return ports.stream.load()
          case 'groups.owner.append': return ports.stream.append(input as OwnerRecord)
          case 'groups.owner.agreements':
            if (changeOnRead) epoch = 'rejoined'
            return []
          case 'groups.owner.current': return context
          case 'groups.owner.lookup': return ports.lookup((input as { id: string }).id)
          case 'groups.owner.publish': {
            const wire = input as Omit<Delivery, 'files'> & { files: { name: string; base64: string }[] }
            await ports.publish({ ...wire, files: wire.files.map(f => ({ name: f.name, bytes: Buffer.from(f.base64, 'base64') })) })
            throw new Error('lost reply')
          }
          default: throw new Error('unexpected endpoint')
        }
      }
    }
  }
  const source = ownerSource(runtime)
  expect(await source.available('profile')).toEqual([])
  await expect(source.propose('profile', context.requestId)).rejects.toMatchObject({ code: 'cannot_check' })
  enabled = true
  const { approvalId, digest } = await source.propose('profile', context.requestId)
  const handlers = await source.resolve('profile', undefined)
  changeOnRead = true
  await expect(handlers['groups.approvals.list']!({})).rejects.toMatchObject({ code: 'cannot_check' })
  changeOnRead = false
  const tap = { approvalId, digest, opId: 'tap', decision: 'once' as const }
  await expect(handlers['groups.approvals.decide']!(tap)).rejects.toMatchObject({ code: 'cannot_check' })
  await ownerSource(runtime).resume('profile')
  expect((await handlers['groups.approvals.decide']!(tap)).state).toBe('sent')
  expect(sent.size).toBe(1)
  expect(Buffer.from([...sent.values()][0].files[0].bytes).toString()).toBe('plan')
})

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
  await expect(service.decide({ ...tap, decision: 'reject' })).rejects.toMatchObject({ code: 'id_conflict' })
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

it('revises approval text past 4,000 characters only while uncapped is true', async () => {
  const { service, ports, open } = setup()
  let allow = true
  ports.uncapped = () => allow
  const tap = await open()
  const longText = 'x'.repeat(4001)
  const revised = await service.revise({ ...tap, opId: 'edit-long', text: longText })
  expect(revised.text).toBe(longText)
  allow = false
  await expect(service.revise({ approvalId: revised.approvalId, digest: revised.digest, opId: 'edit-downgraded', text: longText }))
    .rejects.toMatchObject({ code: 'approval_void' })
})

it('binds a narrower card to the selected people and their original membership stays', async () => {
  const { service, open, context, sent } = setup()
  context.audience.readers.push({ memberId: 'Ben', name: 'Ben', why: 'chosen' })
  context.stays.push('b1')
  const tap = await open()
  const edit = { ...tap, memberIds: ['Sam', 'Priya', 'Ben'] }
  context.conversationId = 'smaller'
  context.audience.readers.pop()
  context.stays.pop()
  await expect(service.revise(edit)).rejects.toMatchObject({ code: 'approval_void' })
  context.audience.readers[2] = { memberId: 'Ben', name: 'Ben', why: 'chosen' }
  await expect(service.revise(edit)).rejects.toMatchObject({ code: 'approval_void' })
  context.stays[2] = 'b1'
  context.audience.laterReadEarlier = true
  await expect(service.revise(edit)).rejects.toMatchObject({ code: 'approval_void' })
  context.audience.laterReadEarlier = false
  const revised = await service.revise(edit)
  expect(revised.audience.readers.map(reader => reader.memberId)).toEqual(['Priya', 'Sam', 'Ben'])
  await expect(service.decide({ ...tap, opId: 'stale', decision: 'once' })).rejects.toMatchObject({ code: 'approval_void' })
  expect(sent.size).toBe(0)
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

describe('Allow for Today', () => {
  it('repeats the original bytes and question only, through restart, until the fixed local midnight', async () => {
    const { open, service, restart, context, ports, sent, tick } = setup()
    const tap = await open()
    const today = await service.decide({ ...tap, decision: 'today' })
    expect(today.until).toBe(new Date(2026, 11, 28).getTime())
    ports.isolatedDraft = async () => ({ text: 'changed', files: [] })
    tick(599_999)
    await restart().repeat(tap.approvalId, 'next')
    await restart().repeat(tap.approvalId, 'next')
    expect(sent.size).toBe(2)
    const [first, second] = sent.values()
    expect(second).toMatchObject({ text: first.text, files: first.files, mark: { earlierTo: context.question, okBy: 'Sam' } })
    tick(1)
    await expect(restart().repeat(tap.approvalId, 'later')).rejects.toMatchObject({ code: 'approval_void' })
    expect(sent.size).toBe(2)
    expect((await service.list()).cards).toEqual([])
  })

  it.each([false, true])('ends Today on a tap retry at midnight, pending repeat %s', async pending => {
    const { open, service, restart, ports, sent, tick } = setup()
    const tap = { ...await open(), decision: 'today' as const }
    await service.decide(tap)
    if (pending) {
      ports.lookup = async () => 'unknown'
      await expect(service.repeat(tap.approvalId, 'next')).rejects.toMatchObject({ code: 'cannot_check' })
    }
    tick(600_000)
    expect((await restart().decide(tap)).state).toBe('ended')
    expect((await restart().list()).cards).toEqual([])
    expect(sent.size).toBe(1)
  })

  it('does not resend a repeat accepted before the receipt was lost', async () => {
    const { open, service, restart, ports, sent } = setup()
    const tap = await open()
    await service.decide({ ...tap, decision: 'today' })
    const publish = ports.publish
    ports.publish = async delivery => { await publish(delivery); throw new Error('lost') }
    await expect(service.repeat(tap.approvalId, 'next')).rejects.toMatchObject({ code: 'cannot_check' })
    await restart().recover()
    await restart().repeat(tap.approvalId, 'next')
    expect(sent.size).toBe(2)
    const end = { approvalId: tap.approvalId, opId: 'end' }
    expect((await service.methods['groups.approvals.end'](end)).state).toBe('ended')
    expect((await restart().end(end)).state).toBe('ended')
    await expect(service.repeat(tap.approvalId, 'again')).rejects.toMatchObject({ code: 'approval_void' })
    expect(sent.size).toBe(2)
  })

  it.each(['reader left', 'right revoked', 'source changed', 'question edited', 'bot paused', 'new reader came and went'])(
    'ends on %s', async change => {
      const { open, service, restart, context, ports, sent } = setup()
      const tap = await open()
      await service.decide({ ...tap, decision: 'today' })
      if (change === 'reader left') {
        context.audience.readers.pop()
        context.stays.pop()
        context.audience.version++
      }
      if (change === 'right revoked') context.rightsVersion = 'r2'
      if (change === 'source changed') context.sourceVersion = 's2'
      if (change === 'question edited') context.question += '?'
      if (change === 'bot paused') ports.current = async () => 'denied'
      if (change === 'new reader came and went') context.lastAddition = ++context.audience.version
      await expect(restart().repeat(tap.approvalId, 'again')).rejects.toMatchObject({ code: 'approval_void' })
      expect((await service.list()).cards).toEqual([])
      expect(sent.size).toBe(1)
    })

  it('holds on clock rollback or unknown rights, and rejects an unauthorized repeat without ending the grant', async () => {
    const { open, service, restart, ports, sent, tick } = setup()
    const tap = await open()
    await service.decide({ ...tap, decision: 'today' })
    tick(-1)
    await expect(restart().repeat(tap.approvalId, 'again')).rejects.toMatchObject({ code: 'cannot_check' })
    tick(2)
    const current = ports.current
    ports.current = async () => 'hold'
    await expect(restart().repeat(tap.approvalId, 'again')).rejects.toMatchObject({ code: 'cannot_check' })
    ports.current = async (id, selection, repeat) => repeat === 'other' ? 'denied' : current(id, selection, repeat)
    await expect(restart().repeat(tap.approvalId, 'other')).rejects.toMatchObject({ code: 'approval_void' })
    await restart().repeat(tap.approvalId, 'again')
    expect(sent.size).toBe(2)
  })
})

it.each(['text', 'file', 'deadline'])('does not publish a changed %s read back after a restart', async field => {
  const { open, service, restart, ports, sent } = setup()
  const tap = await open()
  const lookup = ports.lookup
  ports.lookup = async () => 'unknown'
  await expect(service.decide({ ...tap, decision: 'today' })).rejects.toMatchObject({ code: 'cannot_check' })
  const load = ports.stream.load
  ports.stream.load = async () => {
    const rows = await load()
    if (field === 'text') rows[0].answer.text = 'different'
    if (field === 'file') rows[0].answer.files[0].base64 = Buffer.from('swap').toString('base64')
    if (field === 'deadline') rows[0].until! += 1
    return rows
  }
  ports.lookup = lookup
  await expect(restart().recover()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(sent.size).toBe(0)
})

it('leaves an uncertain publication queued while resolving independent receipts', async () => {
  const { open, service, restart, ports, context, sent } = setup()
  const publish = ports.publish
  ports.publish = async () => 'stale'
  for (const id of ['first', 'second']) {
    context.requestId = id
    const tap = await open()
    await expect(service.decide({ ...tap, opId: id, decision: 'once' })).rejects.toMatchObject({ code: 'cannot_check' })
  }
  const rows = await ports.stream.load()
  const lookup = ports.lookup
  ports.current = async id => ({ ...context, requestId: id })
  ports.lookup = async id => id === rows[0].pending?.id ? 'unknown' : lookup(id)
  ports.publish = publish
  await expect(restart().recover()).rejects.toMatchObject({ code: 'cannot_check' })
  expect([...sent.keys()]).toEqual([rows[1].pending?.id])
  ports.lookup = lookup
  await restart().recover()
  expect([...sent.keys()]).toEqual([rows[1].pending?.id, rows[0].pending?.id])
})

it('rejects an owner-only shortcut in a channel and sends directly only in a solo private conversation', async () => {
  const { open, service, context, sent } = setup()
  context.release = 'owner_only'
  context.stays = ['s1']
  context.askerId = context.askerName = 'Sam'
  context.audience.readers = [context.audience.readers[1]]
  context.conversationId = undefined
  await expect(open()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(sent.size).toBe(0)
  context.conversationId = 'private'
  await open()
  expect(sent.size).toBe(1)
  expect((await service.list()).cards).toEqual([])
  expect([...sent.values()][0].mark).toEqual({})
})

it('does not use an owner tap to release another source, even on an edited card', async () => {
  const { open, service, context, ports, sent } = setup()
  context.release = 'others_source'
  const tap = await open()
  await expect(service.decide({ ...tap, decision: 'once' })).rejects.toMatchObject({ code: 'approval_void' })
  await expect(service.revise({ ...tap, text: 'mine' })).rejects.toMatchObject({ code: 'approval_void' })
  ports.current = async (_, selection) => selection.withoutOthersSource
    ? { ...context, release: 'approval', sourceVersion: 'without' } : context
  const next = await service.methods['groups.approvals.revise']({ ...tap, withoutOthersSource: true })
  expect(next.state).toBe('open')
  await service.decide({ approvalId: next.approvalId, digest: next.digest, decision: 'once', opId: 'new' })
  expect([...sent.values()].map(d => d.context.sourceVersion)).toEqual(['without'])
})

it('a stale reader list cannot qualify for the Once departure exception', async () => {
  const { service, open, context, sent } = setup()
  context.audience.version = 4
  const tap = await open()
  context.stays.pop()
  context.audience.readers.pop()
  for (const version of [3, 4]) {
    context.audience.version = version
    await expect(service.decide({ ...tap, decision: 'once' })).rejects.toMatchObject({ code: 'cannot_check' })
  }
  expect(sent.size).toBe(0)
  context.audience.version = 5
  await service.decide({ ...tap, decision: 'once' })
  expect(sent.size).toBe(1)
})
