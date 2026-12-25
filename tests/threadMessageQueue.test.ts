// Pure queue tables: ordering, claims and recovery rules. No store, orchestrator or daemon.
import { describe, expect, it } from 'vitest'
import type { QueuedMessage } from '../src/shared/types'
import {
  assertQueueRevision,
  claimNextNormal,
  clearPendingQueue,
  completeClaim,
  demoteSteerItems,
  editQueuedMessage,
  dropSteerItems,
  enqueueMessage,
  holdQueueAfterStop,
  insertQueuedMessage,
  listClaimedQueue,
  listPendingQueue,
  listVisibleQueue,
  listTurnMessages,
  markSentNow,
  mergeSettleNotice,
  normalizeQueuedMessages,
  promoteQueuedMessageToSteer,
  QueueConflictError,
  queueGoesOn,
  queueRevision,
  QueueValidationError,
  releaseClaim,
  releaseStopHold,
  removeQueuedMessage,
  reorderByHand,
  reorderQueuedMessages
} from '../src/mms/queue/ThreadMessageQueue'

describe('ThreadMessageQueue domain', () => {
  it('enqueues FIFO with stable ids and order', () => {
    let items: ReturnType<typeof enqueueMessage>['items'] = []
    const a = enqueueMessage(items, { threadId: 't1', content: 'first' })
    items = a.items
    const b = enqueueMessage(items, { threadId: 't1', content: 'second' })
    items = b.items
    expect(listPendingQueue(items).map((i) => i.content)).toEqual(['first', 'second'])
    expect(a.item.id).not.toBe(b.item.id)
    expect(a.item.order).toBeLessThan(b.item.order)
  })

  it("keeps the sender's id for the send that queued a message, through a save", () => {
    const { item, items } = enqueueMessage([], { threadId: 't1', content: 'sent while busy', clientRequestId: 'req-1' })
    expect(item.clientRequestId).toBe('req-1')
    expect(normalizeQueuedMessages(JSON.parse(JSON.stringify(items)), 't1')[0]?.clientRequestId).toBe('req-1')
    expect(enqueueMessage([], { threadId: 't1', content: 'no id' }).item).not.toHaveProperty('clientRequestId')
  })

  it('keeps internal work durable but outside user queue mutations', () => {
    let items = enqueueMessage([], {
      threadId: 't1',
      content: 'automatic subagent report',
      source: 'wake',
      internal: true
    }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'user message' }).items

    const internal = items.find((item) => item.internal)!
    const visible = items.find((item) => !item.internal)!
    items = reorderQueuedMessages(items, [visible.id])

    expect(items.find((item) => item.id === internal.id)).toMatchObject({
      content: 'automatic subagent report',
      internal: true
    })
    expect(removeQueuedMessage(items, internal.id).removed).toBeNull()
    expect(() => promoteQueuedMessageToSteer(items, internal.id)).toThrow(/internal/i)
    expect(clearPendingQueue(items)).toEqual([expect.objectContaining({ id: internal.id })])
    expect(normalizeQueuedMessages(items, 't1').find((item) => item.id === internal.id)?.internal).toBe(true)
  })

  it('validates reorder and remove', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'a' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'b' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'c' }).items
    const ids = listPendingQueue(items).map((i) => i.id)
    items = reorderQueuedMessages(items, [ids[2], ids[0], ids[1]])
    expect(listPendingQueue(items).map((i) => i.content)).toEqual(['c', 'a', 'b'])

    // Two that share a place, as a steer and a waiting message can, still take the given order.
    const shared = items.map((item) => ({ ...item, order: item.id === ids[1] ? 1 : 0 }))
    for (const order of [ids, [...ids].reverse()]) expect(listPendingQueue(reorderQueuedMessages(shared, order)).map((i) => i.id)).toEqual(order)

    expect(() => reorderQueuedMessages(items, [ids[0]])).toThrow(QueueValidationError)
    expect(() => reorderQueuedMessages(items, [...ids, 'nope'])).toThrow(QueueValidationError)

    const removed = removeQueuedMessage(items, ids[0])
    expect(removed.removed?.content).toBe('a')
    expect(listPendingQueue(removed.items).map((i) => i.content)).toEqual(['c', 'b'])
  })

  it('promotes to steer, and dropping the steer leaves the normal items', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'normal-1' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'normal-2' }).items
    const firstId = listPendingQueue(items)[0].id
    const promoted = promoteQueuedMessageToSteer(items, firstId)
    items = promoted.items
    expect(promoted.item.intent).toBe('steer')
    items = dropSteerItems(items, [firstId])
    expect(listPendingQueue(items).map((item) => item.content)).toEqual(['normal-2'])
  })

  it('drops only the named steer items: an empty list drops none', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'steer-a' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'steer-b' }).items
    const [a, b] = listPendingQueue(items).map((item) => item.id)
    items = promoteQueuedMessageToSteer(items, a).items
    items = promoteQueuedMessageToSteer(items, b).items
    expect(dropSteerItems(items, [])).toEqual(items)
    expect(dropSteerItems(items, [a]).map((item) => item.id)).toEqual([b])
  })

  it('recovers a late steer as next-turn guidance', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'late guidance' }).items
    items = promoteQueuedMessageToSteer(items, items[0].id).items
    const recovered = demoteSteerItems(items)
    expect(recovered[0]).toMatchObject({ intent: 'normal', state: 'pending' })
    expect(listPendingQueue(recovered)[0]?.content).toBe('late guidance')
  })

  it('claims, releases, and completes while preserving FIFO order', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'first' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'second' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'third' }).items
    const firstOrder = items[0].order

    const claimed = claimNextNormal(items, {
      ownerPid: process.pid,
      ownerToken: 'tok-a',
      source: 'test'
    })
    items = claimed.items
    expect(claimed.claimed?.content).toBe('first')
    expect(claimed.claimed?.state).toBe('claimed')
    expect(claimed.claimed?.order).toBe(firstOrder)
    expect(claimed.claimed?.claim?.ownerToken).toBe('tok-a')
    expect(listPendingQueue(items).map((i) => i.content)).toEqual(['second', 'third'])
    expect(listClaimedQueue(items)).toHaveLength(1)

    // Release restores pending at original order — never a tail replacement id.
    const released = releaseClaim(items, claimed.claimed!.id, { ownerToken: 'tok-a' })
    items = released.items
    expect(released.released?.state).toBe('pending')
    expect(released.released?.order).toBe(firstOrder)
    expect(released.released?.id).toBe(claimed.claimed!.id)
    expect(listPendingQueue(items).map((i) => i.content)).toEqual(['first', 'second', 'third'])

    const claimedAgain = claimNextNormal(items, {
      ownerPid: process.pid,
      ownerToken: 'tok-b'
    })
    items = claimedAgain.items
    const completed = completeClaim(items, claimedAgain.claimed!.id, { ownerToken: 'tok-b' })
    expect(completed.completed?.id).toBe(claimedAgain.claimed!.id)
    expect(listPendingQueue(completed.items).map((i) => i.content)).toEqual(['second', 'third'])
  })

  it('does not treat claimed items as user-mutable pending work', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'a' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'b' }).items
    const claim = claimNextNormal(items, {
      ownerPid: process.pid,
      ownerToken: 'owner'
    })
    items = claim.items
    const claimedId = claim.claimed!.id
    const pendingId = listPendingQueue(items)[0].id

    // remove / reorder / clear must leave the claim intact
    expect(removeQueuedMessage(items, claimedId).removed).toBeNull()
    expect(removeQueuedMessage(items, claimedId).items.find((i) => i.id === claimedId)?.state).toBe(
      'claimed'
    )

    items = reorderQueuedMessages(items, [pendingId])
    expect(items.find((i) => i.id === claimedId)?.state).toBe('claimed')
    expect(items.find((i) => i.id === claimedId)?.order).toBe(claim.claimed!.order)

    const cleared = clearPendingQueue(items)
    expect(cleared).toHaveLength(1)
    expect(cleared[0].id).toBe(claimedId)
    expect(cleared[0].state).toBe('claimed')
  })

  it('reorders pending across existing order slots without colliding with claimed order 0', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'claimed-head' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'p1' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'p2' }).items
    const claimed = claimNextNormal(items, {
      ownerPid: process.pid,
      ownerToken: 'owner'
    })
    items = claimed.items
    expect(claimed.claimed?.order).toBe(0)

    const pending = listPendingQueue(items)
    expect(pending.map((i) => i.content)).toEqual(['p1', 'p2'])
    const slotsBefore = pending.map((i) => i.order)
    // Reverse pending order — must reuse slots, not renumber from 0.
    items = reorderQueuedMessages(items, [pending[1].id, pending[0].id])

    expect(items.find((i) => i.id === claimed.claimed!.id)?.order).toBe(0)
    expect(items.find((i) => i.id === claimed.claimed!.id)?.state).toBe('claimed')
    const pendingAfter = listPendingQueue(items)
    expect(pendingAfter.map((i) => i.content)).toEqual(['p2', 'p1'])
    expect(pendingAfter.map((i) => i.order)).toEqual(slotsBefore)

    // Release restores claimed head at order 0 ahead of reordered pending.
    const released = releaseClaim(items, claimed.claimed!.id, { ownerToken: 'owner' })
    expect(listPendingQueue(released.items).map((i) => i.content)).toEqual([
      'claimed-head',
      'p2',
      'p1'
    ])
  })

  it('ownership-checked release/complete require exact token and claim metadata', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'x' }).items
    const claimed = claimNextNormal(items, {
      ownerPid: process.pid,
      ownerToken: 'real-token'
    })
    items = claimed.items

    expect(releaseClaim(items, claimed.claimed!.id, { ownerToken: 'wrong' }).released).toBeNull()
    expect(completeClaim(items, claimed.claimed!.id, { ownerToken: 'wrong' }).completed).toBeNull()

    // Malformed claimed item with no claim metadata cannot pass ownership-checked ops.
    const malformed = items.map((item) =>
      item.id === claimed.claimed!.id ? { ...item, claim: undefined } : item
    )
    expect(releaseClaim(malformed, claimed.claimed!.id, { ownerToken: 'real-token' }).released).toBeNull()
    expect(
      completeClaim(malformed, claimed.claimed!.id, { ownerToken: 'real-token' }).completed
    ).toBeNull()

    // Unchecked (no ownerToken) still works for recovery paths.
    expect(releaseClaim(malformed, claimed.claimed!.id).released?.state).toBe('pending')
  })

  it('never silently demotes recognized claimed state during normalization', () => {
    const raw = [
      {
        id: 'c1',
        threadId: 't1',
        content: 'held',
        enqueuedAt: '2020-01-01T00:00:00.000Z',
        order: 0,
        intent: 'normal',
        state: 'claimed',
        claim: {
          ownerPid: 42,
          ownerToken: 'alive-or-dead',
          claimedAt: '2020-01-01T00:00:01.000Z'
        }
      }
    ]
    const normalized = normalizeQueuedMessages(raw, 't1')
    expect(normalized).toHaveLength(1)
    expect(normalized[0].state).toBe('claimed')
    expect(normalized[0].claim?.ownerToken).toBe('alive-or-dead')
  })

  it('keeps a scheduled origin through a save and load, and drops a malformed one', () => {
    const origin = { kind: 'schedule' as const, jobId: 'job-1', jobName: 'Nightly', occurrenceKey: '2026-01-01T00:00:00.000Z', selection: { instanceId: 'codex', llmProvider: 'codex', model: 'm' } }
    const queued = enqueueMessage([], { threadId: 't1', content: 'run it', source: 'schedule', runId: 'run-1', origin }).items
    const [loaded] = normalizeQueuedMessages(JSON.parse(JSON.stringify(queued)), 't1')
    expect(loaded.origin).toEqual(origin)
    expect(loaded.runId).toBe('run-1')

    const base = { id: 'a', threadId: 't1', content: 'x', enqueuedAt: '2020-01-01T00:00:00.000Z', order: 0, intent: 'normal', state: 'pending' }
    expect(normalizeQueuedMessages([{ ...base, origin: { kind: 'schedule', jobId: 'job-1' } }], 't1')[0].origin).toBeUndefined()
    expect(normalizeQueuedMessages([{ ...base, origin: { kind: 'other', jobId: 'job-1', occurrenceKey: 'k' } }], 't1')[0].origin).toBeUndefined()
    expect(normalizeQueuedMessages([{ ...base, origin: 'schedule' }], 't1')[0].origin).toBeUndefined()
    // A malformed selection is dropped, the origin itself survives.
    expect(normalizeQueuedMessages([{ ...base, origin: { kind: 'schedule', jobId: 'job-1', occurrenceKey: 'k', selection: { model: 4 } } }], 't1')[0].origin)
      .toEqual({ kind: 'schedule', jobId: 'job-1', occurrenceKey: 'k' })
  })

  it('keeps an agent origin with where its words are and its sender\'s title through a save and load, and drops malformed lengths', () => {
    const origin = { kind: 'agent' as const, threadId: 'sender', runId: 'run-s', hops: 2, title: 'Fix flaky test', body: { head: 40, tail: 32 } }
    const queued = enqueueMessage([], { threadId: 't1', content: 'x'.repeat(100), source: 'mcp', origin }).items
    expect(normalizeQueuedMessages(JSON.parse(JSON.stringify(queued)), 't1')[0].origin).toEqual(origin)

    const base = { id: 'a', threadId: 't1', content: 'x', enqueuedAt: '2020-01-01T00:00:00.000Z', order: 0, intent: 'normal', state: 'pending' }
    // Lengths that are not whole numbers of characters are dropped: the message then shows whole, still the agent's.
    for (const body of [{ head: -1, tail: 2 }, { head: 1.5, tail: 2 }, { head: 1 }, 'head', null])
      expect(normalizeQueuedMessages([{ ...base, origin: { kind: 'agent', threadId: 'sender', runId: 'run-s', title: 7, body } }], 't1')[0].origin)
        .toEqual({ kind: 'agent', threadId: 'sender', runId: 'run-s' })

    // A sender on another computer, with what that computer says of a webhook.
    const from = { node: 'nod_far', thread: 'far', run: 'run-f', title: 'Planner', webhookRooted: true as const }
    const elsewhere = enqueueMessage([], { threadId: 't1', content: 'x', source: 'mcp', origin: { kind: 'agent', from, hops: 1 } }).items
    expect(normalizeQueuedMessages(JSON.parse(JSON.stringify(elsewhere)), 't1')[0].origin).toEqual({ kind: 'agent', from, hops: 1 })
  })

  // A bot's message waits in the queue as any agent's does, and runs with the bot it names and that bot's face.
  const sender = { kind: 'agent' as const, threadId: 'bot-chat', runId: 'run-b', hops: 1 }
  const far = { kind: 'agent' as const, from: { node: 'nod_far', thread: 'far-chat', run: 'run-f', title: 'Pip' }, hops: 1 }
  const bot = { id: 'b1', name: 'Alpha' }
  const botRows: Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]> = [
    ['a bot of this computer, with its face', { ...sender, bot: { ...bot, look: { colour: 'teal', accessory: 'crown', eyes: 'heart' } } }, { ...bot, look: { colour: 'teal', accessory: 'crown', eyes: 'heart' } }],
    ['a bot of another computer, with its face', { ...far, bot: { ...bot, look: { colour: 'blue', accessory: 'cap' } } }, { ...bot, look: { colour: 'blue', accessory: 'cap' } }],
    ['a bot stored before its face was kept', { ...sender, bot }, bot],
    ['a face with values this build does not know, or more than a look holds', { ...sender, bot: { ...bot, look: { colour: 'plaid', accessory: 'crown', image: 'C:/Users/x/face.png' } } }, { ...bot, look: { colour: 'coral', accessory: 'crown' } }],
    ['a face that is not a look', { ...sender, bot: { ...bot, look: 'teal' } }, bot],
    ['a bot with no id', { ...sender, bot: { name: 'Alpha' } }, undefined]
  ]
})

