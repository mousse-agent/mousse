import { expect, it } from 'vitest'
import { approvalHandlers, approvalMethods } from '../../../src/mms/groups/runtime/nativeApprovals'
import { nativeRequestHandlers, requestMethods } from '../../../src/mms/groups/runtime/nativeRequests'
import { PrivateSessions } from '../../../src/mms/groups/runtime/session'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { validPermissionInput } from '../../../src/mms/groups/validation'

const groupId = '1'.repeat(32)
const channelId = '2'.repeat(32)
const botId = '3'.repeat(32)
const askerId = '4'.repeat(32)
const owner = '5'.repeat(32)
const place = { groupId, channelId, conversationId: '6'.repeat(32) }
const message = { ...place, messageId: '7'.repeat(32), botId, askerId }
const digest = 'a'.repeat(64)
const approvalId = '8'.repeat(32)
const tap = { approvalId, opId: 'tap', digest, decision: 'once' as const }
const edit = { approvalId, opId: 'edit', digest, text: 'Short', memberIds: [owner, askerId] }
const answer = { groupId, requestId: 'request', opId: 'answer', digest, yes: true }

it('ends an existing request session on an incomplete Group offer and requires a fresh one', async () => {
  const sessions = new PrivateSessions()
  const open = (extra = {}) => sessions.requested(groupId, requestMethods, undefined,
    async () => ({ groupId, methods: requestMethods, ...extra }))
  const prior = await open()
  expect(prior?.lifetime.aborted).toBe(false)
  await expect(open({ next: 'more' })).rejects.toMatchObject({ code: 'cannot_check' })
  expect(prior?.lifetime.aborted).toBe(true)
  expect((await open())?.lifetime.aborted).toBe(false)
})

function card() {
  return {
    ...message, approvalId, digest, botName: 'Scout', askerName: 'Pat', question: 'When?',
    text: 'Thursday', files: [], expires: Date.now() + 60_000, canToday: true, state: 'open',
    audience: {
      version: 2, everyone: false, laterReadEarlier: false, bots: [{ botId, name: 'Scout' }],
      readers: [{ memberId: askerId, name: 'Pat', why: 'chosen' }, { memberId: owner, name: 'Sam', why: 'you' }]
    }
  }
}

function request() {
  return {
    ...message, requestId: answer.requestId, version: 3, state: 'notice', notice: 'confirm_action', can: ['confirm'],
    confirm: {
      ability: 'create_event', as: 'asker', digest, expires: Date.now() + 60_000, receivers: [],
      input: [
        { label: 'Calendar', value: 'work' }, { label: 'Start', value: '2026-12-28T10:00:00.000Z' },
        { label: 'End', value: '2026-12-28T11:00:00.000Z' }, { label: 'Title', value: 'Planning' },
        { label: 'Invite', value: 'pat@example.org' }, { label: 'Invite', value: 'sam@example.org' }
      ]
    }
  }
}

function session(call: (method: string, input: unknown) => Promise<unknown>) {
  return { methods: [...approvalMethods, ...requestMethods], lifetime: new AbortController().signal, call }
}

it('accepts only the replacement card and exact selected readers on revision', async () => {
  const replacement = { ...card(), text: edit.text, approvalId: '9'.repeat(32), digest: 'b'.repeat(64), changed: ['text', 'readers'] }
  let reply = replacement
  const revise = approvalHandlers(session(async () => reply))['groups.approvals.revise']!
  expect((await revise(edit)).approvalId).toBe(replacement.approvalId)
  reply = { ...replacement, approvalId }
  await expect(revise(edit)).rejects.toMatchObject({ code: 'cannot_check' })
  reply = { ...replacement, audience: { ...replacement.audience, readers: [replacement.audience.readers[0]] } }
  await expect(revise(edit)).rejects.toMatchObject({ code: 'cannot_check' })
})

