/**
 * A write whose computer stopped while it ran (recorded as running, then `uncertain` at the next start) is not told
 * "outcome unknown" for good on every retry under its key: a method that can find what the first run did by the
 * request's own id (`RpcMethod.recover`) answers with it, or runs again when it did nothing. A method without it keeps
 * answering `outcome_uncertain`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { systemClock } from '../../../src/mms/net/clock'
import type { IdentityService } from '../../../src/mms/net/contracts'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { SqliteExecutionLedger } from '../../../src/mms/net/store/executions'
import { DurableRpcDispatcher, RpcRefusal } from '../../../src/mms/net/sync/rpcDispatcher'
import { newId, type NodeDelegation, type Roster } from '../../../src/shared/net'
import { makeTempDir } from '../harness/tmp'

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close()
})

/**
 * A computer whose `test.send` saves a message by its `clientRequestId` (once), on a database that outlives the
 * dispatcher, so a test can stop it mid-call and start it again.
 */
function computer() {
  const dir = makeTempDir('recover-uncertain-').path
  const node = newId('node'),
    user = newId('user'),
    delegation = { subject: node, keyEpoch: 1, issuedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, caps: ['write'] } as unknown as NodeDelegation
  const identity = {
    self: () => ({ user, node: newId('node') }),
    pinnedRootKey: () => 'root',
    roster: () => ({ nodes: [delegation], revoked: [] }) as unknown as Roster,
    rosterState: () => 'ok',
    verifySigned: (signed: unknown) => signed
  } as unknown as IdentityService
  /** The chat, kept across restarts: message id by request id. */
  const saved = new Map<string, string>()
  let runs = 0
  const start = (options: { stopAfterSave?: boolean; stopBeforeSave?: boolean; recover?: boolean; refuse?: boolean; gives?: boolean } = {}) => {
    const db = new NetDatabase({ profileDir: dir })
    let closed = false
    const crash = () => {
      if (closed) return
      closed = true
      db.close()
    }
    closers.push(crash)
    const executions = new SqliteExecutionLedger(db)
    // What a computer does as it starts: whatever ran when it stopped is now of unknown outcome.
    executions.recoverAfterRestart(Date.now())
    const rpc = new DurableRpcDispatcher({ db, executions, identity, clock: systemClock })
    let stop!: () => void
    const stopped = new Promise<never>((_resolve, reject) => (stop = () => reject(new Error('stopped'))))
    rpc.register({
      method: 'test.send',
      capability: 'write',
      mutating: true,
      // As `people.place` is: it never stops half way, and says what came of it.
      ...(options.gives ? { finishesOnCancel: true, answersOwnCut: () => true } : {}),
      handle: async (params) => {
        runs += 1
        const { clientRequestId } = params as { clientRequestId: string }
        if (options.refuse) throw new RpcRefusal('conflict', 'model_unavailable')
        if (options.stopBeforeSave) return stopped
        if (options.gives) computed.giving()
        if (!saved.has(clientRequestId)) saved.set(clientRequestId, `m${saved.size + 1}`)
        // The computer stops after the message is saved, before the call is answered or recorded as done.
        if (options.stopAfterSave) return stopped
        return { message: saved.get(clientRequestId) }
      },
      ...(options.recover === false
        ? {}
        : {
            recover: async (params: unknown) => {
              const id = saved.get((params as { clientRequestId: string }).clientRequestId)
              return id ? { message: id } : undefined
            }
          })
    })
    const call = (idem: string, clientRequestId: string) =>
      rpc.dispatch('test.send', { clientRequestId }, idem, {
        id: newId('rpc'),
        caller: { node, user, delegation },
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 60_000,
        progress() {}
      })
    const stateOf = (idem: string) => executions.find({ scope: node, target: 'test.send', trigger: idem })?.state
    return { call, stateOf, crash, stop, handOver: () => rpc.handOver(node), newGrant: () => db.database.exec('DELETE FROM net_rpc_aliases') }
  }
  const computed = { start, saved, runs: () => runs, giving: (): void => undefined }
  return computed
}

