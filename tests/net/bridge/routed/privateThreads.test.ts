/**
 * Routed calls from another of the user's computers never reach a private thread (`Thread.localOnly`,
 * issue #672): every call that names one, a stream of it, and a trashed one answer as if it did not exist.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OwnerRoutes } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import { SqliteBridgeAudit } from '../../../../src/mms/net/store/audit'
import { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import { systemClock } from '../../../../src/mms/net/clock'
import { ROUTED_METHODS, isRoutedReply, routedNetMethod, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { newId, type NodeCapability } from '../../../../src/shared/net'
import { cleanup, fixture } from '../hub/fixture'

afterEach(cleanup)

const COMPUTER: NodeCapability[] = ['read', 'chat', 'write', 'settings']

async function owner() {
  const f = await fixture(COMPUTER)
  new OwnerRoutes({
    services: f.mms,
    rpc: f.targetRpc,
    policy: new SqliteNodePolicy(f.targetDb, systemClock),
    audit: new SqliteBridgeAudit(f.targetDb, systemClock),
    track: (work) => work
  }).register()
  await f.connect()
  const call = async (method: string, params: Record<string, unknown>): Promise<RoutedReply> => {
    const reply = await f.caller().rpc(routedNetMethod(method), params, {
      id: newId('rpc'),
      ...(ROUTED_METHODS[method].durable ? { idem: `idem-${newId('rpc')}` } : {}),
      deadlineMs: 20_000
    })
    expect(isRoutedReply(reply)).toBe(true)
    return reply as RoutedReply
  }
  return { f, call }
}

describe('a private thread seen from another computer', () => {
  it('answers every call that names it as an unknown thread', async () => {
    const { f, call } = await owner()
    const shared = f.mms.threads.createThread('Shared', undefined, undefined, { started: true })
    const secret = f.mms.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    expect(await call('threads.get', { threadId: shared.id })).toMatchObject({ ok: true })
    for (const [method, params] of [
      ['threads.get', { threadId: secret.id }],
      ['queue.list', { threadId: secret.id }],
      ['quickActions.list', { threadId: secret.id }],
      ['thread.snapshot', { threadId: secret.id }],
      ['threads.rename', { threadId: secret.id, name: 'Seen' }]
    ] as const) {
      expect(await call(method, params), method).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    }
    expect(f.mms.threads.getThread(secret.id)?.name).toBe('Secret')
    const listed = await call('threads.list', {})
    expect(listed.ok && (listed.result as { threads: Array<{ id: string }> }).threads.map((thread) => thread.id)).toEqual([shared.id])
  }, 60_000)

  it('a personal bot\'s thread answers every call as an unknown thread', async () => {
    const { f, call } = await owner()
    const shared = f.mms.threads.createThread('Shared', undefined, undefined, { started: true })
    const bot = f.mms.threads.ensureExecutionThread('bot:b1', 'Alpha bot', undefined, undefined, { botOwned: true })
    for (const [method, params] of [
      ['threads.get', { threadId: bot.id }],
      ['queue.list', { threadId: bot.id }],
      ['quickActions.list', { threadId: bot.id }],
      ['thread.snapshot', { threadId: bot.id }],
      ['threads.rename', { threadId: bot.id, name: 'Seen' }]
    ] as const) {
      expect(await call(method, params), method).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    }
    expect(f.mms.threads.getThread(bot.id)?.name).toBe('Alpha bot')
    const listed = await call('threads.list', {})
    expect(listed.ok && (listed.result as { threads: Array<{ id: string }> }).threads.map((thread) => thread.id)).toEqual([shared.id])
  }, 60_000)

  it('cannot be created or read in the trash from another computer', async () => {
    const { f, call } = await owner()
    // `localOnly` is not a key of the routed create: the call is malformed before any handler runs.
    await expect(call('threads.create', { name: 'Remote private', localOnly: true })).rejects.toMatchObject({ code: 'bad_request' })
    const secret = f.mms.threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true })
    await f.mms.trashThread(secret.id)
    expect(await call('threads.inventory', { threadId: secret.id })).toMatchObject({ ok: false, error: { code: 'thread_not_found' } })
    expect(f.mms.threads.lifecycleStore.get(secret.id)?.state).toBe('trashed')
  }, 60_000)
})

describe('what another computer hears of a thread it may not see', () => {
  /**
   * Absent, a personal bot's (never shared), private, and below a private one through its lineage only (a subagent
   * written before it carried the flag): each answers the same `not_found`, listed, in the trash or being deleted.
   * Only a thread another computer could see says its delete is under way, or gives its trash record.
   */
  it('answers every one the same, active, in the trash or being deleted', async () => {
    const { f, call } = await owner()
    const { threads } = f.mms
    const root = threads.createThread('Private root', undefined, undefined, { started: true, localOnly: true })
    const make = (kind: string): string => {
      if (kind === 'unshared') return threads.ensureExecutionThread(`bot:${newId('rpc')}`, 'Alpha bot', undefined, undefined, { botOwned: true }).id
      if (kind === 'private') return threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true }).id
      if (kind === 'descendant')
        return threads.createThread('Below the secret', undefined, undefined, { started: true, lineage: { parentThreadId: root.id, rootThreadId: root.id, relationship: 'subagent' } }).id
      return threads.createThread('Shared', undefined, undefined, { started: true }).id
    }
    const into = async (state: string, id: string): Promise<void> => {
      if (state === 'trash') await f.mms.trashThread(id)
      if (state === 'deletion') {
        threads.setThreadArchived(id, true)
        // The purge stops part way, so its record stays as a delete under way.
        const projection = vi.spyOn(threads, 'projectPurgedIndex').mockRejectedValueOnce(new Error('interrupted'))
        try {
          await f.mms.deleteThreadForGood(id, { human: true, discard: true })
          await f.mms.storageCleanup.deletesSettled()
        } finally { projection.mockRestore() }
      }
    }
    const answers = async (id: string) => ({
      get: await call('threads.get', { threadId: id }),
      inventory: await call('threads.inventory', { threadId: id }),
      snapshot: await call('thread.snapshot', { threadId: id })
    })
    const notFound = (id: string) => ({ ok: false, error: { code: 'thread_not_found', message: 'Thread not found', details: { threadId: id } } })

    const absent = 'never-there'
    for (const [method, reply] of Object.entries(await answers(absent))) expect(reply, `absent ${method}`).toEqual(notFound(absent))
    for (const state of ['active', 'trash', 'deletion']) {
      for (const kind of ['unshared', 'private', 'descendant']) {
        const id = make(kind)
        await into(state, id)
        expect(threads.lifecycleStore.get(id)?.state ?? 'active', `${kind} ${state}`).toBe({ active: 'active', trash: 'trashed', deletion: 'purge-started' }[state])
        for (const [method, reply] of Object.entries(await answers(id))) expect(reply, `${kind} ${state} ${method}`).toEqual(notFound(id))
      }
      // The control: a thread another computer sees says what became of it.
      const shared = make('shared')
      await into(state, shared)
      const seen = await answers(shared)
      if (state === 'active') expect(seen.get).toMatchObject({ ok: true })
      else expect(seen.inventory, `shared ${state}`).toMatchObject({ ok: true })
      if (state === 'deletion') expect(seen.get).toMatchObject({ ok: false, error: { details: { deleting: true } } })
    }
  }, 120_000)
})