it('preserves limit refusal on revise and allows text over 4,000 characters only while uncapped is true', async () => {
  const longText = 'x'.repeat(4001)
  const longEdit = { approvalId, digest, opId: 'edit-long', text: longText }
  let allow = true
  let calls = 0
  const handlers = approvalHandlers(session(async () => {
    calls++
    throw new DomainRpcError('limit', 'too large')
  }), () => allow)
  await expect(handlers['groups.approvals.revise']!(longEdit)).rejects.toMatchObject({ code: 'limit' })
  expect(calls).toBe(1)
  allow = false
  await expect(handlers['groups.approvals.revise']!(longEdit)).rejects.toMatchObject({ code: 'cannot_check' })
  expect(calls).toBe(1)
})

it.each(['unconfirmed', 'missing asker', 'wrong bot', 'expired', 'raw record', 'partial Today'])(
  'withholds the entire profile list for a card with %s', async defect => {
    const bad = card()
    if (defect === 'unconfirmed') Object.assign(bad.audience, { unconfirmed: true })
    if (defect === 'missing asker') bad.audience.readers.shift()
    if (defect === 'wrong bot') bad.botName = 'Another'
    if (defect === 'expired') bad.expires = 1
    if (defect === 'raw record') Object.assign(bad.audience.bots[0], { operations: [] })
    if (defect === 'partial Today') Object.assign(bad, { state: 'today', sentAs: message.messageId, canToday: false })
    const list = approvalHandlers(session(async () => ({ cards: [{ ...card(), approvalId: '9'.repeat(32) }, bad], agreements: [] })))
    await expect(list['groups.approvals.list']!({})).rejects.toMatchObject({ code: 'cannot_check' })
  }
)

it.each(['profile', 'group'])('drops a late %s result when the session lifetime changes', async scope => {
  const s = session(async () => {
    s.lifetime = new AbortController().signal
    return scope === 'profile' ? { cards: [card()], agreements: [] } : { requests: [request()] }
  })
  const result = scope === 'profile' ? approvalHandlers(s)['groups.approvals.list']!({}) :
    nativeRequestHandlers(groupId, s)['groups.requests.list']!(place)
  await expect(result).rejects.toMatchObject({ code: 'cannot_check' })
})

it('requires the original Today deadline on an ended receipt, even after midnight', async () => {
  const ended = { ...card(), state: 'ended', canToday: false, sentAs: message.messageId, expires: 10 }
  let reply: unknown = ended
  const end = approvalHandlers(session(async () => reply))['groups.approvals.end']!
  const input = { approvalId, opId: 'end' }
  await expect(end(input)).rejects.toMatchObject({ code: 'cannot_check' })
  reply = { ...ended, until: 9 }
  await expect(end(input)).resolves.toMatchObject({ state: 'ended', until: 9 })
})

it('accepts a void card only on a once or today decide receipt with no sentAs, canToday or until', async () => {
  const voided = { ...card(), state: 'void', canToday: false, expires: 10 }
  let reply: unknown = voided
  const handlers = approvalHandlers(session(async () => reply))
  await expect(handlers['groups.approvals.decide']!(tap)).resolves.toMatchObject({ state: 'void' })
  await expect(handlers['groups.approvals.decide']!({ ...tap, decision: 'today' })).resolves.toMatchObject({ state: 'void' })
  await expect(handlers['groups.approvals.decide']!({ ...tap, decision: 'reject' })).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(handlers['groups.approvals.end']!({ approvalId, opId: 'end' })).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(handlers['groups.approvals.revise']!(edit)).rejects.toMatchObject({ code: 'cannot_check' })
  for (const bad of [{ ...voided, sentAs: message.messageId }, { ...voided, canToday: true }, { ...voided, until: 9 }]) {
    reply = bad
    await expect(handlers['groups.approvals.decide']!(tap)).rejects.toMatchObject({ code: 'cannot_check' })
  }
  reply = { cards: [voided], agreements: [] }
  await expect(handlers['groups.approvals.list']!({})).rejects.toMatchObject({ code: 'cannot_check' })
})

