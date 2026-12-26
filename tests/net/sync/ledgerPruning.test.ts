import { afterEach, describe, expect, it } from 'vitest'
import { systemClock } from '../../../src/mms/net/clock'
import type { Clock, ExecutionKey, IdentityService } from '../../../src/mms/net/contracts'
import { NetDatabase } from '../../../src/mms/net/store/database'
import { SqliteExecutionLedger } from '../../../src/mms/net/store/executions'
import { DurableRpcDispatcher } from '../../../src/mms/net/sync/rpcDispatcher'
import {
  newId,
  type NodeDelegation,
  type NodeId,
  type Roster,
  type RpcId
} from '../../../src/shared/net'
import { makeTempDir } from '../harness/tmp'

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close()
})

const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE
const CAP = 16 * 1024
const hash = (seed: string): string => seed.repeat(64).slice(0, 64)

function fakeClock(start = Date.now()): Clock & { advance(ms: number): void } {
  let now = start
  return {
    now: () => now,
    monotonic: () => now,
    setTimeout: (callback, ms) => {
      const handle = setTimeout(callback, ms)
      return { cancel: () => clearTimeout(handle) }
    },
    advance(ms) {
      now += ms
    }
  }
}

async function fixture(options: { clock?: Clock; retention?: number } = {}) {
  const dir = makeTempDir('ledger-prune-').path
  const db = new NetDatabase({ profileDir: dir })
  closers.push(() => db.close())
  // Roster checks are not under test, and real signatures would dominate 10,000 requests.
  const node = newId('node'),
    user = newId('user'),
    delegation = {
      subject: node,
      keyEpoch: 1,
      issuedAt: 0,
      expiresAt: Number.MAX_SAFE_INTEGER,
      caps: ['read', 'chat', 'write']
    } as unknown as NodeDelegation
  const roster = { nodes: [delegation], revoked: [] } as unknown as Roster
  const identity = {
    self: () => ({ user, node: newId('node') }),
    pinnedRootKey: () => 'root',
    roster: () => roster,
    rosterState: () => 'ok',
    verifySigned: (signed: unknown) => signed
  } as unknown as IdentityService
  const executions = new SqliteExecutionLedger(db),
    clock = options.clock ?? systemClock
  const rpc = new DurableRpcDispatcher({
    db,
    executions,
    identity,
    clock,
    ...(options.retention ? { ledgerRetentionMs: options.retention } : {})
  })
  const peer = { node, user, delegation }
  let handled = 0
  const handle = async (params: unknown) => {
    handled++
    const size = (params as { size?: number }).size ?? 0
    return size ? { text: 'x'.repeat(size) } : { ok: true }
  }
  rpc.register({ method: 'test.write', capability: 'write', mutating: true, handle })
  rpc.register({
    method: 'test.capped',
    capability: 'write',
    mutating: true,
    ledgerResultMaxBytes: CAP,
    handle
  })
  const call = (
    idem: string,
    params: unknown = {},
    id: RpcId = newId('rpc'),
    method = 'test.write'
  ) =>
    rpc.dispatch(method, params, idem, {
      id,
      caller: peer,
      signal: new AbortController().signal,
      deadlineAt: clock.now() + 60_000,
      progress() {}
    })
  const count = (table: string): number =>
    (db.database.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
  return { db, executions, rpc, peer, call, count, handled: () => handled, clock }
}

describe('request ledger retention', () => {
  it('answers a repeated request from the ledger inside the window and runs it again after', async () => {
    const clock = fakeClock(),
      f = await fixture({ clock, retention: DAY })
    const first = await f.call('same', { n: 1 })
    expect(await f.call('same', { n: 1 })).toEqual(first)
    expect(f.handled()).toBe(1)
    clock.advance(DAY + 2 * 60 * MINUTE)
    await f.call('fresh')
    expect(f.count('net_executions')).toBe(1)
    await f.call('same', { n: 1 })
    expect(f.handled()).toBe(3)
  })

  it('gives out no result of a read, not even one an older build kept', async () => {
    const f = await fixture()
    const id = newId('rpc')
    const kept = await f.call('list', {}, id)
    expect(await f.rpc.result(id, f.peer)).toEqual(kept)
    f.rpc.register({ method: 'test.read', capability: 'read', mutating: false, handle: async () => ({ ok: true }) })
    f.db.database.prepare('UPDATE net_rpc_aliases SET method=? WHERE id=?').run('test.read', id)
    await expect(f.rpc.result(id, f.peer)).rejects.toMatchObject({ code: 'outcome_uncertain' })
  })

  it('prunes only settled rows owned by a node', async () => {
    const f = await fixture(),
      { executions } = f,
      node = f.peer.node as NodeId,
      space = newId('space')
    const settled = (
      scope: ExecutionKey['scope'],
      trigger: string,
      finish: 'completed' | 'failed' | 'uncertain' | 'running'
    ) => {
      const { record } = executions.admit({ scope, target: 'x', trigger }, hash('a'), 1_000)
      if (finish === 'failed') executions.transition(record.id, 'failed', 1_001)
      else if (finish !== 'running') {
        executions.transition(record.id, 'running', 1_001)
        executions.transition(record.id, finish, 1_002)
      } else executions.transition(record.id, 'running', 1_001)
      return record.id
    }
    const done = settled(node, 'done', 'completed'),
      failed = settled(node, 'failed', 'failed'),
      uncertain = settled(node, 'uncertain', 'uncertain'),
      running = settled(node, 'running', 'running'),
      botOutcome = settled(space, 'bot', 'completed')
    const removed = executions.prune(10_000)
    expect(removed).toBe(3)
    for (const gone of [done, failed, uncertain]) expect(executions.get(gone)).toBeUndefined()
    for (const kept of [running, botOutcome]) expect(executions.get(kept)).toBeDefined()
    // Nothing newer than the cutoff goes.
    const recent = settled(node, 'recent', 'completed')
    expect(executions.prune(1_001)).toBe(0)
    expect(executions.get(recent)).toBeDefined()
  })
})

describe('request ledger results', () => {
  it('keeps the whole result of a method that sets no limit, so a lost reply can be replayed', async () => {
    const f = await fixture()
    const id = newId('rpc'),
      big = (await f.call('create', { size: 40 * 1024 }, id)) as { text: string }
    expect(big.text).toHaveLength(40 * 1024)
    expect(await f.call('create', { size: 40 * 1024 })).toEqual(big)
    expect(await f.rpc.result(id, f.peer)).toEqual(big)
    expect(f.handled()).toBe(1)
  })

  it('keeps small results and only a hash of large ones for a method that sets a limit', async () => {
    const f = await fixture()
    const small = await f.call('small', { size: 100 }, newId('rpc'), 'test.capped')
    expect(await f.call('small', { size: 100 }, newId('rpc'), 'test.capped')).toEqual(small)
    expect(f.handled()).toBe(1)

    const id = newId('rpc'),
      large = (await f.call('large', { size: CAP + 1 }, id, 'test.capped')) as { text: string }
    // The caller that is waiting gets the whole result.
    expect(large.text).toHaveLength(CAP + 1)
    const row = f.db.database
      .prepare("SELECT length(result) AS bytes, result FROM net_executions WHERE trigger='large'")
      .get() as { bytes: number; result: string }
    expect(row.bytes).toBeLessThan(512)
    expect(JSON.parse(row.result)).toMatchObject({ $ledger: 'omitted', bytes: expect.any(Number) })
    // A retry cannot be given the answer back, and says so instead of inventing one.
    await expect(
      f.call('large', { size: CAP + 1 }, newId('rpc'), 'test.capped')
    ).rejects.toMatchObject({ code: 'outcome_uncertain' })
    await expect(f.rpc.result(id, f.peer)).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(f.handled()).toBe(2)
  })
})
