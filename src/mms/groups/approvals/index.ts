import { randomUUID } from 'node:crypto'
import type { ApprovalCard, GroupPermissionCalls } from '../../../shared/groupPermissions'
import { emptyAnswer, prepareAnswer, visible, type Answer } from './answer'
import {
  card, consentDigest, DAY, digest, fail, OwnerStream,
  type ApprovalPorts, type Delivery, type DraftContext, type OwnerRecord, type Selection
} from './ownerStream'

export type { ApprovalPorts, Delivery, DraftContext, OwnerRecord } from './ownerStream'

type Input<M extends keyof GroupPermissionCalls> = GroupPermissionCalls[M][0]
type Decide = Input<'groups.approvals.decide'>
type Revise = Input<'groups.approvals.revise'>
type End = Input<'groups.approvals.end'>
type Change = NonNullable<ApprovalCard['changed']>[number]

function changes(before: DraftContext, after: DraftContext, once: boolean): Change[] {
  const result: Change[] = []
  // A subset alone cannot prove a departure. A restored or late snapshot from
  // before someone joined is a subset too. Versions are local to a place.
  if (before.conversationId === after.conversationId) {
    if (after.audience.version < before.audience.version || after.lastAddition < before.lastAddition) fail()
    if (after.audience.version === before.audience.version &&
      (after.stays.length !== before.stays.length || after.stays.some(stay => !before.stays.includes(stay)))) fail()
  }
  if (before.questionVersion !== after.questionVersion || before.question !== after.question) result.push('question')
  if (before.rightsVersion !== after.rightsVersion || before.canToday !== after.canToday) result.push('rights')
  if (before.sourceVersion !== after.sourceVersion || before.release !== after.release) result.push('source')
  if (before.conversationId !== after.conversationId || before.lastAddition !== after.lastAddition ||
    digest(before.audience.bots) !== digest(after.audience.bots) ||
    before.audience.laterReadEarlier !== after.audience.laterReadEarlier ||
    before.audience.everyone !== after.audience.everyone ||
    after.stays.some((stay, i) => before.audience.readers[before.stays.indexOf(stay)]?.memberId !== after.audience.readers[i].memberId) ||
    (!(once && after.stays.length < before.stays.length) && before.audience.version !== after.audience.version) ||
    (!once && before.stays.length !== after.stays.length)) result.push('readers')
  return result
}

function sameRequest(a: DraftContext, b: DraftContext): boolean {
  return a.requestId === b.requestId && a.ownerId === b.ownerId && a.groupId === b.groupId &&
    a.channelId === b.channelId && a.botId === b.botId && a.messageId === b.messageId &&
    a.askerId === b.askerId && a.started === b.started &&
    a.stays[a.audience.readers.findIndex(r => r.memberId === a.askerId)] ===
      b.stays[b.audience.readers.findIndex(r => r.memberId === b.askerId)]
}

function proposal(context: DraftContext, answer: Answer) {
  return {
    context, answer, approvalId: randomUUID(),
    state: answer.nothing ? 'nothing' as const : 'open' as const
  }
}

/** Only bind methods on the local human GUI after the owner and all ports are verified. */
export class GroupApprovals {
  private readonly stream: OwnerStream

  constructor(private readonly ports: ApprovalPorts) {
    this.stream = new OwnerStream(ports)
  }

  readonly methods = {
    'groups.approvals.list': (_input: Input<'groups.approvals.list'>) => this.list(),
    'groups.approvals.decide': (input: Decide) => this.decide(input),
    'groups.approvals.revise': (input: Revise) => this.revise(input),
    'groups.approvals.end': (input: End) => this.end(input)
  }