describe('a retry of a send whose computer stopped while it ran', () => {
  it('gets the message the first run saved, once, under the same key', async () => {
    const c = computer()
    const before = c.start({ stopAfterSave: true })
    void before.call('req-1', 'req-1').catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))
    expect(before.stateOf('req-1')).toBe('running')
    before.crash()

    const after = c.start()
    expect(after.stateOf('req-1')).toBe('uncertain')
    await expect(after.call('req-1', 'req-1')).resolves.toEqual({ message: 'm1' })
    await expect(after.call('req-1', 'req-1')).resolves.toEqual({ message: 'm1' })
    expect([...c.saved.values()]).toEqual(['m1'])
    expect(c.runs()).toBe(1)
  })

  it('runs again when the first run saved nothing', async () => {
    const c = computer()
    const before = c.start({ stopBeforeSave: true })
    void before.call('req-2', 'req-2').catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))
    before.crash()

    const recovering = c.start({ stopAfterSave: true })
    void recovering.call('req-2', 'req-2').catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))
    expect(recovering.stateOf('req-2')).toBe('running')
    recovering.crash()

    const after = c.start()
    await expect(after.call('req-2', 'req-2')).resolves.toEqual({ message: 'm1' })
    expect(after.stateOf('req-2')).toBe('completed')
    after.crash()
    c.saved.clear()
    await expect(c.start().call('req-2', 'req-2')).resolves.toEqual({ message: 'm1' })
    expect(c.runs()).toBe(2)
  })

  it('stays unknown for a method that cannot tell what its first run did', async () => {
    const c = computer()
    const before = c.start({ stopAfterSave: true, recover: false })
    void before.call('req-3', 'req-3').catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))
    before.crash()

    const after = c.start({ recover: false })
    await expect(after.call('req-3', 'req-3')).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(c.runs()).toBe(1)
  })

  it('is told nothing once the device is somebody else’s, over a restart too, and nothing runs twice', async () => {
    const c = computer()
    const first = c.start()
    await first.call('done', 'done')
    first.crash()
    const before = c.start({ stopAfterSave: true })
    void before.call('cut', 'cut').catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))
    before.crash()

    const given = c.start()
    given.handOver()
    given.crash()
    const after = c.start()
    // A new grant of the pairing forgets which requests it made (`EnginePeerStore.updateReleasing`), not that they were made.
    after.newGrant()
    for (const key of ['done', 'cut']) await expect(after.call(key, key), key).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(c.runs()).toBe(2)
    // What the next person asks is theirs.
    await expect(after.call('new', 'new')).resolves.toEqual({ message: 'm3' })
    await expect(after.call('new', 'new')).resolves.toEqual({ message: 'm3' })
  })

  it('is told nothing of one that was still running when this computer stopped after the handover, nor why one was refused', async () => {
    const c = computer()
    const refusing = c.start({ refuse: true })
    await expect(refusing.call('no', 'no')).rejects.toMatchObject({ code: 'conflict', details: { reason: 'model_unavailable' } })
    refusing.crash()
    const before = c.start({ stopAfterSave: true })
    void before.call('cut', 'cut').catch(() => undefined)
    await new Promise((resolve) => setImmediate(resolve))
    before.handOver()
    // An older build recovers whatever is `uncertain`: it finds nothing that is.
    expect([before.stateOf('no'), before.stateOf('cut')]).toEqual(['completed', 'completed'])
    before.crash()

    const after = c.start()
    for (const key of ['no', 'cut']) await expect(after.call(key, key), key).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(c.runs()).toBe(2)
  })

  it('answers the call that gave the device away itself, and only that one', async () => {
    const c = computer()
    const { call, handOver } = c.start({ gives: true })
    c.giving = handOver
    await expect(call('mine', 'mine')).resolves.toEqual({ message: 'm1' })
    await expect(call('mine', 'mine')).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(c.runs()).toBe(1)
  })

  it('is told nothing of one that still ran when the device went to somebody else', async () => {
    const c = computer()
    const { call, handOver, stop } = c.start({ stopAfterSave: true })
    const running = call('cut', 'cut')
    await new Promise((resolve) => setImmediate(resolve))
    handOver()
    stop()
    await expect(running).rejects.toMatchObject({ code: 'outcome_uncertain' })
    await expect(call('cut', 'cut')).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(c.runs()).toBe(1)
  })
})