describe('ThreadMessageQueue fixed ids and the front of the queue (the continue message of a paused run)', () => {
  const owner = { ownerPid: process.pid, ownerToken: 'drain' }

  it('an item with a fixed id is written once: a second write returns the first unchanged', () => {
    const first = enqueueMessage(enqueueMessage([], { threadId: 't1', content: 'queued' }).items, { threadId: 't1', id: 'resume:run:1', content: 'Continue where you left off.', internal: true, inboxIds: ['row-1'] })
    const again = enqueueMessage(first.items, { threadId: 't1', id: 'resume:run:1', content: 'different', inboxIds: ['row-2'] })
    expect(again.item).toBe(first.item)
    expect(again.items).toBe(first.items)
    expect(again.item).toMatchObject({ id: 'resume:run:1', inboxIds: ['row-1'] })
    expect(again.items).toHaveLength(2)
  })

  it('a front insert is the next pending item, leaves claimed items where they are, and works on an empty queue', () => {
    expect(enqueueMessage([], { threadId: 't1', id: 'solo', content: 'only', atFront: true }).item.order).toBe(0)

    let items = enqueueMessage([], { threadId: 't1', content: 'a' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'b' }).items
    const claimed = claimNextNormal(items, owner)
    items = enqueueMessage(claimed.items, { threadId: 't1', id: 'resume:run:1', content: 'continue', atFront: true, continuationOfRunId: 'run:1' }).items

    expect(listPendingQueue(items).map((item) => item.content)).toEqual(['continue', 'b'])
    // The claimed item keeps its own order value.
    expect(items.find((item) => item.id === claimed.claimed!.id)).toMatchObject({ state: 'claimed', order: claimed.claimed!.order })
    expect(claimNextNormal(items, { ...owner, ownerToken: 'next' }).claimed).toMatchObject({ id: 'resume:run:1', continuationOfRunId: 'run:1' })
  })

  it('keeps the continued run through normalization, and reordering the rest still works with a negative slot', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'a' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'b' }).items
    items = enqueueMessage(items, { threadId: 't1', id: 'resume:run:1', content: 'continue', atFront: true, internal: true, continuationOfRunId: 'run:1' }).items
    const [a, b] = items.filter((item) => !item.internal)

    expect(normalizeQueuedMessages(JSON.parse(JSON.stringify(items)), 't1').find((item) => item.id === 'resume:run:1')).toMatchObject({ continuationOfRunId: 'run:1', order: -1 })
    const reordered = reorderQueuedMessages(items, [b.id, a.id])
    expect(listPendingQueue(reordered).map((item) => item.content)).toEqual(['continue', 'b', 'a'])
  })
})