  private async current(id: string, selection: Selection, repeat?: string): Promise<DraftContext | undefined> {
    const c = structuredClone(await this.ports.current(id, structuredClone(selection), repeat))
    if (c === 'hold') fail()
    if (c === 'denied') return
    const { audience, stays } = c
    const readers = new Set(audience.readers.map(r => r.memberId))
    if (!id || c.requestId !== id || !c.ownerId || c.ownerId !== this.ports.ownerId ||
      !Number.isSafeInteger(c.started) || c.started > this.stream.time() ||
      !c.questionVersion || !c.rightsVersion || !c.sourceVersion || !visible(c.question) ||
      audience.unconfirmed || !Number.isSafeInteger(audience.version) || !Number.isSafeInteger(c.lastAddition) ||
      c.lastAddition < 0 || c.lastAddition > audience.version || audience.readers.length !== stays.length ||
      readers.size !== stays.length || new Set(stays).size !== stays.length || stays.some(s => !s) ||
      !readers.has(c.askerId) || !readers.has(c.ownerId) || !audience.bots.some(b => b.botId === c.botId) ||
      !['approval', 'owner_only', 'others_source'].includes(c.release)) fail()
    if (c.release === 'owner_only' && (!c.conversationId || audience.everyone ||
      audience.laterReadEarlier || readers.size !== 1 || audience.bots.length !== 1)) fail()
    return c
  }

  private async draft(c: DraftContext, selection: Selection): Promise<Answer> {
    if (c.release === 'others_source') return emptyAnswer('others_source')
    try {
      const result = await this.ports.isolatedDraft(structuredClone(c), structuredClone(selection))
      return result === 'not_found' ? emptyAnswer(result) : await prepareAnswer(result.text, result.files)
    } catch {
      return emptyAnswer('failed')
    }
  }

  /** Internal only. The requester gets status(), never a draft or a card. */
  async propose(requestId: string): Promise<ApprovalCard> {
    const existing = (await this.stream.read()).find(row => row.context.requestId === requestId)
    if (existing) return card(await this.refresh(existing))
    const c = await this.current(requestId, {}) ?? fail('approval_void')
    if (this.stream.time() >= c.started + DAY) fail('expired')
    const answer = await this.draft(c, {})
    const row = await this.stream.write({
      ...proposal(c, answer), at: c.started, revision: 0, operations: [], selection: {}
    })
    if (c.release === 'owner_only' && row.state === 'open') return card(await this.queue(row))
    return card(await this.refresh(row))
  }

  async list(): Promise<GroupPermissionCalls['groups.approvals.list'][1]> {
    const cards: ApprovalCard[] = []
    for (const row of await this.stream.read()) {
      const current = await this.refresh(row)
      if (['open', 'nothing', 'sending', 'today'].includes(current.state) && current.context.release !== 'owner_only') {
        cards.push(card(current))
      }
    }
    return { cards, agreements: await this.ports.agreements() }
  }

  async status(requestId: string) {
    const row = (await this.stream.read()).find(r => r.context.requestId === requestId)
    if (row?.sentAs) return 'done'
    if (row && (row.state === 'rejected' || this.stream.time(row) >= row.context.started + DAY)) return 'no_answer'
    return 'waiting_for_owner'
  }

  private async operation(action: string, input: Decide | Revise | End) {
    const rows = await this.stream.read()
    const intent = digest({ action, input })
    if (typeof input.opId !== 'string' || !input.opId.trim()) fail('stale_revision')
    for (const row of rows) {
      const op = row.operations.find(o => o.id === input.opId)
      if (op) {
        if (op.intent !== intent) fail('id_conflict')
        return { row, retry: true, operations: row.operations }
      }
    }
    const row = rows.find(r => r.approvalId === input.approvalId) ?? fail('approval_void')
    if (action !== 'end' && (!('digest' in input) || card(row).digest !== input.digest)) fail('approval_void')
    return { row, retry: false, operations: [...row.operations, { id: input.opId, intent }] }
  }

  async decide(input: Decide): Promise<ApprovalCard> {
    input = structuredClone(input)
    const { row, retry, operations } = await this.operation('decide', input)
    if (retry) {
      if (row.approvalId !== input.approvalId) fail('approval_void')
      return card(await this.refresh(row.pending?.repeat ? row : await this.deliver(row)))
    }
    if (row.state !== 'open' && row.state !== 'nothing') fail('approval_void')
    if (this.stream.time(row) >= row.context.started + DAY) fail('expired')
    if (input.decision === 'reject') return card(await this.stream.write({ ...row, operations, state: 'rejected' }))
    if (row.state !== 'open' || !['once', 'today'].includes(input.decision)) fail('approval_void')
    const refreshed = await this.refresh(row, input.decision === 'once')
    if (refreshed.approvalId !== input.approvalId || refreshed.state !== 'open') fail('approval_void')
    return card(await this.queue({ ...row, operations }, input.decision === 'today'))
  }

