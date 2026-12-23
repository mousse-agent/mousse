/**
 * Phones on the Plus account on the daemon side (account trust, design §8.2 and §8.3): `account.status` and
 * `account.devices` become `netEngine.status`'s `account`, and a phone that joins after the first read is marked
 * new. The helper is stubbed at its app channel (`request`, `onEvent`, `features`); the shapes are the helper's at
 * mousse-net 5619268 (`crates/mousse-helper/src/plus/account.rs`, `app/engine_ops.rs`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EngineAccount } from '../../src/mms/netEngine/account'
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
  it('is new only after the first read and is announced once', async () => {
    let members = [client('p1')]
    const h = helper({ 'account.status': ACTIVE, 'account.devices': () => ({ members }) })
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    // The phone already there at start is not new.
    expect(account.view().account?.phones[0]).not.toHaveProperty('joinedAt')

    members = [client('p1'), client('p2', 'ios')]
    h.emit({ ev: 'account.joined', identity: 'p2', platform: 'ios' })
    h.emit({ ev: 'account' })
    await settle()
    const p2 = account.view().account?.phones.find((p) => p.id === 'p2')
    expect(p2?.joinedAt).toEqual(expect.any(Number))

    // Read again, and a new helper (a restart) in the same daemon: nothing told twice, nothing old turns new.
    h.emit({ ev: 'account' })
    await settle()
    const again = helper({ 'account.status': ACTIVE, 'account.devices': () => ({ members }) })
    account.attach(again.stub)
    await settle()
    // One window shows its notice: the first to ask; a phone there from the start has none.
    expect(account.claimNotice('p2')).toEqual({ show: true })
    expect(account.claimNotice('p2')).toEqual({ show: false })
    expect(account.claimNotice('p1')).toEqual({ show: false })
  })
})

describe('the name of a phone', () => {
  it('is the one it says, as soon as it says it', async () => {
    const said = new Map<string, string>()
    const h = helper({ 'account.status': ACTIVE, 'account.devices': { members: [client('p1', 'Android arm64')] } })
    const account = new EngineAccount(() => undefined)
    account.connect({ saveLevel: () => undefined, saidName: (identity) => said.get(identity) })
    account.attach(h.stub)
    await settle()
    expect(account.view().account?.phones).toMatchObject([{ id: 'p1', name: 'Android phone' }])
    // Its hello came after the account was read, and nothing reads the account again for it.
    said.set('p1', 'Pixel 8')
    expect(account.view().account?.phones).toMatchObject([{ id: 'p1', name: 'Pixel 8' }])
  })
})

describe('account computer labels', () => {
  it('reports cleaned computer labels from account.devices to the daemon port', async () => {
    const seen: Array<ReadonlyArray<{ identity: string; label: string }>> = []
    const members = [
      { identity: 'c1', kind: 'computer', platform: 'Linux x64', endpoint: 'ec1', label: '  agibook\n' },
      { identity: 'c2', kind: 'computer', platform: 'macOS arm64', endpoint: 'ec2' },
      { identity: 'c3', kind: 'computer', platform: 'Linux x64', endpoint: 'ec3', label: '\n\t  \u0007' },
      { identity: 'c4', kind: 'computer', platform: 'Linux x64', endpoint: 'ec4', label: 'a'.repeat(80) },
      { kind: 'computer', platform: 'Linux x64', endpoint: 'ec5', label: 'missing-id' },
      client('p1', 'ios')
    ]
    const h = helper({ 'account.status': ACTIVE, 'account.devices': () => ({ members }) })
    const account = new EngineAccount(() => undefined)
    account.connect({
      saveLevel: () => undefined,
      computerLabels: (labels) => seen.push(labels)
    })
    account.attach(h.stub)
    await settle()
    expect(seen).toEqual([[
      { identity: 'c1', label: 'agibook' },
      { identity: 'c4', label: 'a'.repeat(64) }
    ]])
  })
})