describe('editing, the queue revision and a promotion bound to a run', () => {
  const agent = { kind: 'agent' as const, threadId: 'sender', runId: 'run-s', hops: 1 }
  const seed = () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'first', mode: 'agent' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'second', mode: 'build', images: [{ data: 'aGk=', mimeType: 'image/png' }] }).items
    return { items, first: items[0], second: items[1] }
  }

  describe('queueRevision', () => {
    it('is stable for the same queue and changes with every change to what a caller can act on', () => {
      const { items, first, second } = seed()
      const revision = queueRevision(items)
      expect(queueRevision(structuredClone(items))).toBe(revision)
      expect(revision).toMatch(/^[0-9a-f]{16}$/)
      const changes: Array<[string, QueuedMessage[]]> = [
        ['an add', enqueueMessage(items, { threadId: 't1', content: 'third' }).items],
        ['an edit of the text', editQueuedMessage(items, first.id, { content: 'first, edited' }).items],
        ['an edit of the mode', editQueuedMessage(items, first.id, { mode: 'build' }).items],
        ['a mode limit', editQueuedMessage(items, first.id, { permissionMode: 'ask' }).items],
        ['an origin', editQueuedMessage(items, first.id, { origin: agent }).items],
        ['a removal', removeQueuedMessage(items, first.id).items],
        ['a reorder', reorderQueuedMessages(items, [second.id, first.id])],
        ['a promotion', promoteQueuedMessageToSteer(items, first.id).items],
        ['a claim', claimNextNormal(items, { ownerPid: process.pid, ownerToken: 'tok' }).items]
      ]
      for (const [name, changed] of changes) expect(queueRevision(changed), name).not.toBe(revision)
      // A claim takes the item out of the pending list, as a removal does: the revision is of what can still be changed.
      expect(queueRevision(claimNextNormal(items, { ownerPid: process.pid, ownerToken: 'tok' }).items)).toBe(queueRevision(removeQueuedMessage(items, first.id).items))
    })

    it('assertQueueRevision refuses a stale revision with both revisions, and accepts none or the current one', () => {
      const { items } = seed()
      expect(() => assertQueueRevision(items, undefined)).not.toThrow()
      expect(() => assertQueueRevision(items, queueRevision(items))).not.toThrow()
      try {
        assertQueueRevision(items, 'deadbeefdeadbeef')
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(QueueConflictError)
        expect(error).toMatchObject({ code: 'revision_mismatch', details: { expectedRevision: 'deadbeefdeadbeef', revision: queueRevision(items) } })
      }
    })
  })

  describe('editQueuedMessage', () => {
    it('changes the text and mode in place: the item keeps its id, place, images and state', () => {
      const { items, second } = seed()
      const result = editQueuedMessage(items, second.id, { content: '  second, edited  ', mode: 'agent' })
      expect(result.item).toMatchObject({ id: second.id, content: 'second, edited', mode: 'agent', order: second.order, state: 'pending', intent: 'normal' })
      expect(result.item.images).toHaveLength(1)
      expect(listPendingQueue(result.items).map((item) => item.id)).toEqual(items.map((item) => item.id))
    })

    it('records who wrote the edited text and the limit it carries, and can drop the run the item owned', () => {
      const { items, first } = seed()
      const owned = { ...first, runId: 'run-queued' }
      const result = editQueuedMessage([owned, items[1]], first.id, { content: 'new words', origin: agent, permissionMode: 'ask', dropRun: true })
      expect(result.item).toMatchObject({ origin: agent, permissionMode: 'ask' })
      expect(result.item.runId).toBeUndefined()
      expect(editQueuedMessage([owned], first.id, { content: 'x' }).item.runId).toBe('run-queued')
    })

    it('ends a Send now when an agent replaces the text, not when a person edits it', () => {
      const { items, first } = seed()
      const sent = markSentNow(items, first.id)
      expect(editQueuedMessage(sent, first.id, { content: 'new words', origin: agent, dropRun: true }).item).not.toHaveProperty('sentNow')
      expect(editQueuedMessage(sent, first.id, { content: 'new words' }).item.sentNow).toBe(true)
    })

    it('a null origin makes the message a person\'s again, keeps the mode limit, and drops the run made for the agent message', () => {
      const { items, first } = seed()
      const agentOwned = editQueuedMessage([{ ...first, runId: 'run-queued' }, items[1]], first.id, { origin: agent, permissionMode: 'ask' }).items
      const result = editQueuedMessage(agentOwned, first.id, { content: 'new words from a person', origin: null, dropRun: true })
      expect(result.item.origin).toBeUndefined()
      expect(result.item).toMatchObject({ content: 'new words from a person', permissionMode: 'ask' })
      expect(result.item.runId).toBeUndefined()
      // Without a null the origin stays.
      expect(editQueuedMessage(agentOwned, first.id, { content: 'x' }).item.origin).toEqual(agent)
    })

    it('refuses an unknown item, a started one, a steering one, an internal one, a workflow command, a notice and empty text', () => {
      const { items, first } = seed()
      expect(() => editQueuedMessage(items, 'nope', { content: 'x' })).toThrow(expect.objectContaining({ code: 'queue_item_not_found' }))
      const claimed = claimNextNormal(items, { ownerPid: process.pid, ownerToken: 'tok' })
      expect(() => editQueuedMessage(claimed.items, first.id, { content: 'x' })).toThrow(/already started/)
      const steering = promoteQueuedMessageToSteer(items, first.id).items
      expect(() => editQueuedMessage(steering, first.id, { content: 'x' })).toThrow(expect.objectContaining({ code: 'item_steering' }))
      const internal = enqueueMessage([], { threadId: 't1', content: 'automatic', internal: true, source: 'wake' })
      expect(() => editQueuedMessage(internal.items, internal.item.id, { content: 'x' })).toThrow(QueueValidationError)
      const workflow = [{ ...first, workflowInvocationId: '123e4567-e89b-42d3-a456-426614174000' }]
      expect(() => editQueuedMessage(workflow, first.id, { content: 'x' })).toThrow(/workflow command/)
      const notice = enqueueMessage([], { threadId: 't1', content: 'result notice', inboxIds: ['inbox-1'] })
      expect(notice.item.internal).toBe(true)
      expect(() => editQueuedMessage(notice.items, notice.item.id, { content: 'x' })).toThrow(/internal/)
      expect(() => editQueuedMessage(items, first.id, { content: '   ' })).toThrow(/content is required/)
      // An item with images may lose its text.
      expect(editQueuedMessage(items, items[1].id, { content: ' ' }).item.content).toBe('')
    })
  })

  describe('normalization keeps what the queue file holds', () => {
    it('keeps origin, mode limit and the run a steering item is bound to, and drops a bound run from any other state', () => {
      const { items, first } = seed()
      const steering = promoteQueuedMessageToSteer(editQueuedMessage(items, first.id, { origin: agent, permissionMode: 'ask' }).items, first.id, { steerRunId: 'run-a' }).item
      expect(steering).toMatchObject({ state: 'steering', intent: 'steer', steerRunId: 'run-a', origin: agent, permissionMode: 'ask' })
      const [loaded] = normalizeQueuedMessages(JSON.parse(JSON.stringify([steering])), 't1')
      expect(loaded).toMatchObject({ steerRunId: 'run-a', origin: agent, permissionMode: 'ask' })
      expect(normalizeQueuedMessages([{ ...steering, state: 'pending', intent: 'normal' }], 't1')[0].steerRunId).toBeUndefined()
    })
  })

  describe('the hold a Stop saves on the queue (#917)', () => {
    it('marks what waits, steering items included, survives the queue file, and goes once the queue goes on', () => {
      const { items, first } = seed()
      const steering = promoteQueuedMessageToSteer(items, first.id, { steerRunId: 'run-a' }).items
      const held = holdQueueAfterStop(steering)
      expect(listPendingQueue(held).map((item) => item.heldAfterStop)).toEqual([true, true])
      // Nothing else changes, so a client's revision still matches.
      expect(queueRevision(held)).toBe(queueRevision(steering))
      const loaded = normalizeQueuedMessages(JSON.parse(JSON.stringify(held)), 't1')
      expect(listPendingQueue(loaded).map((item) => item.heldAfterStop)).toEqual([true, true])
      // A steer the Stop hands back stays held.
      const demoted = demoteSteerItems(loaded, [first.id], { toFront: true }).find((item) => item.id === first.id)
      expect(demoted).toMatchObject({ state: 'pending', heldAfterStop: true })
      const released = releaseStopHold(loaded)
      expect(released.some((item) => 'heldAfterStop' in item)).toBe(false)
      // Unchanged queues are returned as they are.
      expect(holdQueueAfterStop(held)).toBe(held)
      expect(releaseStopHold(steering)).toBe(steering)
    })

    it('marks the message a turn has claimed too, which keeps it as it is given back, and runs what it held last once lifted', () => {
      const { items, first } = seed()
      const { items: claimed } = claimNextNormal(items, { ownerPid: 1, ownerToken: 'tok' })
      const held = holdQueueAfterStop(claimed)
      expect(held.find((item) => item.id === first.id)).toMatchObject({ state: 'claimed', heldAfterStop: true })
      const { released } = releaseClaim(held, first.id, { ownerToken: 'tok' })
      expect(released).toMatchObject({ state: 'pending', heldAfterStop: true })

      const since = enqueueMessage(releaseClaim(held, first.id).items, { threadId: 't1', content: 'since' }).items
      expect(listTurnMessages(since).map((item) => item.content)).toEqual(['since'])
      expect(listTurnMessages(releaseStopHold(since))[0]!.content).toBe('since')
      expect(listTurnMessages(releaseStopHold(since))).toHaveLength(3)
    })

    it('goes on by itself again only with a message the Stop does not hold', () => {
      const { items, first } = seed()
      const failure = { reason: 'The folder is gone.', at: '2026-01-01T00:00:00.000Z', retryable: true }
      const steering = promoteQueuedMessageToSteer(items, first.id, { steerRunId: 'run-1' }).items
      const { items: claimed } = claimNextNormal(items, { ownerPid: 1, ownerToken: 'tok' })
      for (const queue of [items, steering, claimed]) {
        expect(queueGoesOn(queue)).toBe(true)
        expect(queueGoesOn(holdQueueAfterStop(queue))).toBe(false)
        expect(queueGoesOn(releaseStopHold(holdQueueAfterStop(queue)))).toBe(true)
      }
      // A steer with no other message: the live turn reads it, or the next one runs it.
      expect(queueGoesOn(steering.filter((item) => item.id === first.id))).toBe(true)
      expect(queueGoesOn(enqueueMessage(holdQueueAfterStop(items), { threadId: 't1', content: 'since' }).items)).toBe(true)
      expect(queueGoesOn(items, failure)).toBe(false)
      expect(queueGoesOn(items, { ...failure, passed: true })).toBe(true)
      expect(queueGoesOn(items, { ...failure, retryable: false })).toBe(true)
      expect(queueGoesOn(markSentNow(items, first.id), failure)).toBe(true)
      expect(queueGoesOn(items.map((item) => ({ ...item, heldNotice: true as const })))).toBe(false)
      expect(queueGoesOn(items.map((item) => ({ ...item, state: 'uncertain' as const })))).toBe(false)
      expect(queueGoesOn([])).toBe(false)
    })
  })

  describe('promotion and demotion', () => {
    it('binds the promotion to a run and keeps the narrowed mode on the item', () => {
      const { items, first } = seed()
      const promoted = promoteQueuedMessageToSteer(items, first.id, { steerRunId: 'run-a', permissionMode: 'ask' })
      expect(promoted.item).toMatchObject({ intent: 'steer', state: 'steering', steerRunId: 'run-a', permissionMode: 'ask' })
      expect(promoteQueuedMessageToSteer(items, first.id).item.steerRunId).toBeUndefined()
    })

    it('demotes the named items only, clears the bound run, and keeps origin and mode limit', () => {
      const { items, first, second } = seed()
      const edited = editQueuedMessage(items, first.id, { origin: agent, permissionMode: 'ask' }).items
      const both = promoteQueuedMessageToSteer(promoteQueuedMessageToSteer(edited, first.id, { steerRunId: 'run-a' }).items, second.id, { steerRunId: 'run-a' }).items
      const some = demoteSteerItems(both, [first.id])
      expect(some.find((item) => item.id === first.id)).toMatchObject({ intent: 'normal', state: 'pending', origin: agent, permissionMode: 'ask' })
      expect(some.find((item) => item.id === first.id)!.steerRunId).toBeUndefined()
      expect(some.find((item) => item.id === second.id)).toMatchObject({ intent: 'steer', state: 'steering', steerRunId: 'run-a' })
      expect(demoteSteerItems(both).every((item) => item.intent === 'normal' && item.steerRunId === undefined)).toBe(true)
    })

    it('puts steers sent now that the turn never read ahead of the rest, in their order, behind a pause\'s continue message', () => {
      let items = enqueueMessage([], { threadId: 't1', content: 'A' }).items
      items = enqueueMessage(items, { threadId: 't1', content: 'B' }).items
      items = enqueueMessage(items, { threadId: 't1', content: 'C' }).items
      items = enqueueMessage(items, { threadId: 't1', content: 'D' }).items
      const id = (content: string) => items.find((item) => item.content === content)!.id
      items = promoteQueuedMessageToSteer(items, id('C')).items
      items = promoteQueuedMessageToSteer(items, id('D')).items
      const claimed = claimNextNormal(items, { ownerPid: 1, ownerToken: 'tok' })
      expect(claimed.claimed?.content).toBe('A')
      const front = demoteSteerItems(claimed.items, undefined, { toFront: true })
      expect(listPendingQueue(front).map((item) => [item.content, item.state])).toEqual([['C', 'pending'], ['D', 'pending'], ['B', 'pending']])
      // The claimed item keeps its slot; each slot is still used once.
      expect(front.find((item) => item.content === 'A')).toMatchObject({ state: 'claimed', order: claimed.claimed!.order })
      expect(new Set(front.map((item) => item.order)).size).toBe(front.length)
      // Without it they keep their place; with nothing to demote nothing moves.
      expect(listPendingQueue(demoteSteerItems(claimed.items)).map((item) => item.content)).toEqual(['B', 'C', 'D'])
      expect(demoteSteerItems(front, undefined, { toFront: true })).toEqual(front)

      const resume = enqueueMessage(claimed.items, { threadId: 't1', content: 'continue', atFront: true, continuationOfRunId: 'run-p' }).items
      expect(listPendingQueue(demoteSteerItems(resume, undefined, { toFront: true })).map((item) => item.content)).toEqual(['continue', 'C', 'D', 'B'])

      const notice = enqueueMessage(claimed.items, { threadId: 't1', content: 'result', intent: 'steer', inboxIds: ['row-1'], internal: true }).items
      expect(listPendingQueue(demoteSteerItems(notice, undefined, { toFront: true })).map((item) => item.content)).toEqual(['C', 'D', 'result', 'B'])
    })
  })
})

