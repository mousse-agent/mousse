import { describe, it, expect } from 'vitest'
import { ownerSource } from '../../../src/mms/groups/runtime/owner'
import {
  requestHandlers,
  type RequestRecord,
  type RequestSource,
  type RequestWrite
} from '../../../src/mms/groups/requests'

const groupId = 'a'.repeat(32)
const channelId = 'b'.repeat(32)
const conversationId = 'c'.repeat(32)
const channel = { groupId, channelId }
const asker = { memberId: 'Sam', stay: 'Sam-1' }
const owner = { memberId: 'Ana', stay: 'Ana-1' }
const input = { groupId, requestId: 'question', opId: 'answer' }
const digest = 'd'.repeat(64)
const prompt = {
  digest,
  ability: 'deploy',
  input: [{ label: 'target', value: 'preview' }],
  receivers: [],
  expires: 100,
  as: 'asker' as const
}
const answer = { ...input, digest, yes: true }
const confirmation: RequestRecord['status'] = {
  notice: 'confirm_action',
  approver: asker.stay,
  prompt
}
const mine: RequestRecord['status'] = {
  notice: 'steered_without_right',
  allowed: [owner.stay],
  actionDigest: digest
}

// Local boundary only. The fake records accepted writes so a retry after a dropped reply can
// be checked independently of the service. No server, persistent store or signing keys.
function setup(status: RequestRecord['status'], actor = asker) {
  const row: RequestRecord = {
    ...channel,
    requestId: input.requestId,
    version: 3,
    messageId: 'original',
    botId: 'Scout',
    asker,
    answerReaders: [asker.stay, owner.stay],
    status
  }
  const epoch = new AbortController()
  const records = [row]
  const writes: RequestWrite[] = []
  const source: RequestSource = {
    actor,
    now: () => 99,
    current: async (query) => {
      const prior =
        'opId' in query &&
        writes.find((w) => w.operation.input.opId === query.opId && w.actor.stay === actor.stay)
      return {
        groupId,
        actor,
        records,
        lifetime: epoch.signal,
        revision: 'current',
        receipt: prior ? { actor: prior.actor, operation: prior.operation } : undefined
      }
    },
    commit: async (write) => {
      if (
        write.revision !== 'current' ||
        write.requestVersion !== row.version ||
        epoch.signal.aborted
      )
        return
      writes.push(write)
      return write
    }
  }
  const handlers = requestHandlers(source)
  return {
    row,
    records,
    source,
    epoch,
    writes,
    handlers,
    list: handlers['groups.requests.list'],
    confirm: handlers['groups.requests.confirm']
  }
}

it('looks up a lost confirmation by operation and drops responses from a previous stay', async () => {
  const { source, writes, epoch } = setup(confirmation)
  let stay = asker.stay
  const runtime = ownerSource({
    subscribe: () => () => {},
    isolatedDraft: async () => 'not_found',
    verify: async (profileId, group) => group && group !== groupId ? undefined : {
      profileId, groupId: group, ownerId: 'Sam', epoch: 'login', lifetime: epoch.signal,
      actor: { ...asker, stay }, now: source.now,
      async call(method, input, signal) {
        if (method === 'groups.owner.requests') return source.current(input as typeof answer)
        if (method === 'groups.owner.commit') {
          await source.commit(input as RequestWrite, signal)
          throw new Error('lost')
        }
        throw new Error('unexpected endpoint')
      }
    }
  })
  expect(await runtime.resolve('profile', 'another')).toEqual({})
  const handlers = await runtime.resolve('profile', groupId)
  const confirm = handlers['groups.requests.confirm']!
  await expect(confirm(answer)).rejects.toMatchObject({ code: 'cannot_check' })
  await expect(confirm(answer)).resolves.toEqual({})
  await expect(confirm({ ...answer, yes: false })).rejects.toMatchObject({ code: 'not_available' })
  expect(writes).toHaveLength(1)
  const read = source.current
  source.current = async query => {
    stay = 'Sam-2'
    return read(query)
  }
  await expect(handlers['groups.requests.list']!(channel)).rejects.toMatchObject({ code: 'cannot_check' })
})

// Visibility varies by answer audience, place, membership stay, notice and next actor.
describe('request visibility', () => {
  it('drops a different login even when both can read the same request', async () => {
    const { source, list } = setup({ state: 'working' })
    const current = source.current
    source.current = async (q) => ({ ...(await current(q))!, actor: owner })
    await expect(list(channel)).rejects.toMatchObject({ code: 'cannot_check' })
  })
  it('keeps private rows out of a channel, including when the asker can read both', async () => {
    const { records, row, list } = setup({ notice: 'answered_privately', opens: conversationId })
    records.push({ ...row, requestId: 'private', conversationId, status: { state: 'working' } })
    expect((await list(channel)).requests.map((r) => r.opens)).toEqual([conversationId])
    expect((await list({ ...channel, conversationId })).requests.map((r) => r.requestId)).toEqual([
      'private'
    ])
    row.answerReaders = [owner.stay]
    await expect(list(channel)).resolves.toEqual({ requests: [] })
  })
  it.each<RequestRecord['status']>([
    { notice: 'refused' },
    { notice: 'waiting_for_owner', owner: 'Sam' },
    { notice: 'no_answer' },
    { notice: 'answered_privately', opens: conversationId },
    confirmation
  ])('keeps asker-only notices invisible to another reader %#', async (status) => {
    await expect(setup(status, owner).list(channel)).resolves.toEqual({ requests: [] })
  })
  it('does not expose private draft state or internal source fields', async () => {
    const { row, list } = setup({ notice: 'waiting_for_owner', owner: 'Ana' })
    Object.assign(row, { proposal: 'secret', failure: 'not_found' })
    const view = await list(channel)
    expect(view.requests[0]).toMatchObject({
      owner: 'Ana',
      notice: 'waiting_for_owner',
      can: ['cancel']
    })
    expect(/secret|not_found|Sam-1/.test(JSON.stringify(view))).toBe(false)
  })
  it('drops stale snapshots on revoked access or a disconnected window', async () => {
    for (const window of [true, false]) {
      const { source, list, epoch } = setup({ state: 'working' })
      const connection = new AbortController()
      const current = source.current
      source.current = async (q) => {
        const saved = await current(q)
        if (window) connection.abort()
        else epoch.abort()
        return saved
      }
      await expect(list(channel, connection.signal)).rejects.toMatchObject({ code: 'cannot_check' })
    }
  })
})

