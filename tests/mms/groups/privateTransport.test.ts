import { describe, expect, it } from 'vitest'
import { refusedWords } from '../../../src/renderer/components/groups/groupNotices'
import { isRefusal } from '../../../src/renderer/stores/groupPermissions'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import { privateDraftMethods, privateNativeMethods, privateRuntime } from '../../../src/mms/groups/runtime/private'
import { PrivateSessions, type Dispatch } from '../../../src/mms/groups/runtime/session'
import {
  privateHandlers,
  type ConfirmedGroup,
  type ConfirmedChange,
  type PrivateChange
} from '../../../src/mms/groups/private'
import type { PrivateConversation } from '../../../src/shared/groupPermissions'
import { privateDrafts, validDraftInput } from '../../../src/mms/groups/private/drafts'
import { validPermissionInput } from '../../../src/mms/groups/validation'
import type { PrivateDraftEdit } from '../../../src/shared/groupPrivateDrafts'

const id = (digit: string) => digit.repeat(32)
const channel = { groupId: id('1'), channelId: id('2') }
const draft = {
  locked: true as const,
  text: 'first',
  mentions: [],
  memberIds: [id('3')],
  botIds: [],
  audienceVersion: 4
}
const first: PrivateDraftEdit = { ...channel, opId: id('4'), replaces: null, draft }
const phone = { ...first, opId: id('5'), replaces: first.opId, draft: { ...draft, text: 'phone' } }
const desktop = {
  ...phone,
  opId: id('6'),
  draft: { ...draft, text: 'desktop', audienceVersion: 5 }
}
const discard = { ...phone, opId: id('7'), draft: null }

// Own stream: offline edits from the same parent, discard, retry after restart, gaps and reused IDs.
describe('locked drafts', () => {
  it('keeps both edits, their respective readers and their lock regardless of arrival order', () => {
    for (const edits of [
      [phone, desktop],
      [desktop, phone]
    ]) {
      const live = privateDrafts(channel, [first, ...edits, first], phone)
      expect(
        live.map(({ draft }) => [draft.text, draft.audienceVersion, draft.locked]).sort()
      ).toEqual([
        ['desktop', 5, true],
        ['phone', 4, true]
      ])
    }
  })

  it('a discard covers only what was seen, and replay cannot restore the old version', () => {
    for (const edits of [
      [phone, discard],
      [discard, phone]
    ]) {
      expect(privateDrafts(channel, [first, ...edits, first], discard)).toEqual([
        { id: phone.opId, draft: phone.draft }
      ])
    }
  })

  it.each([
    ['missing edit', [first]],
    ['conflicting retry', [first, phone, { ...phone, draft }]],
    ['wrong channel', [first, { ...phone, channelId: id('a') }]],
    ['missing parent', [phone]],
    ['unlocked', [first, phone, { ...desktop, draft: { ...draft, locked: false } }]]
  ] as const)('refuses a saved view with %s', (_, edits) => {
    expect(() => privateDrafts(channel, edits, phone)).toThrow('Could not verify')
  })

  it.each([
    { replaces: undefined },
    { replaces: first.opId },
    { draft: null },
    { draft: { ...draft, audienceVersion: Number.MAX_SAFE_INTEGER + 1 } },
    { draft: { ...draft, mentions: new Array(1) } },
    { draft: { ...draft, owner: 'another' } }
  ])('does not accept malformed edits %#', (change) => {
    expect(validDraftInput('groups.private.drafts.save', { ...first, ...change })).toBe(false)
  })
})

// Hand-authored local-client boundary. No actual server, keys or keeper in these tests.
const memberId = id('8')
const ownerId = id('9')
const conversationId = id('a')
const place = { groupId: channel.groupId, conversationId }
const send = {
  ...place,
  clientMessageId: id('b'),
  text: 'private words',
  audienceVersion: 4,
  mentions: []
}
const receipt = {
  ...channel,
  clientMessageId: send.clientMessageId,
  messageId: id('c'),
  sequence: '3'
}