  async revise(input: Revise): Promise<ApprovalCard> {
    input = structuredClone(input)
    const { row, retry, operations } = await this.operation('revise', input)
    if (retry) return card(row)
    if (row.state !== 'open' && !(row.answer.nothing === 'others_source' && row.state === 'nothing' && input.withoutOthersSource)) fail('approval_void')
    if (this.stream.time(row) >= row.context.started + DAY) fail('expired')
    const selection = { ...row.selection }
    if (input.memberIds) selection.memberIds = input.memberIds
    if (input.withoutOthersSource) selection.withoutOthersSource = true
    const c = await this.current(row.context.requestId, selection) ?? fail('approval_void')
    if (!sameRequest(row.context, c) || c.stays.some((stay, index) =>
      row.context.audience.readers[row.context.stays.indexOf(stay)]?.memberId !== c.audience.readers[index].memberId))
      fail('approval_void')
    if (input.memberIds) {
      const selected = new Set(input.memberIds)
      if (!c.conversationId || c.audience.everyone || c.audience.laterReadEarlier ||
        selected.size !== input.memberIds.length || selected.size >= row.context.stays.length ||
        selected.size !== c.stays.length || c.audience.readers.some(reader => !selected.has(reader.memberId)) ||
        c.audience.bots.some(bot => !row.context.audience.bots.some(previous => previous.botId === bot.botId)))
        fail('approval_void')
    }
    const changed = changes(row.context, c, false)
    if (!input.withoutOthersSource && changed.some(change => change !== 'readers')) fail('approval_void')
    const answer = input.withoutOthersSource ? await this.draft(c, selection) : row.answer
    if (input.text !== undefined) {
      if (answer.nothing || !visible(input.text) || [...input.text].length > 4000 || (!input.text.trim() && !answer.files.length)) fail('approval_void')
      answer.text = input.text
      changed.push('text')
    }
    return card(await this.stream.write({ ...row, operations, ...proposal(c, answer), changed, selection }))
  }

  private async refresh(row: OwnerRecord, once = false): Promise<OwnerRecord> {
    if (!['open', 'nothing', 'today', 'sending'].includes(row.state)) return row
    // The first send needs its receipt before we can say whether it went out.
    // A repeat cannot extend the original grant or change its first receipt.
    if (row.state === 'sending' && !once) return row
    const expired = this.stream.time(row) >= Math.min(row.context.started + DAY, row.until ?? Infinity)
    const c = expired ? undefined : await this.current(row.context.requestId, row.selection)
    // End authorization immediately. Keep an uncertain repeat for receipt lookup only.
    const ended = { ...row, pending: row.pending?.repeat ? row.pending : undefined,
      state: row.sentAs ? 'ended' as const : 'void' as const }
    if (!c || !sameRequest(row.context, c)) return this.stream.write(ended)
    const changed = changes(row.context, c, once && !row.until)
    if (!changed.length) return row
    if (row.sentAs) return this.stream.write(ended)
    // A new question or source needs a new draft. Never feed previously reviewed
    // bytes into another model, or run a model as part of sending a queued OK.
    const answer = changed.some(change => change !== 'readers')
      ? row.pending ? emptyAnswer('failed') : await this.draft(c, row.selection)
      : row.answer
    return this.stream.write({ ...ended, ...proposal(c, answer), changed, issued: undefined, until: undefined, consent: undefined })
  }

  private async queue(row: OwnerRecord, today = false) {
    const issued = this.stream.time(row)
    if (issued >= row.context.started + DAY) fail('expired')
    if (today && !row.context.canToday) fail('approval_void')
    const until = today ? Math.min(new Date(issued).setHours(24, 0, 0, 0), issued + DAY, row.context.started + DAY) : undefined
    const approved = { ...row, issued, until }
    const next = await this.stream.write({
      ...approved, state: 'sending', consent: consentDigest(approved), pending: { id: randomUUID() }
    })
    return this.deliver(next)
  }