// Commands: actor/reader changes, stale revision, expired or changed step, lost response,
// replay with conflicting intent, and a new independent request after steering.
describe('conditional request decisions', () => {
  it('only the original asker can cancel active work, including after rejoining', async () => {
    for (const actor of [owner, { ...asker, stay: 'Sam-2' }]) {
      const { row, handlers, writes } = setup({ state: 'working' }, actor)
      row.answerReaders = [actor.stay]
      await expect(handlers['groups.requests.cancel'](input)).rejects.toMatchObject({
        code: 'not_available'
      })
      expect(writes).toEqual([])
    }
    const { handlers, writes } = setup({ state: 'waiting' })
    await handlers['groups.requests.cancel'](input)
    expect(writes[0].decision.kind).toBe('cancel')
  })
  it('requires the current approver, digest and unexpired step', async () => {
    const { source, confirm, writes, row, list } = setup(confirmation)
    expect((await list(channel)).requests[0].confirm).toEqual(prompt)
    await expect(confirm({ ...answer, digest: 'e'.repeat(64) })).rejects.toMatchObject({
      code: 'stale_revision'
    })
    source.now = () => 100
    await expect(confirm(answer)).rejects.toMatchObject({ code: 'not_available' })
    await expect(list(channel)).resolves.toEqual({ requests: [] })
    source.now = () => 99
    row.answerReaders = [owner.stay]
    await expect(confirm(answer)).rejects.toMatchObject({ code: 'not_available' })
    await expect(setup(confirmation, owner).confirm(answer)).rejects.toMatchObject({
      code: 'not_available'
    })
    expect(writes).toEqual([])
  })
  it('shows only the signed passing step and records an explicit no', async () => {
    const pass = {
      ...prompt,
      toBotId: 'Leo',
      receivers: [{ memberId: 'Ana', name: 'Ana', why: 'group_owner' as const }]
    }
    const { list, confirm, writes } = setup({
      notice: 'confirm_passing_on',
      approver: asker.stay,
      prompt: pass
    })
    expect((await list(channel)).requests[0].confirm).toEqual(pass)
    await confirm({ ...answer, yes: false })
    expect(writes[0].decision).toMatchObject({ kind: 'confirm', digest, yes: false, expires: 100 })
  })
  it('lets only the named resource owner answer their own card', async () => {
    const status: RequestRecord['status'] = {
      notice: 'confirm_action',
      approver: owner.stay,
      prompt: { ...prompt, as: 'resource_owner' }
    }
    await expect(setup(status).confirm(answer)).rejects.toMatchObject({ code: 'not_available' })
    const { writes, confirm } = setup(status, owner)
    await confirm(answer)
    expect(writes[0]).toMatchObject({ actor: owner, decision: { as: 'resource_owner', yes: true } })
  })
  it('does not accept a changed request during commit or a wrong receipt', async () => {
    const { source, row, writes, confirm } = setup(confirmation)
    const commit = source.commit
    source.commit = (write, signal) => {
      row.version++
      return commit(write, signal)
    }
    await expect(confirm(answer)).rejects.toMatchObject({ code: 'stale_revision' })
    expect(writes).toEqual([])
    source.commit = async (write) => ({ ...write, actor: owner })
    await expect(confirm(answer)).rejects.toMatchObject({ code: 'cannot_check' })
  })
  it('recovers by operation identity after the row disappears, without changing yes to no', async () => {
    const { source, records, confirm, writes } = setup(confirmation)
    const commit = source.commit
    source.commit = async (write, signal) => {
      await commit(write, signal)
      throw new Error('private text')
    }
    await expect(confirm(answer)).rejects.toMatchObject({
      code: 'cannot_check',
      message: 'Group request unavailable'
    })
    records.length = 0
    const restarted = requestHandlers(source)
    await expect(restarted['groups.requests.confirm'](answer)).resolves.toEqual({})
    await expect(
      restarted['groups.requests.confirm']({ ...answer, yes: false })
    ).rejects.toMatchObject({ code: 'not_available' })
    await expect(restarted['groups.requests.cancel'](input)).rejects.toMatchObject({
      code: 'not_available'
    })
    expect(writes).toHaveLength(1)
  })
  it('starts only the authorized exact action under a fresh identity', async () => {
    await expect(setup(mine).handlers['groups.requests.mine'](input)).rejects.toMatchObject({
      code: 'not_available'
    })
    const { handlers, writes } = setup(mine, owner)
    await handlers['groups.requests.mine'](input)
    expect(writes[0].actor).toEqual(owner)
    expect(writes[0].decision).toEqual({
      kind: 'mine',
      actionDigest: digest,
      newRequestId: input.opId
    })
  })
})