it('returns only active owner cards and drops a late error after profile access is revoked', async () => {
  const controller = new AbortController()
  const s = session(async method => {
    if (method === 'groups.approvals.list') return { cards: [card()], agreements: [] }
    controller.abort()
    throw new DomainRpcError('stale_revision', 'private')
  })
  s.lifetime = controller.signal
  const handlers = approvalHandlers(s)
  expect((await handlers['groups.approvals.list']!({})).cards.map(c => c.approvalId)).toEqual([approvalId])
  await expect(handlers['groups.approvals.decide']!(tap)).rejects.toMatchObject({ code: 'cannot_check' })
})

it.each(['asker', 'place', 'expired', 'unknown', 'partial input', 'extra field', 'wrong recipient'])(
  'refuses a confirmation with invalid %s', async defect => {
    const bad = request()
    if (defect === 'asker') bad.askerId = ''
    if (defect === 'place') bad.conversationId = '8'.repeat(32)
    if (defect === 'expired') bad.confirm.expires = 1
    if (defect === 'unknown') bad.confirm.ability = 'other'
    if (defect === 'partial input') bad.confirm.input.splice(2, 2)
    if (defect === 'extra field') Object.assign(bad.confirm.input[0], { raw: 'private' })
    if (defect === 'wrong recipient') {
      bad.notice = 'confirm_passing_on'
      Object.assign(bad.confirm, { toBotId: owner, receivers: [{ memberId: owner, name: 'Sam', why: 'bot_owner', botId }] })
    }
    const handlers = nativeRequestHandlers(groupId, session(async () => ({ requests: [bad] })))
    await expect(handlers['groups.requests.list']!(place)).rejects.toMatchObject({ code: 'cannot_check' })
  }
)

it('preserves ordered recipients and hides a revoked confirmation even on a late native error', async () => {
  const pending = request()
  const s = session(async method => {
    if (method === 'groups.requests.list') return { requests: [pending] }
    s.methods = []
    throw new DomainRpcError('id_conflict', 'private')
  })
  const handlers = nativeRequestHandlers(groupId, s)
  const result = await handlers['groups.requests.list']!(place)
  expect(result.requests[0].confirm?.input.slice(-2).map(i => i.value)).toEqual(['pat@example.org', 'sam@example.org'])
  await expect(handlers['groups.requests.confirm']!(answer)).rejects.toMatchObject({ code: 'cannot_check' })
})

