/**
 * Phones on the Plus account on the daemon side (account trust, design §8.2 and §8.3): `account.status` and
 * `account.devices` become `netEngine.status`'s `account`, and a phone that joins after the first read is marked
 * new. The helper is stubbed at its app channel (`request`, `onEvent`, `features`); the shapes are the helper's at
 * mousse-net 5619268 (`crates/mousse-helper/src/plus/account.rs`, `app/engine_ops.rs`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { NetError } from '../../src/shared/net'
import { accountPhoneName, EngineAccount, newAccountPhoneAction } from '../../src/mms/netEngine/account'
import { ENGINE_PLUS_VARIABLE, EnginePlus } from '../../src/mms/netEngine/plus'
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
const computer = { identity: 'c0', kind: 'computer', platform: 'linux', endpoint: 'ec0' }

beforeEach(() => {
  process.env[ENGINE_PLUS_VARIABLE] = '1'
})
afterEach(() => {
  delete process.env[ENGINE_PLUS_VARIABLE]
})

describe('account phones at hello', () => {
  it('lists the client apps only, named from their platform', async () => {
    const h = helper({ 'account.status': ACTIVE, 'account.devices': { members: [client('p1'), computer, client('p2', 'ios')] } })
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    expect(account.view().account).toEqual({
      state: 'active',
      phones: [
        { id: 'p1', name: 'Android phone', platform: 'android' },
        { id: 'p2', name: 'iPhone', platform: 'ios' }
      ]
    })
  })

  it.each([
    // The helper's answers with account access off (`{"state":"off"}`, `{"members":[]}`) and no feature.
    ['off and not advertised', { 'account.status': { state: 'off' }, 'account.devices': { members: [] } }, [], undefined, false],
    // A helper with the feature but access off still shows its state.
    ['off but advertised', { 'account.status': { state: 'off' }, 'account.devices': { members: [] } }, ['account-access'], 'off', true],
    // A helper that says a state other than off is read whether or not it advertised the feature.
    ['signed out, not advertised', { 'account.status': { state: 'signed_out' }, 'account.devices': { members: [] } }, [], 'signed_out', true],
    // An older helper without the ops.
    ['unknown op', { 'account.status': new NetError('bad_request', 'x', { details: { helper: 'unknown_op' } }) }, [], undefined, false]
  ])('%s', async (_case, replies, features, state, readDevices) => {
    vi.useFakeTimers()
    try {
      const h = helper(replies as Record<string, Json | Error>, features)
      const account = new EngineAccount(() => undefined)
      account.attach(h.stub)
      // Past the retry delay: a helper without the ops is asked once, not again.
      await vi.advanceTimersByTimeAsync(engineLimits().plusReadRetryMs * (engineLimits().plusReadTries + 1))
      checkRead(account, h, state, readDevices)
    } finally {
      vi.useRealTimers()
    }
  })

  it('names a phone from its own platforms only, never from inherited keys', () => {
    expect(accountPhoneName('Android')).toBe('Android phone')
    // The platform text Plus lists for a phone names its system, then its processor.
    expect(accountPhoneName('Android arm64')).toBe('Android phone')
    expect(accountPhoneName('iOS arm64')).toBe('iPhone')
    for (const odd of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '', 'windows']) expect(accountPhoneName(odd)).toBe('Phone')
  })
})

function checkRead(account: EngineAccount, h: ReturnType<typeof helper>, state: string | undefined, readDevices: boolean) {
  expect(account.view().account?.state).toBe(state)
  expect(h.requests.includes('account.devices')).toBe(readDevices)
  expect(h.requests.filter((op) => op === 'account.status')).toHaveLength(1)
}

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

  it('a first read with access off sets no baseline: phones there when it turns on are not new', async () => {
    let status: Json = { state: 'off' }
    let members: Json[] = []
    const told: string[] = []
    const h = helper({ 'account.status': () => status, 'account.devices': () => ({ members }) })
    const account = new EngineAccount(() => undefined, (phone) => told.push(phone.id))
    account.attach(h.stub)
    await settle()
    status = ACTIVE
    members = [client('p1')]
    h.emit({ ev: 'account' })
    await settle()
    expect(told).toEqual([])
    expect(account.view().account?.phones.map((p) => p.id)).toEqual(['p1'])
  })
})

describe('through EnginePlus', () => {
  it('shows the account in its view and reads it again when Plus links or unlinks', async () => {
    let linked = false
    const h = helper({
      'plus.status': () => ({ configured: true, linked, url: 'https://plus.test' }),
      'removal.list': {},
      'account.status': () => (linked ? ACTIVE : { state: 'signed_out' }),
      'account.devices': () => ({ members: linked ? [client('p1')] : [] })
    })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(plus.view().account).toEqual({ state: 'signed_out', phones: [] })

    linked = true
    h.emit({ ev: 'plus.status', configured: true, linked: true })
    await settle()
    expect(plus.view().account?.state).toBe('active')
    expect(plus.view().account?.phones.map((p) => p.id)).toEqual(['p1'])
  })
})
