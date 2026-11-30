import { afterEach, describe, expect, it } from 'vitest'
import { systemClock } from '../../../src/mms/net/clock'
import type { IdentityService } from '../../../src/mms/net/contracts'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { SqliteExecutionLedger } from '../../../src/mms/net/store/executions'
import { DurableRpcDispatcher } from '../../../src/mms/net/sync/rpcDispatcher'
import { newId, type NodeDelegation, type Roster } from '../../../src/shared/net'
import { makeTempDir } from '../harness/tmp'

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close()
})

/** A dispatcher with two writes whose handler waits for `release`, one of them marked `finishesOnCancel`. */
function fixture() {
  const db = new NetDatabase({ profileDir: makeTempDir('cancelled-handler-').path })
  closers.push(() => db.close())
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
  const executions = new SqliteExecutionLedger(db)
  const rpc = new DurableRpcDispatcher({ db, executions, identity, clock: systemClock })
  let release!: () => void
  let handled = 0
  const handle = async () => {
    handled += 1
    await new Promise<void>((resolve) => (release = resolve))
    return { held: handled }
  }
  rpc.register({ method: 'test.plain', capability: 'write', mutating: true, handle })
  rpc.register({ method: 'test.finishes', capability: 'write', mutating: true, finishesOnCancel: true, handle })
  const call = (method: string, idem: string, signal = new AbortController().signal) =>
    rpc.dispatch(method, {}, idem, {
      id: newId('rpc'),
      caller: { node, user, delegation },
      signal,
      deadlineAt: Date.now() + 60_000,
      progress() {}
    })
  const state = (method: string, idem: string) => executions.find({ scope: node, target: method, trigger: idem })?.state
  return { call, state, release: () => release(), handled: () => handled }
}

/** A call whose caller leaves (its link closes) while the handler runs; the handler then returns. */
async function leftWhileRunning(f: ReturnType<typeof fixture>, method: string, idem: string) {
  const left = new AbortController()
  const running = f.call(method, idem, left.signal).then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
  await new Promise((resolve) => setImmediate(resolve))
  left.abort()
  f.release()
  return running
}

describe('a write whose caller leaves while it runs', () => {
  it('is uncertain when its handler may stop half way', async () => {
    const f = fixture()
    expect(await leftWhileRunning(f, 'test.plain', 'k1')).toMatchObject({ error: { code: 'outcome_uncertain' } })
    expect(f.state('test.plain', 'k1')).toBe('uncertain')
    await expect(f.call('test.plain', 'k1')).rejects.toMatchObject({ code: 'outcome_uncertain' })
  })

  it('is done, and a retry under the same key gets its result, when its handler never stops for a cancel', async () => {
    const f = fixture()
    expect(await leftWhileRunning(f, 'test.finishes', 'k2')).toEqual({ value: { held: 1 } })
    expect(f.state('test.finishes', 'k2')).toBe('completed')
    await expect(f.call('test.finishes', 'k2')).resolves.toEqual({ held: 1 })
    expect(f.handled()).toBe(1)
  })
})