it.each(['approval', 'confirmation'])('recovers a lost %s receipt only on explicit replay of the same intent', async kind => {
  let accepted: string | undefined
  let attempts = 0
  const s = session(async (_, input) => {
    attempts++
    const intent = JSON.stringify(input)
    if (!accepted) {
      accepted = intent
      throw new Error('lost after commit')
    }
    if (intent !== accepted) throw new DomainRpcError('id_conflict', 'private')
    return kind === 'approval' ? { ...card(), canToday: false, expires: 1, state: 'sent', sentAs: message.messageId } : {}
  })
  const send = (changed = false) => kind === 'approval'
    ? approvalHandlers(s)['groups.approvals.decide']!({ ...tap, decision: changed ? 'reject' : 'once' })
    : nativeRequestHandlers(groupId, s)['groups.requests.confirm']!({ ...answer, yes: !changed })
  await expect(send()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(attempts).toBe(1)
  await expect(send()).resolves.toEqual(kind === 'approval' ? expect.objectContaining({ state: 'sent' }) : {})
  await expect(send(true)).rejects.toMatchObject({ code: 'id_conflict' })
})

it('reads oversized approval cards across list, decide, end and revise while keeping writer and shape checks', async () => {
  const files = Array.from({ length: 11 }, (_, i) => ({ name: `file-${i}.txt`, bytes: i + 1, hiddenDetails: true as const }))
  const longText = 'x'.repeat(4001)
  const longEmoji = '😀'.repeat(4001)
  const maxEmoji = '😀'.repeat(4000)

  // List returns both an ordinary card and cards past the old 4,000-scalar and 10-file caps.
  const normal = { ...card(), approvalId: '9'.repeat(32) }
  const bigText = { ...card(), approvalId: 'a'.repeat(32), text: longText }
  const bigEmoji = { ...card(), approvalId: 'b'.repeat(32), text: longEmoji }
  const manyFiles = { ...card(), approvalId: 'c'.repeat(32), files }
  const list = approvalHandlers(session(async () => ({ cards: [normal, bigText, bigEmoji, manyFiles], agreements: [] })))
  expect((await list['groups.approvals.list']!({})).cards.map(c => c.approvalId))
    .toEqual([normal.approvalId, bigText.approvalId, bigEmoji.approvalId, manyFiles.approvalId])

  // Decide, end and revise reply readers accept cards past the old caps.
  const large = { ...card(), text: longEmoji, files }
  await expect(approvalHandlers(session(async () => ({ ...large, state: 'sent', sentAs: message.messageId, canToday: false })))
    ['groups.approvals.decide']!(tap)).resolves.toMatchObject({ state: 'sent', text: longEmoji, files })
  await expect(approvalHandlers(session(async () => ({ ...large, state: 'today', sentAs: message.messageId, canToday: false, until: Date.now() + 30_000 })))
    ['groups.approvals.decide']!({ ...tap, decision: 'today' })).resolves.toMatchObject({ state: 'today', text: longEmoji, files })
  await expect(approvalHandlers(session(async () => ({ ...large, state: 'rejected', canToday: false })))
    ['groups.approvals.decide']!({ ...tap, decision: 'reject' })).resolves.toMatchObject({ state: 'rejected', text: longEmoji, files })
  await expect(approvalHandlers(session(async () => ({ ...large, state: 'ended', sentAs: message.messageId, canToday: false, expires: 10, until: 9 })))
    ['groups.approvals.end']!({ approvalId, opId: 'end' })).resolves.toMatchObject({ state: 'ended', text: longEmoji, files })
  await expect(approvalHandlers(session(async () => ({ ...large, approvalId: 'd'.repeat(32), digest: 'b'.repeat(64) })))
    ['groups.approvals.revise']!({ approvalId, opId: 'edit-src', digest, withoutOthersSource: true }))
    .resolves.toMatchObject({ approvalId: 'd'.repeat(32), text: longEmoji, files })

  // Malformed oversized cards are still refused.
  for (const bad of [
    { ...card(), text: longText + '\u202e' },
    { ...card(), text: longText + '\ud800' },
    { ...card(), files: [...files.slice(0, 10), { name: 'bad.txt', bytes: 0, hiddenDetails: true }] }
  ]) {
    await expect(approvalHandlers(session(async () => ({ cards: [normal, bad], agreements: [] })))
      ['groups.approvals.list']!({})).rejects.toMatchObject({ code: 'cannot_check' })
  }

  // Writers stay capped at 4,000 Unicode scalars (8,000 UTF-16 units for emoji).
  expect(validPermissionInput('groups.approvals.revise', { ...edit, text: maxEmoji })).toBe(true)
  expect(validPermissionInput('groups.approvals.revise', { ...edit, text: longText })).toBe(false)
  expect(validPermissionInput('groups.approvals.revise', { ...edit, text: longEmoji })).toBe(false)
  const revise = approvalHandlers(session(async () => ({ ...card(), text: maxEmoji, approvalId: 'e'.repeat(32), digest: 'c'.repeat(64) })))['groups.approvals.revise']!
  await expect(revise({ approvalId, opId: 'edit', digest, text: maxEmoji })).resolves.toMatchObject({ text: maxEmoji })
  await expect(revise({ approvalId, opId: 'edit', digest, text: longText })).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(revise({ approvalId, opId: 'edit', digest, text: longEmoji })).rejects.toMatchObject({ code: 'cannot_check' })
})