// The native dispatcher belongs to one profile and Group. The second channel holds the conversation.
function native() {
  const { epoch, row, group } = client()
  const channels = {
    groupId: channel.groupId,
    memberId,
    ownerId,
    channelIds: [id('0'), channel.channelId]
  }
  const journal = new Map<string, ConfirmedChange>()
  const edits: PrivateDraftEdit[] = []
  const page = () => group.page(place, epoch.signal)
  const dispatch: Record<string, (input: unknown) => unknown> = {
    'groups.private.channels': () => channels,
    'groups.private.list': (input) => ({
      conversations:
        (input as typeof channel).channelId === channel.channelId
          ? [{ ...row, floor: '2', last: { memberId, text: send.text } }]
          : []
    }),
    'groups.private.open': page,
    'groups.private.history': page,
    'groups.private.preview': () => row.audience,
    'groups.private.status': (input) => journal.get((input as { opId: string }).opId) ?? null,
    'groups.private.send': (value) => {
      const input = value as typeof send
      journal.set(input.clientMessageId, {
        intent: { kind: 'send', input },
        conversationId,
        receipt
      })
      throw new Error(send.text)
    },
    'groups.private.drafts.save': (input) => {
      edits.push(input as PrivateDraftEdit)
      throw new Error(send.text)
    },
    'groups.private.drafts.list': () => ({ edits })
  }
  const connect = (ownerMethods: readonly string[] = []) =>
    privateRuntime(channel.groupId, epoch.signal, async (method, input) => dispatch[method](input), ownerMethods)
  return { connect, dispatch, channels, row, epoch, edits, journal, page }
}

describe('private watch readiness', () => {
  const methods = ['groups.features', 'groups.audience', ...privateNativeMethods]
  const ready = { private: true, methods }

  it('reports a missing reader device before starting and opening on explicit retry', async () => {
    const sessions = new PrivateSessions()
    const { row } = client()
    const audience = { ...row.audience, version: 1 }
    const preview = { ...channel, memberIds: [ownerId], botIds: [] }
    const firstReceipt = { ...receipt, sequence: '1' }
    const message = { memberId, messageId: receipt.messageId, sequence: '1', text: send.text }
    let enrolled = false
    let readerReady = false
    let starts = 0
    let lookups = 0
    let committed: ConfirmedChange | undefined
    const dispatch: Dispatch = async (method, input) => {
      if (method === 'groups.features') return ready
      if (method === 'groups.private.channels') {
        enrolled = true
        return { groupId: channel.groupId, memberId, ownerId, channelIds: [channel.channelId] }
      }
      if (!enrolled) throw new Error('missing channel readiness')
      switch (method) {
        case 'groups.private.status':
          lookups++
          return committed ?? null
        case 'groups.private.preview':
          return audience
        case 'groups.private.start':
          if (!validPermissionInput(method, input)) throw new Error('invalid start')
          starts++
          if (!readerReady) throw new DomainRpcError('readers_not_ready', send.text)
          committed = { intent: { kind: 'start', input }, conversationId, receipt: firstReceipt }
          return committed
        case 'groups.private.list':
          return { conversations: committed ? [{
            ...row, audience, head: '1', floor: '0', count: 1, unread: 0,
            repliers: [{ memberId }], last: { memberId }
          }] : [] }
        case 'groups.private.open':
          return {
            conversationId, audienceVersion: 1, excludedThrough: '0',
            page: { ...channel, head: '1', floor: '0',
              messages: [{ ...message, clientMessageId: send.clientMessageId }] }
          }
        default:
          throw new Error('unexpected operation')
      }
    }
    const session = (await sessions.open(channel.groupId, undefined, dispatch))!
    const handlers = privateRuntime(channel.groupId, session.lifetime, session.call)
    const { version } = await handlers['groups.private.preview'](preview)
    const input = {
      ...preview, audienceVersion: version, clientMessageId: send.clientMessageId,
      text: send.text, mentions: []
    }
    const failure = await handlers['groups.private.start'](input).catch((error: unknown) => error)
    if (!(failure instanceof DomainRpcError)) throw new Error('expected a private refusal')
    expect(failure.code).toBe('readers_not_ready')
    expect(failure.message).not.toContain(send.text)
    expect(isRefusal(failure.code)).toBe(true)
    expect(refusedWords(failure.code)).toContain('Nothing was sent.')
    expect(starts).toBe(1)
    expect(lookups).toBe(1)
    expect(committed).toBeUndefined()
    readerReady = true
    const created = await handlers['groups.private.start'](input)
    expect(starts).toBe(2)
    expect(created.receipt).toEqual(firstReceipt)
    const opened = await handlers['groups.private.open']({
      groupId: channel.groupId, conversationId: created.conversation.conversationId
    })
    expect(opened.messages).toEqual([message])
  })

  it.each([
    { methods },
    { methods, private: false },
    { methods, private: 'true' },
    { ...ready, partial: true },
    { ...ready, groupId: id('c') },
    { private: true, methods: methods.filter((method) => method !== 'groups.private.status') }
  ])('withdraws access on an incomplete or unverified offer and requires a fresh session %#', async offer => {
    const sessions = new PrivateSessions()
    const open = (result: Record<string, unknown>) =>
      sessions.open(channel.groupId, undefined, async () => result)
    const previous = await open(ready)
    expect(previous?.lifetime.aborted).toBe(false)
    expect(await open(offer)).toBeUndefined()
    expect(previous?.lifetime.aborted).toBe(true)
    expect((await open(ready))?.lifetime.aborted).toBe(false)
  })

  it('does not let an old client failure revoke the replacement watch', async () => {
    const sessions = new PrivateSessions()
    let reject!: (error: Error) => void
    const pending = new Promise<never>((_, fail) => { reject = fail })
    const old = sessions.open(channel.groupId, undefined, () => pending)
    sessions.invalidate(channel.groupId)
    const current = await sessions.open(channel.groupId, undefined, async () => ready)
    reject(new DomainRpcError('readers_changed', send.text))
    await expect(old).rejects.toMatchObject({ code: 'cannot_check' })
    expect(current?.lifetime.aborted).toBe(false)
  })
})