  private async deliver(row: OwnerRecord): Promise<OwnerRecord> {
    if (!row.pending) return row
    const { id, repeat } = row.pending
    if (repeat && row.state === 'today' && this.stream.time(row) >= (row.until ?? fail())) {
      row = await this.refresh(row)
    }
    let receipt = await this.ports.lookup(id)
    if (receipt === 'unknown') fail()
    if (receipt === 'absent') {
      const current = await this.refresh(row, true)
      if (!current.pending) return current
      if (current.state === 'ended') return this.stream.write({ ...current, pending: undefined })
      const context = await this.current(row.context.requestId, row.selection, repeat)
      if (!context && repeat) {
        await this.stream.write({ ...row, pending: undefined })
        fail('approval_void')
      }
      if (!context || !sameRequest(row.context, context) || changes(row.context, context, !row.until).length) fail()
      const expires = row.until ?? row.context.started + DAY
      if (this.stream.time(row) >= expires) fail('expired')
      const delivery: Delivery = {
        id, repeat, revision: row.revision, context, digest: card(row).digest, issued: row.issued ?? fail(), expires,
        text: row.answer.text, files: row.answer.files.map(f => ({ name: f.name, bytes: Buffer.from(f.base64, 'base64') })),
        mark: { ...(context.release === 'approval' && { okBy: context.ownerId }), ...(repeat && { earlierTo: row.context.question }) }
      }
      const result = await this.ports.publish(delivery).catch(() => fail())
      if (result === 'stale') fail()
      receipt = result
    }
    const sentAs = receipt.sentAs
    if (typeof sentAs !== 'string' || !sentAs) fail()
    const repeatId = repeat && digest(['repeat', repeat])
    const ended = row.state === 'ended' || (row.until !== undefined && this.stream.time(row) >= row.until)
    return this.stream.write({
      ...row, pending: undefined, sentAs: row.sentAs ?? sentAs, state: ended ? 'ended' : row.until ? 'today' : 'sent',
      operations: row.operations.map(op => op.id === repeatId ? { ...op, repeatSentAs: sentAs } : op)
    })
  }

  /** A repeat takes no new words, files or destination. The new signed request
   * must independently qualify for this exact place before it enters the outbox. */
  async repeat(approvalId: string, requestId: string): Promise<void> {
    const rows = await this.stream.read()
    const original = rows.find(r => r.approvalId === approvalId) ?? fail('approval_void')
    if (!requestId || rows.some(r => r.context.requestId === requestId)) fail('approval_void')
    const id = digest(['repeat', requestId])
    const intent = digest([approvalId, requestId])
    const previous = rows.flatMap(r => r.operations).find(op => op.id === id)
    if (previous) {
      if (previous.intent !== intent) fail('id_conflict')
      const result = original.pending?.repeat === requestId ? await this.deliver(original) : original
      if (!result.operations.find(op => op.id === id)?.repeatSentAs) fail('approval_void')
      return
    }
    const row = await this.refresh(original)
    if (row.state !== 'today' || !row.until || !row.sentAs || !row.context.canToday) fail('approval_void')
    if (row.pending) fail()
    const c = await this.current(row.context.requestId, row.selection, requestId)
    if (!c || !sameRequest(row.context, c) || changes(row.context, c, false).length) fail('approval_void')
    const next = await this.stream.write({
      ...row, pending: { id: randomUUID(), repeat: requestId }, operations: [...row.operations, { id, intent }]
    })
    const result = await this.deliver(next)
    if (!result.operations.find(op => op.id === id)?.repeatSentAs) fail('approval_void')
  }

  async recover(): Promise<void> {
    let held = false
    for (const row of await this.stream.read()) {
      try {
        if (row.state === 'open' && row.context.release === 'owner_only') await this.queue(row)
        else await this.refresh(await this.deliver(row))
      } catch {
        // A disconnected Group must not strand an independent receipt in another.
        held = true
      }
    }
    if (held) fail()
  }

  async end(input: End): Promise<ApprovalCard> {
    const { row, retry, operations } = await this.operation('end', structuredClone(input))
    if (retry) return card(row)
    if (row.state !== 'today') fail('approval_void')
    return card(await this.stream.write({ ...row, operations, state: 'ended' }))
  }
}
