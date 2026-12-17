/**
 * Phones on the Plus account on the daemon side (account trust, design §8.2 and §8.3): `account.status` and
 * `account.devices` become `netEngine.status`'s `account`, and a phone that joins after the first read is marked
 * new. The helper is stubbed at its app channel (`request`, `onEvent`, `features`); the shapes are the helper's at
 * mousse-net 5619268 (`crates/mousse-helper/src/plus/account.rs`, `app/engine_ops.rs`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineAccount, newAccountPhoneAction } from '../../src/mms/netEngine/account'
import { ENGINE_PLUS_VARIABLE } from '../../src/mms/netEngine/plus'
import type { EngineHelper } from '../../src/mms/netEngine/helper/connections'

type Json = Record<string, unknown>

/** The helper's side: replies per op (a function reads the current answer), every request kept, events sent by the test. */
function helper(replies: Record<string, Json | Error | (() => Json | Error)>, features: string[] = ['account-access']) {
  const requests: string[] = []
  const listeners = new Set<(event: Json) => void>()
  const stub = {
    request: async (op: string) => {
      requests.push(op)
      const entry = replies[op]
      const reply = typeof entry === 'function' ? entry() : entry
      if (reply instanceof Error) throw reply
      return reply ?? {}
    },
    onEvent: (listener: (event: Json) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    features: () => features
  }
  return {
    stub: stub as unknown as EngineHelper,
    requests,
    emit: (event: Json) => {
      for (const listener of listeners) listener(event)
    }
  }
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const ACTIVE = { state: 'active', account: 'ab', epoch: 1, sequence: 3, notAfter: 1_800_000_000_000 }
const client = (identity: string, platform = 'android') => ({ identity, kind: 'client', platform, endpoint: 'e' + identity })

beforeEach(() => {
  process.env[ENGINE_PLUS_VARIABLE] = '1'
})
afterEach(() => {
  delete process.env[ENGINE_PLUS_VARIABLE]
})

describe('a phone that joins', () => {
  it('is new only after the first read, once, and goes through the one decision', async () => {
    let members = [client('p1')]
    const told: string[] = []
    // Auto-allowed here: a phone that joins is told about (without it, its card asks; see the decision below).
    const AUTO = { ...ACTIVE, autoAllow: 'work' }
    const h = helper({ 'account.status': AUTO, 'account.devices': () => ({ members }) })
    const account = new EngineAccount(() => undefined, (phone) => told.push(phone.id))
    account.attach(h.stub)
    await settle()
    // The phone already there at start is not new.
    expect(told).toEqual([])
    expect(account.view().account?.phones[0]).not.toHaveProperty('joinedAt')

    members = [client('p1'), client('p2', 'ios')]
    h.emit({ ev: 'account.joined', identity: 'p2', platform: 'ios' })
    h.emit({ ev: 'account' })
    await settle()
    expect(told).toEqual(['p2'])
    const p2 = account.view().account?.phones.find((p) => p.id === 'p2')
    expect(p2?.joinedAt).toEqual(expect.any(Number))

    // Read again, and a new helper (a restart) in the same daemon: nothing told twice, nothing old turns new.
    h.emit({ ev: 'account' })
    await settle()
    const again = helper({ 'account.status': AUTO, 'account.devices': () => ({ members }) })
    account.attach(again.stub)
    await settle()
    expect(told).toEqual(['p2'])
    expect(newAccountPhoneAction(p2!, 'work')).toEqual({ kind: 'notify' })
    // Asking is the default: the helper's card, never a bare notice.
    expect(newAccountPhoneAction(p2!, null)).toEqual({ kind: 'ask' })
    expect(newAccountPhoneAction(p2!, undefined)).toEqual({ kind: 'ask' })
    // One window shows its notice: the first to ask; a phone there from the start has none.
    expect(account.claimNotice('p2')).toEqual({ show: true })
    expect(account.claimNotice('p2')).toEqual({ show: false })
    expect(account.claimNotice('p1')).toEqual({ show: false })
  })
})