describe('DESIGN.md queue invariants', () => {
  it('listVisibleQueue excludes all internal items and normal claimed items while keeping user-visible states', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'pending-user' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'steering-user', intent: 'steer', steerRunId: 'run-1' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'claimed-steer-user', intent: 'steer', steerRunId: 'run-1' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'uncertain-user', intent: 'steer' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'claimed-normal-user' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'internal-pending', internal: true }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'internal-steer', intent: 'steer', steerRunId: 'run-1', internal: true }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'internal-claimed-steer', intent: 'steer', steerRunId: 'run-1', internal: true }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'internal-uncertain', internal: true }).items
    items = items.map((item) => {
      if (item.content.includes('claimed-')) return { ...item, state: 'claimed' as const, claim: { ownerPid: 1, ownerToken: 'tok', claimedAt: new Date().toISOString() } }
      if (item.content.includes('uncertain-')) return { ...item, state: 'uncertain' as const }
      return item
    })
    expect(listVisibleQueue(items).map((item) => item.content)).toEqual([
      'claimed-steer-user',
      'pending-user',
      'steering-user',
      'uncertain-user'
    ])
  })

  it('a held settle notice is not among the messages that start a turn, wherever it waits', () => {
    const notice = mergeSettleNotice([], {
      starter: 'local',
      threadId: 't1',
      item: { watchId: 'w1', threadId: 't2', runId: 'r1', event: 'ended', status: 'completed', title: 'Other', cut: false },
      text: 'notice', hops: 1, held: true
    }, Object.is).items
    expect(listTurnMessages(notice)).toEqual([])
    const items = enqueueMessage(enqueueMessage(notice, { threadId: 't1', content: 'first' }).items, { threadId: 't1', content: 'second' }).items
    expect(listTurnMessages(items).map((item) => item.content)).toEqual(['first', 'second'])
    expect(claimNextNormal(items, { ownerPid: 1, ownerToken: 'tok' }).claimed?.content).toBe('first')
  })

  it('a message a Stop holds is passed over: what was queued since goes first', () => {
    const held = holdQueueAfterStop(enqueueMessage([], { threadId: 't1', content: 'held' }).items)
    expect(claimNextNormal(held, { ownerPid: 1, ownerToken: 'tok' }).claimed).toBeNull()
    const items = enqueueMessage(held, { threadId: 't1', content: 'since' }).items
    expect(listTurnMessages(items).map((item) => item.content)).toEqual(['since'])
    expect(claimNextNormal(items, { ownerPid: 1, ownerToken: 'tok' }).claimed?.content).toBe('since')
  })

  it('mergeSettleNotice creates and merges internal items hidden from listVisibleQueue', () => {
    const first = mergeSettleNotice([], {
      starter: 'local',
      threadId: 't1',
      item: { watchId: 'w1', threadId: 't2', runId: 'r1', event: 'ended', status: 'completed', title: 'Other', cut: false },
      text: 'first notice',
      hops: 1,
      runId: 'sender-1',
      held: false
    }, Object.is)
    expect(first.item.internal).toBe(true)
    expect(listVisibleQueue(first.items)).toEqual([])
    const second = mergeSettleNotice(first.items, {
      starter: 'local',
      threadId: 't1',
      item: { watchId: 'w2', threadId: 't3', runId: 'r2', event: 'ended', status: 'completed', title: 'Third', cut: false },
      text: 'second notice',
      hops: 1,
      runId: 'sender-2',
      held: false
    }, Object.is)
    expect(second.item.internal).toBe(true)
    expect(second.item.settleNotice).toHaveLength(2)
    // Its turn carries on every run the messages came from.
    expect(second.item.settleRuns).toEqual(['sender-1', 'sender-2'])
    expect(normalizeQueuedMessages(JSON.parse(JSON.stringify(second.items)), 't1')[0]!.settleRuns).toEqual(['sender-1', 'sender-2'])
    expect(listVisibleQueue(second.items)).toEqual([])
  })

  it('consecutive atFront steer-late items stay in FIFO order behind continuations and ahead of ordinary pending items', () => {
    let items = enqueueMessage([], { threadId: 't1', content: 'claimed-0' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'ordinary-1' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'ordinary-2' }).items
    const claimed = claimNextNormal(items, { ownerPid: 1, ownerToken: 'tok' })
    items = enqueueMessage(claimed.items, { threadId: 't1', id: 'resume:r1', content: 'continue', atFront: true, internal: true, continuationOfRunId: 'r1' }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'wait 0', source: 'steer-late', atFront: true, internal: true }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'wait 2', source: 'steer-late', atFront: true, internal: true }).items
    items = enqueueMessage(items, { threadId: 't1', content: 'wait 3', source: 'steer-late', atFront: true, internal: true }).items
    expect(listPendingQueue(items).map((item) => item.content)).toEqual([
      'continue',
      'wait 0',
      'wait 2',
      'wait 3',
      'ordinary-1',
      'ordinary-2'
    ])
    expect(items.find((item) => item.content === 'claimed-0')).toMatchObject({ state: 'claimed', order: claimed.claimed!.order })
    expect(new Set(items.map((item) => item.order)).size).toBe(items.length)
  })
})

