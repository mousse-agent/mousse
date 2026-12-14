/**
 * Phones on this computer's Mousse Plus account (mousse-net docs/account-trust-design.md §8): what the helper says on
 * `account.status`, `account.devices` and `grants.list` becomes `netEngine.status.account`, and a phone joining the
 * account is kept for the "a phone joined" notice. The helper is stubbed at its app channel.
 */
import { describe, expect, it } from 'vitest'
import { EngineAccount, fileSeen, memorySeen } from '../../src/mms/netEngine/account'
import type { EngineHelper } from '../../src/mms/netEngine/helper/connections'

type Json = Record<string, unknown>

const PHONE = 'aa'.repeat(32)
const TABLET = 'bb'.repeat(32)
const LAPTOP = 'cc'.repeat(32)

function helper(replies: Record<string, Json>, features: string[] = ['account-access']) {
  const requests: string[] = []
  const listeners = new Set<(event: Json) => void>()
  const stub = {
    has: (feature: string) => features.includes(feature),
    request: async (op: string) => {
      requests.push(op)
      return replies[op] ?? {}
    },
    onEvent: (listener: (event: Json) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  return {
    stub: stub as unknown as EngineHelper,
    requests,
    replies,
    emit: (event: Json) => {
      for (const listener of listeners) listener(event)
    }
  }
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const ACTIVE = { state: 'active', account: 'ff'.repeat(16), notAfter: 1_900_000_000 }
const MEMBERS = {
  members: [
    { identity: PHONE, kind: 'client', platform: 'android', endpoint: '01'.repeat(16) },
    { identity: TABLET, kind: 'client', platform: 'ios', endpoint: '02'.repeat(16) },
    // Other computers on the account stay on pairing: not listed as phones.
    { identity: LAPTOP, kind: 'computer', platform: 'windows', endpoint: '03'.repeat(16) }
  ]
}
const GRANTS = {
  grants: [
    { grant: 7, source: 'account', identity: PHONE, name: 'Pixel', connections: 1 },
    { grant: 8, source: 'paired', identity: TABLET, name: 'iPad', connections: 0 },
    { grant: 9, source: 'paired', identity: LAPTOP, name: 'Laptop', connections: 2 }
  ]
}

describe('EngineAccount', () => {
  it('lists the phones on the account with their platform, name, connection and pairing', async () => {
    const h = helper({ 'account.status': ACTIVE, 'account.devices': MEMBERS, 'grants.list': GRANTS })
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    expect(account.view()).toEqual({
      state: 'active',
      notAfter: 1_900_000_000,
      phones: [
        { identity: PHONE, platform: 'android', name: 'Pixel', connected: true, paired: false },
        { identity: TABLET, platform: 'ios', name: 'iPad', connected: false, paired: true }
      ]
    })
  })

  it('asks nothing of a helper without account access, and shows nothing', async () => {
    const h = helper({ 'account.status': ACTIVE }, [])
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    expect(h.requests).toEqual([])
    expect(account.view()).toBeUndefined()
  })

  it('shows nothing while account access is off', async () => {
    const h = helper({ 'account.status': { state: 'off' }, 'account.devices': { members: [] } })
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    expect(account.view()).toBeUndefined()
  })

  it('says why with an error, and reads again when the helper says the account changed', async () => {
    const h = helper({ 'account.status': { ...ACTIVE, state: 'error', why: 'unreachable' }, 'account.devices': MEMBERS })
    let changes = 0
    const account = new EngineAccount(() => changes++)
    account.attach(h.stub)
    await settle()
    expect(account.view()).toMatchObject({ state: 'error', why: 'unreachable', notAfter: 1_900_000_000 })
    h.replies['account.status'] = ACTIVE
    const before = changes
    h.emit({ ev: 'account' })
    await settle()
    expect(account.view()?.state).toBe('active')
    expect(changes).toBeGreaterThan(before)
  })

  it('reads the connections again when one comes up or goes down', async () => {
    const h = helper({ 'account.status': ACTIVE, 'account.devices': MEMBERS, 'grants.list': GRANTS })
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    h.replies['grants.list'] = { grants: [{ grant: 7, source: 'account', identity: PHONE, connections: 0 }] }
    h.emit({ ev: 'conn.down', conn: 3 })
    await settle()
    expect(account.view()?.phones[0]).toMatchObject({ identity: PHONE, connected: false })
  })

  it('keeps each phone that joins for the notice, once, and marks it on its row', async () => {
    const h = helper({ 'account.status': ACTIVE, 'account.devices': { members: [] } })
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    h.replies['account.devices'] = MEMBERS
    h.emit({ ev: 'account.joined', identity: PHONE, platform: 'android' })
    h.emit({ ev: 'account.joined', identity: PHONE, platform: 'android' })
    h.emit({ ev: 'account' })
    await settle()
    const joins = account.joins()
    expect(joins).toHaveLength(1)
    expect(joins[0]).toMatchObject({ identity: PHONE, platform: 'android' })
    expect(typeof joins[0]!.id).toBe('string')
    expect(account.view()?.phones.find((phone) => phone.identity === PHONE)?.joinedAt).toBeGreaterThan(0)
  })

  it('does not announce a phone again when the helper restarts, but does when it left and joins again', async () => {
    const seen = memorySeen()
    const first = helper({ 'account.status': ACTIVE, 'account.devices': MEMBERS })
    new EngineAccount(() => undefined, seen).attach(first.stub)
    await settle()
    first.emit({ ev: 'account.joined', identity: PHONE, platform: 'android' })
    await settle()
    // A new run (the app or the helper restarted): the helper says every phone on the list joined.
    const again = helper({ 'account.status': ACTIVE, 'account.devices': MEMBERS })
    const later = new EngineAccount(() => undefined, seen)
    later.attach(again.stub)
    await settle()
    again.emit({ ev: 'account.joined', identity: PHONE, platform: 'android' })
    await settle()
    expect(later.joins()).toEqual([])
    // It left the account, then joined again.
    again.replies['account.devices'] = { members: [] }
    again.emit({ ev: 'account' })
    await settle()
    again.replies['account.devices'] = MEMBERS
    again.emit({ ev: 'account.joined', identity: PHONE, platform: 'android' })
    await settle()
    expect(later.joins().map((join) => join.identity)).toEqual([PHONE])
  })

  it('forgets what the last helper said when a new one says hello', async () => {
    const first = helper({ 'account.status': ACTIVE, 'account.devices': MEMBERS })
    const account = new EngineAccount(() => undefined)
    account.attach(first.stub)
    await settle()
    first.emit({ ev: 'account.joined', identity: PHONE, platform: 'android' })
    const second = helper({ 'account.status': { state: 'off' } }, ['account-access'])
    account.attach(second.stub)
    await settle()
    // The old helper's events no longer count.
    first.emit({ ev: 'account.joined', identity: TABLET, platform: 'ios' })
    expect(account.view()).toBeUndefined()
    expect(account.joins().map((join) => join.identity)).toEqual([PHONE])
  })
})

describe('the phones already announced, in a file', () => {
  it('keeps them across runs, starts empty on a missing or broken file, and saves only on a change', () => {
    const files = new Map<string, string>()
    let writes = 0
    const io = {
      read: (path: string) => {
        const text = files.get(path)
        if (text === undefined) throw new Error('ENOENT')
        return text
      },
      write: (path: string, value: unknown) => {
        writes++
        files.set(path, JSON.stringify(value))
      }
    }
    const one = fileSeen(() => 'seen.json', io)
    expect(one.has(PHONE)).toBe(false)
    one.add(PHONE)
    one.add(TABLET)
    const two = fileSeen(() => 'seen.json', io)
    expect(two.has(PHONE)).toBe(true)
    const before = writes
    two.keepOnly([PHONE, TABLET])
    expect(writes).toBe(before)
    two.keepOnly([PHONE])
    expect(fileSeen(() => 'seen.json', io).has(TABLET)).toBe(false)
    files.set('broken.json', '{')
    expect(fileSeen(() => 'broken.json', io).has(PHONE)).toBe(false)
  })
})