describe('private native dispatch', () => {
  it.each([
    { memberId: ownerId },
    { botId: id('d') },
    { clientMessageId: 'invalid' },
    { secret: 'extra' }
  ])('rejects a foreign or malformed journal annotation on open and history %#', async change => {
    const { connect, dispatch, page } = native()
    const result = await page()
    const message = { ...result.page.messages[0], clientMessageId: send.clientMessageId, ...change }
    const annotated = () => ({ ...result, page: { ...result.page, messages: [message] } })
    dispatch['groups.private.open'] = annotated
    dispatch['groups.private.history'] = annotated
    const handlers = connect()
    await expect(handlers['groups.private.open'](place)).rejects.toMatchObject({ code: 'cannot_check' })
    await expect(handlers['groups.private.history']({ ...place, before: '4' }))
      .rejects.toMatchObject({ code: 'cannot_check' })
  })

  it('withholds an old watch’s delayed refusal and never retries it against the new watch', async () => {
    const { connect, dispatch, epoch } = native()
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    let lookups = 0
    dispatch['groups.private.status'] = () => {
      lookups++
      return null
    }
    dispatch['groups.private.send'] = async () => {
      entered()
      await waiting
      throw new DomainRpcError('readers_changed', send.text)
    }
    const pending = connect()['groups.private.send'](send)
    await started
    epoch.abort()
    release()
    await expect(pending).rejects.toMatchObject({ code: 'cannot_check' })
    expect(lookups).toBe(1)
  })

  it('hands on that a reader has no device yet, without the words, and goes on with this Group', async () => {
    const { connect, dispatch } = native()
    const { 'groups.private.send': write } = dispatch
    dispatch['groups.private.send'] = () => { throw new DomainRpcError('readers_not_ready', send.text) }
    const handlers = connect()
    await expect(handlers['groups.private.send'](send)).rejects.toMatchObject({
      code: 'readers_not_ready', message: expect.not.stringContaining(send.text)
    })
    dispatch['groups.private.send'] = write!
    await expect(handlers['groups.private.send'](send)).resolves.toMatchObject({ clientMessageId: send.clientMessageId })
  })

  it('does not look up a first send for an unconfirmed channel scope', async () => {
    const { connect, dispatch, channels } = native()
    const start = connect()['groups.private.start']
    const input = { ...channel, memberIds: [ownerId], botIds: [], mentions: [],
      clientMessageId: send.clientMessageId, text: send.text, audienceVersion: 4 }
    let lookups = 0
    dispatch['groups.private.status'] = () => { lookups++; return null }
    for (const change of [{ partial: true }, { next: 'more' }, { channelIds: [] }]) {
      dispatch['groups.private.channels'] = () => ({ ...channels, ...change })
      await expect(start(input)).rejects.toMatchObject({ code: 'cannot_check' })
    }
    expect(lookups).toBe(0)
  })

  it('does not infer sealed draft access from conversations or a save-only offer', () => {
    const { connect } = native()
    for (const offer of [[], ['groups.private.drafts.save']]) {
      const session = connect(offer)
      expect(session['groups.private.drafts.list']).toBeUndefined()
      expect(session['groups.private.drafts.save']).toBeUndefined()
    }
  })

  it('requires the complete decimal reader boundary, including zero', async () => {
    const { connect, dispatch, row } = native()
    const list = connect()['groups.private.list']
    for (const floor of [undefined, 0, '00', '3']) {
      dispatch['groups.private.list'] = () => ({ conversations: [{ ...row, floor }] })
      await expect(list(channel)).rejects.toMatchObject({ code: 'cannot_check' })
    }
    dispatch['groups.private.list'] = () => ({ conversations: [{ ...row, floor: '0' }] })
    await expect(list(channel)).resolves.toEqual({ conversations: [row] })
  })

  it('keeps exact authorized totals and distinct people and bots, never the parent or author metadata', async () => {
    const { connect, dispatch, row, epoch } = native()
    const under = id('e')
    const botId = id('d')
    const repliers = [{ memberId, botId }, { memberId }]
    const answer = { ...row, under, count: 41, head: '65', repliers: [{ ...repliers[0], text: 'secret' }, { memberId }] }
    dispatch['groups.private.list'] = () => ({ conversations: [{ ...answer, floor: '24' }] })
    const list = connect()['groups.private.list']
    await expect(list(channel)).resolves.toEqual({ conversations: [{ ...answer, repliers }] })
    dispatch['groups.private.list'] = () => {
      epoch.abort()
      return { conversations: [{ ...answer, floor: '24' }] }
    }
    await expect(list(channel)).rejects.toMatchObject({ code: 'cannot_check' })
  })

  it('refuses partial reply summaries and invalid or repeated identities', async () => {
    const { connect, dispatch, row } = native()
    const list = connect()['groups.private.list']
    for (const change of [{ partial: true }, { repliers: [] }, { repliers: [{ memberId: 'bad' }] },
      { repliers: [{ memberId }, { memberId: ownerId }] },
      { count: 2, repliers: [{ memberId, botId: id('d') }, { memberId: ownerId, botId: id('d') }] }]) {
      dispatch['groups.private.list'] = () => ({
        conversations: [{ ...row, floor: '0', under: id('e'), repliers: [{ memberId }], ...change }]
      })
      await expect(list(channel)).rejects.toMatchObject({ code: 'cannot_check' })
    }
  })

  it('opens only an authorized channel, omits previews and rechecks before delivering history', async () => {
    const { connect, dispatch, row, page } = native()
    const handlers = connect()
    const list = await handlers['groups.private.list']({ groupId: channel.groupId })
    expect(list.conversations[0].last).toEqual({ memberId, text: '' })
    await expect(handlers['groups.private.open'](place)).resolves.toMatchObject({
      messages: [{ text: send.text }]
    })
    const input = { ...place, before: '4' }
    await expect(handlers['groups.private.history'](input)).resolves.toMatchObject({ floor: '2' })
    dispatch['groups.private.history'] = () => {
      row.audience.version++
      return page()
    }
    await expect(handlers['groups.private.history'](input)).rejects.toMatchObject({
      code: 'cannot_check'
    })
  })

  it('withholds drafts on revocation and never sends words to an unlisted channel or Group', async () => {
    const { connect, dispatch, epoch, edits } = native()
    const save = connect(privateDraftMethods)['groups.private.drafts.save']!
    for (const change of [{ channelId: id('f') }, { groupId: id('f') }])
      await expect(save({ ...first, ...change })).rejects.toMatchObject({ code: 'cannot_check' })
    expect(edits).toHaveLength(0)
    dispatch['groups.private.drafts.list'] = () => {
      epoch.abort()
      return { edits: [first] }
    }
    await expect(save(first)).rejects.toMatchObject({ code: 'cannot_check' })
  })

  it('recovers sends and sealed drafts across reconnects, rejecting changed intent', async () => {
    const { connect, journal, edits } = native()
    await expect(connect(privateDraftMethods)['groups.private.drafts.save']!(first)).resolves.toMatchObject({
      drafts: [{ draft }]
    })
    expect(edits).toHaveLength(1)
    await expect(connect()['groups.private.send'](send)).resolves.toEqual(receipt)
    await expect(
      connect()['groups.private.send']({ ...send, text: 'other' })
    ).rejects.toMatchObject({ code: 'id_conflict' })
    expect(journal.get(send.clientMessageId)?.intent.input).toEqual(send)
  })

  it('refuses changed readers between status lookup and commit', async () => {
    const { connect, dispatch, row, journal } = native()
    dispatch['groups.private.status'] = () => {
      row.audience.version++
      return null
    }
    await expect(connect()['groups.private.send'](send)).rejects.toMatchObject({
      code: 'readers_changed'
    })
    expect(journal.size).toBe(0)
  })

  it('rejects a different reader set even if the version stayed the same during lookup', async () => {
    const { connect, dispatch, row, journal } = native()
    dispatch['groups.private.status'] = () => {
      row.audience.readers.push({ memberId: id('d'), name: 'Lee', why: 'chosen' })
      return null
    }
    await expect(connect()['groups.private.send'](send)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    expect(journal.size).toBe(0)
  })

  it('withholds a recovered receipt after a reader change and never sends twice', async () => {
    const { connect, dispatch, row } = native()
    const publish = dispatch['groups.private.send']
    let attempts = 0
    dispatch['groups.private.send'] = (input) => {
      attempts++
      row.audience.version++
      return publish(input)
    }
    await expect(connect()['groups.private.send'](send)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    await expect(connect()['groups.private.send'](send)).resolves.toEqual(receipt)
    expect(attempts).toBe(1)
  })

  it.each([13, 64, 65])('checks %i own replies through the native continuation adapter', async size => {
    const { connect, dispatch, row, epoch } = native()
    const messages = Array.from({ length: size }, (_, index) => ({
      memberId,
      messageId: (index + 1).toString(16).padStart(32, '0'),
      sequence: String(index + 3),
      text: String(index)
    }))
    row.head = String(size + 2)
    row.count = size
    const page = { ...channel, floor: '2', head: row.head, messages }
    const wire = messages.map((message, index) => ({
      ...message, clientMessageId: (index + 101).toString(16).padStart(32, '0')
    }))
    const requests: unknown[] = []
    dispatch['groups.private.open'] = input => {
      requests.push(input)
      return {
        conversationId, audienceVersion: row.audience.version, excludedThrough: '2',
        page: { ...page, messages: wire }
      }
    }
    const open = connect()['groups.private.open']
    const cursor = { ...place, after: '2' }
    await expect(open(place)).rejects.toMatchObject({ code: 'cannot_check' })
    if (size > 64) {
      await expect(open(cursor)).rejects.toMatchObject({ code: 'cannot_check' })
      expect(requests).toEqual([place, cursor])
      return
    }
    await expect(open(cursor)).resolves.toEqual(page)
    expect(requests).toEqual([place, cursor])

    // Even beyond the initial 12, a repeated journal ID invalidates the page.
    const last = wire[size - 1]
    const original = last.clientMessageId
    last.clientMessageId = wire[0].clientMessageId
    await expect(open(cursor)).rejects.toMatchObject({ code: 'cannot_check' })
    last.clientMessageId = original

    // Expire the watch during the final list read, after fetching a valid page.
    const list = dispatch['groups.private.list']
    dispatch['groups.private.list'] = input => {
      const result = list(input)
      if (requests.length === 4) epoch.abort()
      return result
    }
    await expect(open(cursor)).rejects.toMatchObject({ code: 'cannot_check' })
    expect(epoch.signal.aborted).toBe(true)
    expect(requests).toEqual([place, cursor, cursor, cursor])
  })

  it('rejects a contiguous history page larger than the native limit', async () => {
    const { connect, dispatch, page } = native()
    const result = await page()
    const messages = Array.from({ length: 13 }, (_, index) => ({
      ...result.page.messages[0],
      messageId: id(index.toString(16)),
      sequence: String(index + 3)
    }))
    dispatch['groups.private.history'] = () => ({
      ...result,
      page: { ...result.page, head: '15', messages }
    })
    await expect(
      connect()['groups.private.history']({ ...place, before: '16' })
    ).rejects.toMatchObject({ code: 'cannot_check' })
  })
})

function client() {
  const epoch = new AbortController()
  const row: PrivateConversation = {
    ...channel,
    conversationId,
    startedBy: memberId,
    count: 1,
    head: '3',
    unread: 1,
    audience: {
      everyone: false,
      laterReadEarlier: false,
      version: 4,
      bots: [],
      readers: [
        { memberId, name: 'Sam', why: 'you' },
        { memberId: ownerId, name: 'Ana', why: 'group_owner' }
      ]
    }
  }
  const page = {
    ...channel,
    head: '3',
    floor: '2',
    messages: [{ memberId, messageId: receipt.messageId, text: send.text, sequence: '3' }]
  }
  const journal: ConfirmedChange[] = []
  const group: ConfirmedGroup = {
    groupId: channel.groupId,
    memberId,
    ownerId,
    lifetime: epoch.signal,
    preview: async () => row.audience,
    list: async () => [row],
    conversation: async (key) => (key === conversationId ? row : undefined),
    page: async () => ({ conversationId, audienceVersion: 4, excludedThrough: '2', page }),
    lookup: async () => journal[0] ?? null,
    publish: async (intent: PrivateChange) => {
      const item = { intent, conversationId, receipt }
      journal.push(item)
      return item
    },
    drafts: async () => [first, phone]
  }
  return { group, epoch, row, journal, handlers: privateHandlers(async () => group) }
}

// Authenticated vs disconnected or withdrawn, private vs channel, lost answer vs old or conflicting intent.
describe('private desktop handlers', () => {
  it('binds the start to its preview, including the selected readers and reply root', async () => {
    const { handlers, journal } = client()
    const preview = { ...channel, memberIds: [ownerId], botIds: [] }
    const { version } = await handlers['groups.private.preview'](preview)
    const input = {
      ...preview,
      text: send.text,
      clientMessageId: send.clientMessageId,
      mentions: [],
      audienceVersion: version
    }
    const start = handlers['groups.private.start']
    await expect(start({ ...input, memberIds: [id('d')] })).rejects.toMatchObject({
      code: 'cannot_check'
    })
    await expect(start({ ...input, audienceVersion: version - 1 })).rejects.toMatchObject({
      code: 'readers_changed'
    })
    expect(journal).toHaveLength(0)
    await expect(start(input)).resolves.toMatchObject({ conversation: { conversationId }, receipt })
    await expect(start({ ...input, under: id('e') })).rejects.toMatchObject({
      code: 'id_conflict'
    })
    expect(journal).toHaveLength(1)
  })

  it('rechecks the audience when changing people, even after an earlier preview', async () => {
    const { handlers, row, journal } = client()
    const edit = { ...place, opId: id('e'), memberIds: [ownerId], botIds: [], audienceVersion: 4 }
    row.audience.version++
    await expect(handlers['groups.private.people'](edit)).rejects.toMatchObject({
      code: 'readers_changed'
    })
    expect(journal).toHaveLength(0)
  })

  it('an unknown publication stays uncertain without repeating it or passing on error details', async () => {
    const { handlers, group } = client()
    let attempts = 0
    group.publish = async () => {
      attempts++
      throw new Error(send.text)
    }
    const result = await handlers['groups.private.send'](send).catch((error: unknown) => error)
    expect(result).toMatchObject({ code: 'cannot_check' })
    expect(String(result).includes(send.text)).toBe(false)
    expect(attempts).toBe(1)
  })

  it('withholds contents without confirmation and drops a late reply after revocation', async () => {
    const { group, epoch, handlers } = client()
    const absent = privateHandlers(async () => undefined)
    await expect(absent['groups.private.open'](place)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    const original = group.page
    group.page = async (...args) => {
      const reply = await original(...args)
      epoch.abort()
      return reply
    }
    await expect(handlers['groups.private.open'](place)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    await expect(handlers['groups.private.drafts.list'](channel)).rejects.toMatchObject({
      code: 'cannot_check'
    })
  })

  it('returns only this conversation after the entry boundary', async () => {
    const { group, handlers } = client()
    const open = handlers['groups.private.open']
    await expect(open(place)).resolves.toMatchObject({ messages: [{ text: send.text }] })
    const reply = await group.page(place, group.lifetime)
    for (const changed of [
      { conversationId: id('f') },
      { audienceVersion: 3 },
      { excludedThrough: '3' },
      { page: { ...reply.page, channelId: id('d') } }
    ]) {
      group.page = async () => ({ ...reply, ...changed })
      await expect(open(place)).rejects.toMatchObject({ code: 'cannot_check' })
    }
    await expect(
      handlers['groups.audience']({
        ...channel,
        conversationId,
        proposed: { memberIds: [], botIds: [] }
      })
    ).rejects.toMatchObject({ code: 'not_available' })
  })

  it('reads a page in which the client names each send, and hands none of those names on', async () => {
    const { group, handlers } = client()
    const reply = await group.page(place, group.lifetime)
    const messages = reply.page.messages.map((message, i) => ({ ...message, clientMessageId: id(String(i + 1)) }))
    group.page = async () => ({ ...reply, page: { ...reply.page, messages } })
    const page = await handlers['groups.private.open'](place)
    expect(page.messages).toEqual(reply.page.messages)
    // Anything else that isn't known is still refused.
    group.page = async () => ({ ...reply, page: { ...reply.page, messages: messages.map((m) => ({ ...m, sealedFor: 'x' })) } })
    await expect(handlers['groups.private.open'](place)).rejects.toMatchObject({ code: 'cannot_check' })
    group.page = async () => ({ ...reply, page: { ...reply.page, messages: undefined as never } })
    await expect(handlers['groups.private.open'](place)).rejects.toMatchObject({ code: 'cannot_check' })
  })

  it('accepts a private open continuation up to 64 messages while keeping initial open at 12', async () => {
    const { group, handlers, row } = client()
    const make = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        memberId,
        messageId: i.toString(16).padStart(32, '0'),
        text: send.text,
        sequence: String(i + 1)
      }))
    row.head = '13'
    row.count = 13
    row.unread = 0
    group.page = async () => ({
      conversationId,
      audienceVersion: 4,
      excludedThrough: '0',
      page: { ...channel, head: '13', floor: '0', messages: make(13) }
    })
    const opened = await handlers['groups.private.open']({ ...place, after: '0' })
    expect(opened.messages).toHaveLength(13)
    await expect(handlers['groups.private.open'](place)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    row.head = '65'
    row.count = 65
    group.page = async () => ({
      conversationId,
      audienceVersion: 4,
      excludedThrough: '0',
      page: { ...channel, head: '65', floor: '0', messages: make(65) }
    })
    await expect(handlers['groups.private.open']({ ...place, after: '0' })).rejects.toMatchObject({
      code: 'cannot_check'
    })
  })

  it('lists the private conversations of all channels only when no channel is named', async () => {
    const { handlers, group, row } = client()
    const asked: (string | undefined)[] = []
    group.list = async (channelId) => (asked.push(channelId), [row])
    const { groupId } = channel
    await expect(handlers['groups.private.list']({ groupId })).resolves.toEqual({
      conversations: [row]
    })
    // One from elsewhere is never shown in this channel.
    await expect(
      handlers['groups.private.list']({ groupId, channelId: id('e') })
    ).rejects.toMatchObject({ code: 'not_available' })
    expect(asked).toEqual([undefined, id('e')])
    expect(validPermissionInput('groups.private.list', { groupId })).toBe(true)
    expect(validPermissionInput('groups.private.list', { groupId, channelId: '' })).toBe(false)
  })

  it('neither displays nor sends to unconfirmed readers, a different set, or a list missing the owner', async () => {
    const { handlers, row, journal } = client()
    row.audience.version++
    await expect(handlers['groups.private.send'](send)).rejects.toMatchObject({
      code: 'readers_changed'
    })
    row.audience.version--
    row.audience.unconfirmed = true
    await expect(handlers['groups.private.send'](send)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    delete row.audience.unconfirmed
    row.audience.readers.pop()
    await expect(handlers['groups.private.list'](channel)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    await expect(handlers['groups.private.send'](send)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    expect(journal).toHaveLength(0)
  })

  it('does not publish when the view expires during receipt lookup', async () => {
    const { group, handlers, epoch, journal } = client()
    group.lookup = async () => {
      epoch.abort()
      return null
    }
    await expect(handlers['groups.private.send'](send)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    expect(journal).toHaveLength(0)
  })

  it('recovers a lost answer once, checks the full intent across restart, and refuses a mismatched receipt', async () => {
    const { group, handlers, journal } = client()
    const publish = group.publish
    group.publish = async (...args) => {
      await publish(...args)
      throw new Error(send.text)
    }
    await expect(handlers['groups.private.send'](send)).resolves.toEqual(receipt)
    const retry = privateHandlers(async () => group)['groups.private.send']
    await expect(retry(send)).resolves.toEqual(receipt)
    await expect(retry({ ...send, text: 'other' })).rejects.toMatchObject({ code: 'id_conflict' })
    journal[0].receipt = { ...receipt, clientMessageId: id('e') }
    await expect(retry(send)).rejects.toMatchObject({ code: 'cannot_check' })
    expect(journal).toHaveLength(1)
  })

  it('recovers a lost save only from the exact sealed edit, without writing twice', async () => {
    const { group, handlers } = client()
    const saved: PrivateDraftEdit[] = []
    group.drafts = async (_, edit) => {
      if (!edit) return saved
      saved.push(edit)
      throw new Error('lost reply')
    }
    const save = handlers['groups.private.drafts.save']
    await expect(save(first)).resolves.toEqual({ drafts: [{ id: first.opId, draft }] })
    expect(saved).toHaveLength(1)
    group.drafts = async (_, edit) => {
      if (edit) throw new Error('lost reply')
      return saved
    }
    await expect(save({ ...first, draft: phone.draft })).rejects.toMatchObject({
      code: 'cannot_check'
    })
  })

  it('refuses missing save confirmations and keeps the lock on restore', async () => {
    const { handlers } = client()
    await expect(handlers['groups.private.drafts.save'](desktop)).rejects.toMatchObject({
      code: 'cannot_check'
    })
    await expect(handlers['groups.private.drafts.list'](channel)).resolves.toEqual({
      drafts: [{ id: phone.opId, draft: phone.draft }]
    })
  })
})