describe("agents' messages go ahead of people's", () => {
  type Queue = QueuedMessage[]
  const add = (items: Queue, content: string, input: Partial<Parameters<typeof enqueueMessage>[1]> = {}): Queue => enqueueMessage(items, { threadId: 't1', content, ...input }).items
  /** An agent's message: `Q…` was sent to wait its turn (`queue: true`), any other goes first. */
  const agent = (items: Queue, content: string, input: Partial<Parameters<typeof enqueueMessage>[1]> = {}): Queue => add(items, content, { source: 'mcp', ...(content.startsWith('Q') ? {} : { agentFirst: true }), ...input })
  const people = (...contents: string[]): Queue => contents.reduce((items, content) => add(items, content), [] as Queue)
  const idOf = (items: Queue, content: string): string => items.find((item) => item.content === content)!.id
  const order = (items: Queue): string[] => {
    // Every order below holds for the queue as it is saved, and no two messages share a place by accident of time.
    const saved = normalizeQueuedMessages(JSON.parse(JSON.stringify(items)), 't1')
    return listPendingQueue(saved).map((item) => item.content)
  }
  const move = (items: Queue, ...contents: string[]): Queue => reorderByHand(items, contents.map((content) => idOf(items, content)))
  /** Send now on a message that waits: it goes first. */
  const sendNow = (items: Queue, content: string): Queue =>
    markSentNow(move(items, content, ...listPendingQueue(items).map((item) => item.content).filter((other) => other !== content)), idOf(items, content))
  /** The next turn takes its message. */
  const start = (items: Queue): Queue => claimNextNormal(items, { ownerPid: 1, ownerToken: 'turn' }).items
  /** A steer of the running reply `run-1`, as its send saves it. */
  const steer = (items: Queue, content: string, from: 'person' | 'agent'): Queue =>
    insertQueuedMessage(items, enqueueMessage([], { threadId: 't1', content, intent: 'steer', steerRunId: 'run-1', ...(from === 'agent' ? { agentFirst: true } : {}) }).item).items

  it.each<[string, () => Queue, string[]]>([
    ['one goes ahead of all a person queued', () => agent(people('p1', 'p2'), 'A'), ['A', 'p1', 'p2']],
    ['several keep the order they were sent', () => agent(agent(agent(people('p1', 'p2'), 'A'), 'B'), 'C'), ['A', 'B', 'C', 'p1', 'p2']],
    ['what a person queues later goes behind', () => add(agent(people('p1'), 'A'), 'p2'), ['A', 'p1', 'p2']],
    ['queue: true keeps its place at the back, and holds no later one back', () => agent(add(agent(people('p1'), 'Q'), 'p2'), 'A'), ['A', 'p1', 'Q', 'p2']],
    ['only queue: true messages: they stay in line', () => agent(agent(people('p1'), 'Q1'), 'Q2'), ['p1', 'Q1', 'Q2']],
    ['the continue message of a paused run stays first', () => agent(agent(add(people('p1'), 'continue', { atFront: true, continuationOfRunId: 'r1' }), 'A'), 'B'), ['continue', 'A', 'B', 'p1']],
    ['a pause that comes later still continues first', () => add(agent(people('p1'), 'A'), 'continue', { atFront: true, continuationOfRunId: 'r1' }), ['continue', 'A', 'p1']],
    ["a person's late steer goes behind them, and ahead of the rest", () => add(agent(people('p1'), 'A'), 'late', { source: 'steer-late', atFront: true }), ['A', 'late', 'p1']],
    ["and one goes ahead of a person's late steer", () => agent(add(people('p1'), 'late', { source: 'steer-late', atFront: true }), 'A'), ['A', 'late', 'p1']],
    ['what a person sent with Send now stays first', () => agent(agent(sendNow(people('p1', 'p2'), 'p2'), 'A'), 'B'), ['p2', 'A', 'B', 'p1']],
    ['a turn that starts takes the first', () => agent(start(agent(agent(people('p1'), 'A'), 'B')), 'C'), ['B', 'C', 'p1']]
  ])('%s', (_what, queue, expected) => {
    expect(order(queue())).toEqual(expected)
  })

  it.each<[string, () => Queue, string[]]>([
    ["what a person put ahead of an agent's message stays ahead, and later ones follow that message", () => {
      const items = agent(people('p1', 'p2', 'p3'), 'A')
      return agent(move(items, 'p3', 'A', 'p1', 'p2'), 'B')
    }, ['p3', 'A', 'B', 'p1', 'p2']],
    ['an agent\'s message they moved to the end stays there, and later ones still go first', () => {
      const items = agent(people('p1', 'p2', 'p3'), 'A')
      return agent(move(items, 'p1', 'p2', 'p3', 'A'), 'B')
    }, ['B', 'p1', 'p2', 'p3', 'A']],
    ['two neighbours swapped: the person\'s message was moved up', () => agent(move(agent(people('p1'), 'A'), 'p1', 'A'), 'B'), ['p1', 'A', 'B']],
    ["people's messages they put in another order keep it", () => agent(move(people('p1', 'p2', 'p3'), 'p3', 'p1', 'p2'), 'A'), ['A', 'p3', 'p1', 'p2']]
  ])('moved by hand: %s', (_what, queue, expected) => {
    expect(order(queue())).toEqual(expected)
  })

  it('one a person rewrote is theirs: it keeps its place, and the next agent message goes ahead of it', () => {
    const items = agent(people('p1'), 'A')
    const edited = editQueuedMessage(items, idOf(items, 'A'), { content: 'mine now', origin: null }).items
    expect(order(edited)).toEqual(['mine now', 'p1'])
    expect(order(agent(edited, 'B'))).toEqual(['B', 'mine now', 'p1'])
  })

  it('one that joins a reply goes ahead of the steers that wait for it, and a later steer goes behind them all', () => {
    let items = steer(steer(people('p1'), 's1', 'person'), 's2', 'person')
    items = steer(steer(steer(items, 'A', 'agent'), 'B', 'agent'), 'C', 'agent')
    items = steer(items, 's3', 'person')
    // `p1` is for a turn of its own: its place among the steers of this reply says nothing.
    expect(order(items).filter((content) => content !== 'p1')).toEqual(['A', 'B', 'C', 's1', 's2', 's3'])
    expect(order(items)).toContain('p1')
  })

  it('a steer goes behind an agent\'s message that waits, so the next one that joins is ahead of that steer', () => {
    // `p1` left the queue, so `p2` and `A` have later places than the first one a steer asks for.
    let items = agent(start(start(people('p0', 'p1', 'p2', 'p3'))), 'A')
    items = steer(items, 's1', 'person')
    items = steer(items, 'B', 'agent')
    expect(order(items)).toEqual(['A', 'B', 's1', 'p2', 'p3'])
  })

  it('one that comes after the provider took a steer shows behind that steer', () => {
    let items = steer(people('p1'), 'A', 'agent')
    items = items.map((item) => (item.content === 'A' ? { ...item, state: 'claimed' as const, claim: { ownerPid: 1, ownerToken: 'x', claimedAt: '2026-01-01T00:00:00.000Z' } } : item))
    expect(listVisibleQueue(steer(items, 'B', 'agent')).map((item) => item.content)).toEqual(['A', 'B', 'p1'])
  })

  it('a reply that ends unread hands them back in that order, behind the agents\' messages already first', () => {
    let items = agent(people('p1', 'p2'), 'waits')
    items = steer(steer(items, 's1', 'person'), 'A', 'agent')
    expect(order(demoteSteerItems(items, undefined, { toFront: true }))).toEqual(['waits', 'A', 's1', 'p1', 'p2'])
  })

  it('what a person sent with Send now goes ahead of them all when the turn it was to join cannot start', () => {
    // Only a first message marked so passes one kept for Retry.
    let items = steer(steer(sendNow(agent(people('p1', 'p2'), 'waits'), 'p2'), 's1', 'person'), 'A', 'agent')
    items = markSentNow(items, idOf(items, 's1'))
    expect(order(demoteSteerItems(items, undefined, { toFront: true }))).toEqual(['s1', 'p2', 'waits', 'A', 'p1'])
  })

  it('a steer handed back goes ahead of what a person put first by hand, and leaves that order alone', () => {
    let items = move(agent(people('p1', 'p2'), 'A'), 'p2', 'A', 'p1')
    items = steer(items, 's1', 'person')
    expect(order(demoteSteerItems(items, undefined, { toFront: true }))).toEqual(['s1', 'p2', 'A', 'p1'])
  })

  it('a Stop holds them like the rest, and one sent since is not held back by it', () => {
    const held = holdQueueAfterStop(agent(people('p1'), 'A'))
    const items = agent(held, 'B')
    expect(listTurnMessages(items).map((item) => item.content)).toEqual(['B'])
    expect(order(items)).toEqual(['B', 'A', 'p1'])
    expect(order(releaseStopHold(items))).toEqual(['B', 'A', 'p1'])
  })
})
