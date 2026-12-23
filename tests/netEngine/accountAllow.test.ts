/**
 * Allow for phones on the Mousse ID account, on the daemon side (account trust §15): the helper's `approval` of kind
 * `account` becomes a card in `netEngine.status`'s `approvals`; Allow, Not now and Block go out as `approval.answer`
 * with the role of the level picked; `approval.ended` takes the card away; `account.pending` lists waiting phones,
 * whose card Allow… shows again; `account.auto_allow` is the setting. The helper is stubbed at its app channel; the
 * shapes are the helper's at mousse-net 5619268 (`plus/account.rs`, `app/engine_ops.rs`, `app/pairing.rs`).
 */
import { describe, expect, it, vi } from 'vitest'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { accessPreset, accessPresetOf } from '../../src/shared/net/accessPresets'
import { NetError } from '../../src/shared/net'
import { EngineAccount, type AccountPort } from '../../src/mms/netEngine/account'
import { registerNetEngineMethods } from '../../src/mms/netEngine/registerMethods'
import type { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import type { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'

type Json = Record<string, unknown>
type Reply = Json | Error | ((fields: Json) => Json | Error)

const ID = 'aa'.repeat(32)
const REQUEST = `account-${ID}-${'bb'.repeat(16)}`
const CARD = {
  kind: 'account',
  request: REQUEST,
  identity: ID,
  device: 'a1b2c3d4e5f6',
  name: 'Android',
  platform: 'android',
  endpoint: 'bb'.repeat(16),
  since: 1_800_000_000
}
/** As the page gets it: named by what it is, since the helper only sends its system. */
const SHOWN = { ...CARD, name: 'Android phone' }
const ACTIVE = { state: 'active', account: 'ab', epoch: 1, sequence: 1, notAfter: 1_900_000_000_000 }
const MEMBER = { identity: ID, kind: 'client', platform: 'android', endpoint: 'bb'.repeat(16) }
const helperError = (code: string) => new NetError('bad_request', code, { details: { helper: code } })

/** The helper's side: replies per op, every request with its fields, and events the test sends. */
function helper(replies: Record<string, Reply>) {
  const requests: Array<[string, Json]> = []
  const listeners = new Set<(event: Json) => void>()
  const stub = {
    request: async (op: string, fields: Json = {}) => {
      requests.push([op, fields])
      const entry = replies[op]
      const reply = typeof entry === 'function' ? entry(fields) : entry
      if (reply instanceof Error) throw reply
      return reply ?? {}
    },
    onEvent: (listener: (event: Json) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    features: () => ['account-access']
  }
  return {
    stub: stub as unknown as EngineHelper,
    sent: (op: string) => requests.filter(([name]) => name === op).map(([, fields]) => fields),
    emit: (event: Json) => {
      for (const listener of listeners) listener(event)
    }
  }
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** An account module over a helper with one phone on the account, and the port's calls in order. */
async function setup(replies: Record<string, Reply> = {}, waiting: Json[] = []) {
  const calls: string[] = []
  const port: AccountPort = {
    saveLevel: (identity, access) => calls.push(`saveLevel ${identity.slice(0, 4)} ${accessPresetOf(access)}`),
  }
  const h = helper({
    'account.status': ACTIVE,
    'account.devices': { members: [MEMBER] },
    'account.pending': () => ({ pending: waiting }),
    'grants.list': { grants: [] },
    'approval.answer': (fields) => {
      calls.push(`answer ${JSON.stringify(fields)}`)
      return {}
    },
    ...replies
  })
  const account = new EngineAccount(() => undefined)
  account.connect(port)
  account.attach(h.stub)
  await settle()
  return { account, h, calls }
}

describe('the card', () => {
  it('shows for the approval event of kind account, with the fields the card needs', async () => {
    const { account, h } = await setup()
    expect(account.approvals()).toEqual([])
    h.emit({ ev: 'approval', ...CARD })
    expect(account.approvals()).toEqual([SHOWN])
  })

  it('opens again when a waiting phone repeats the request', async () => {
    const { account, h } = await setup({ 'account.pending': { pending: [CARD] } })
    const open = account.approvals()[0]
    h.emit({ ev: 'approval.asked_again', kind: 'account', request: CARD.request, asked_at: CARD.since + 31 })
    expect(account.approvals()[0]).toMatchObject({ request: open?.request, opened: expect.any(Number) })
  })

  it.each(['allowed', 'denied', 'not_now', 'left'])('goes on approval.ended %s', async (reason) => {
    const { account, h } = await setup()
    h.emit({ ev: 'approval', ...CARD })
    h.emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason })
    expect(account.approvals()).toEqual([])
  })
})

describe('the answers', () => {
  it('Allow saves the level, lets the phone in as no owner, and clears the answered card', async () => {
    const { account, h, calls } = await setup()
    h.emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('full').fields)
    expect(calls).toEqual([
      `saveLevel aaaa full`,
      `answer ${JSON.stringify({ request: REQUEST, yes: true, role: 'work' })}`,
    ])
    expect(account.approvals()).toEqual([])
  })

  it.each([
    ['not_now', { request: REQUEST, yes: false }],
    ['block', { request: REQUEST, yes: false, deny: true }]
  ] as const)('%s sends %j and saves no level', async (choice, fields) => {
    const { account, h, calls } = await setup()
    h.emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, choice)
    expect(calls).toEqual([`answer ${JSON.stringify(fields)}`])
  })

  it.each([
    ['stale', 'This phone signed in again. Answer its newer request.', false],
    ['no_request', "This phone isn't waiting anymore.", false],
    ['store_failed', "Done, but this computer couldn't save it. It may ask again after a restart.", false],
    ['bad_request', "That answer didn't go through. Try again.", true]
  ])('%s reads "%s"', async (code, words, cardStays) => {
    const { account, h } = await setup({ 'approval.answer': helperError(code) })
    h.emit({ ev: 'approval', ...CARD })
    await expect(account.answer(REQUEST, 'allow', accessPreset('work').fields)).rejects.toMatchObject({
      message: words,
      details: { reason: code }
    })
    expect(account.approvals().length).toBe(cardStays ? 1 : 0)
  })
})

describe('waiting phones and their level', () => {
  it('a waiting phone shows Waiting with its request; Allow… shows its card again', async () => {
    const { account, h } = await setup({}, [CARD])
    // A start shows the card of every phone still waiting.
    expect(account.approvals()).toEqual([SHOWN])
    h.emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'not_now' })
    await settle()
    expect(account.approvals()).toEqual([])
    expect(account.view().account?.phones[0]).toMatchObject({ id: ID, waiting: REQUEST })
    account.reopen(REQUEST)
    // Opened again: marked, so a window that closed it shows it again.
    expect(account.approvals()).toEqual([{ ...SHOWN, opened: expect.any(Number) }])
  })

  it('a start does not bring back a card approval.ended closed while the first read ran', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const calls: string[] = []
    const h = helper({
      'account.status': ACTIVE,
      'account.devices': { members: [MEMBER] },
      // The first read's pending list is taken before the card ends, and answers after.
      'account.pending': () => ({ pending: [CARD] }),
      'grants.list': () => {
        calls.push('grants')
        return { grants: [] }
      }
    })
    const slow = h.stub.request
    ;(h.stub as unknown as { request: typeof slow }).request = async (op: string, fields?: Json) => {
      const reply = await slow(op, fields)
      if (op === 'account.pending' && calls.length === 0) await held
      return reply
    }
    const account = new EngineAccount(() => undefined)
    account.attach(h.stub)
    await settle()
    h.emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'denied' })
    release()
    await settle()
    expect(account.approvals()).toEqual([])
  })

  it('a failed pending or grants read keeps what the last read said, and is read again', async () => {
    vi.useFakeTimers()
    try {
      let failing = false
      const h = helper({
        'account.status': ACTIVE,
        'account.devices': { members: [MEMBER] },
        'account.pending': () => (failing ? new NetError('internal', 'busy', { details: { helper: 'busy' } }) : { pending: [CARD] }),
        'grants.list': () => (failing ? new NetError('internal', 'busy', { details: { helper: 'busy' } }) : { grants: [] })
      })
      const account = new EngineAccount(() => undefined)
      account.attach(h.stub)
      await vi.advanceTimersByTimeAsync(0)
      failing = true
      h.emit({ ev: 'account' })
      await vi.advanceTimersByTimeAsync(0)
      // Still waiting: the failed read did not empty the list.
      expect(account.view().account?.phones[0]).toMatchObject({ waiting: REQUEST })
      const before = h.sent('account.pending').length
      failing = false
      await vi.advanceTimersByTimeAsync(engineLimits().plusReadRetryMs + 10)
      expect(h.sent('account.pending').length).toBeGreaterThan(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a start whose first pending read fails still shows the waiting cards once a retry succeeds', async () => {
    vi.useFakeTimers()
    try {
      let failing = true
      const h = helper({
        'account.status': ACTIVE,
        'account.devices': { members: [MEMBER] },
        'account.pending': () => (failing ? new NetError('internal', 'busy', { details: { helper: 'busy' } }) : { pending: [CARD] }),
        'grants.list': { grants: [] }
      })
      const account = new EngineAccount(() => undefined)
      account.attach(h.stub)
      await vi.advanceTimersByTimeAsync(0)
      expect(account.approvals()).toEqual([])
      failing = false
      await vi.advanceTimersByTimeAsync(engineLimits().plusReadRetryMs + 10)
      expect(account.approvals()).toEqual([SHOWN])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a retried start still leaves out a card approval.ended closed meanwhile', async () => {
    vi.useFakeTimers()
    try {
      let failing = true
      const h = helper({
        'account.status': ACTIVE,
        'account.devices': { members: [MEMBER] },
        'account.pending': () => (failing ? new NetError('internal', 'busy', { details: { helper: 'busy' } }) : { pending: [CARD] }),
        'grants.list': { grants: [] }
      })
      const account = new EngineAccount(() => undefined)
      account.attach(h.stub)
      await vi.advanceTimersByTimeAsync(0)
      h.emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'denied' })
      failing = false
      await vi.advanceTimersByTimeAsync(engineLimits().plusReadRetryMs + 10)
      expect(account.approvals()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a helper without account.pending (unknown_op) reads as none waiting', async () => {
    const { account } = await setup({ 'account.pending': helperError('unknown_op') })
    expect(account.view().account?.phones[0]).not.toHaveProperty('waiting')
  })
})

describe('the registered handlers', () => {
  it('netEngine.account.answer needs a choice, and access with allow', async () => {
    const methods = new Map<string, { validate: (p: unknown) => unknown; handle: (...args: unknown[]) => Promise<unknown> }>()
    const registry = { register: (m: { method: string }) => methods.set(m.method, m as never) }
    const { account, h, calls } = await setup()
    h.emit({ ev: 'approval', ...CARD })
    const engine = { plus: { account }, status: () => ({ approvals: account.approvals() }) }
    registerNetEngineMethods(registry as unknown as DomainHandlerRegistry, () => engine as never)
    const answer = methods.get('netEngine.account.answer')!
    expect(() => answer.validate({ request: REQUEST, choice: 'maybe' })).toThrow()
    expect(() => answer.validate({ request: REQUEST, choice: 'allow' })).toThrow()
    await answer.handle({}, answer.validate({ request: REQUEST, choice: 'allow', access: accessPreset('work').fields }), {
      profileId: 'p1'
    })
    expect(calls.at(-1)).toBe(`answer ${JSON.stringify({ request: REQUEST, yes: true, role: 'work' })}`)
  })
})

describe('the row an allowed phone gets (pairing)', () => {
  /** EnginePairing over a stubbed store and helper: what reconciling the helper's grants writes, and the levels saved. */
  async function reconcile(
    grants: Json[],
    reserved: Record<string, string> = {},
    saveFails = false,
    /** Nodes with a saved level (the store's `net_node_policy`); a reservation alone is not one. */
    saved = new Set<string>(),
    members?: Json[]
  ) {
    const { EnginePairing } = await import('../../src/mms/netEngine/pairing')
    const rows: Array<{ localId: string; endpoint: string; grant: string; name?: string }> = []
    const levels: Array<[string, string]> = []
    const order: string[] = []
    const peers = {
      holdsGrant: (grant: string) => rows.some((row) => row.grant === grant),
      byEndpoint: (endpoint: string) => rows.find((row) => row.endpoint === endpoint),
      serving: (node: string) => rows.find((row) => row.localId === node),
      rowsOfDevice: () => [],
      endedRow: () => undefined,
      toldNext: () => undefined,
      reserved: (key: string | undefined) => (key ? reserved[key] : undefined),
      pendingAccess: (key: string) => (reserved[key] ??= `node-reserved-${key.slice(0, 12)}`),
      add: (row: { endpoint: string; grant: string }, reservedFor?: string) => {
        order.push('row')
        const added = { ...row, localId: (reservedFor && reserved[reservedFor]) || `node-${rows.length + 1}` }
        rows.push(added)
        return added
      },
      replaceWith: (older: string | undefined, row: { endpoint: string; grant: string }, options: { reservedFor?: string } = {}) =>
        older ? expect.unreachable() : peers.add(row, options.reservedFor),
      directChoiceByGrant: () => undefined,
      update: () => undefined,
      all: () => rows
    }
    const helper = { request: async () => ({ grants, members }), claim: () => undefined, has: () => true }
    const pairing = new EnginePairing({
      peers,
      helper: () => helper,
      applyAccess: (node: string, access: { work: boolean; terminal: boolean }) => {
        if (saveFails) throw new Error('disk full')
        saved.add(node)
        order.push('level')
        levels.push([node, access.terminal ? 'full' : access.work ? 'work' : 'view'])
      },
      levelSaved: (node: string) => saved.has(node),
      followRole: async () => undefined,
      changed: () => undefined
    } as never)
    await pairing.reconcileGrants()
    // The account phone's card is the account module's: the pairing keeps none.
    pairing.event({ ev: 'approval', ...CARD })
    return { rows, levels, order, approvals: pairing.pendingApprovals() }
  }

  it('is named by the label the account lists, else by what the device is, never by its system text', async () => {
    const grant = (id: number, identity: string, name: string) => ({ grant: id, identity, source: 'account', role: 'work', name })
    const { rows } = await reconcile(
      [grant(1, 'c1', 'Windows x64'), grant(2, 'c2', 'Windows x64'), grant(3, 'p1', 'Android arm64')],
      {},
      false,
      new Set(),
      [
        { identity: 'c1', kind: 'computer', label: ' LAPTOP-7\n' },
        { identity: 'c2', kind: 'computer' },
        { identity: 'p1', kind: 'client' }
      ]
    )
    expect(rows.map((row) => row.name)).toEqual(['LAPTOP-7', 'Windows PC', 'Android phone'])
  })

  it('takes the id its Allow saved the level under', async () => {
    const { rows, levels, approvals } = await reconcile(
      [{ grant: 7, identity: ID, source: 'account', role: 'work', name: 'Android' }],
      { [`account:${ID}`]: 'node-picked' },
      false,
      new Set(['node-picked'])
    )
    expect(rows.map((row) => row.localId)).toEqual(['node-picked'])
    // The level was saved at Allow; nothing overwrites it here.
    expect(levels).toEqual([])
    expect(approvals).toEqual([])
  })

  it('recovers a shared Allow from its grant role', async () => {
    const { rows, levels, order } = await reconcile([{ grant: 8, identity: ID, source: 'account', role: 'owner', name: 'Android' }])
    expect(levels).toEqual([[rows[0]!.localId, 'full']])
    // Saved before the row exists: it never serves at the default level.
    expect(order).toEqual(['level', 'row'])
  })

  it('a retry on the same store after a failed or cut-short level write still writes View before the row', async () => {
    const grants = [{ grant: 9, identity: ID, source: 'account', role: 'view', name: 'Android' }]
    const reserved: Record<string, string> = {}
    const saved = new Set<string>()
    // The write fails after the reservation is made (or the process stops between the two).
    const first = await reconcile(grants, reserved, true, saved)
    expect(first.rows).toEqual([])
    expect(reserved[`account:${ID}`]).toBeDefined()
    // The next reconciliation sees the reservation but no saved level: it writes View first.
    const second = await reconcile(grants, reserved, false, saved)
    expect(second.levels).toEqual([[reserved[`account:${ID}`], 'view']])
    expect(second.order).toEqual(['level', 'row'])
    expect(second.rows.map((row) => row.localId)).toEqual([reserved[`account:${ID}`]])
  })

  it('a View grant whose level cannot be saved gets no row (never the default Work); the next reconciliation retries', async () => {
    const { rows } = await reconcile([{ grant: 9, identity: ID, source: 'account', role: 'view', name: 'Android' }], {}, true)
    expect(rows).toEqual([])
  })
})

describe('Unblock (mousse-net 8b5b93a: members carry blocked, account.unblock)', () => {
  /** A helper where the phone is blocked until `account.unblock`, then waits for Allow with a new card. */
  async function blockedPhone(unblockReply?: Reply) {
    let blocked = true
    const r = await setup({
      'account.devices': () => ({ members: [{ ...MEMBER, blocked }] }),
      'account.pending': () => ({ pending: blocked ? [] : [CARD] }),
      'account.unblock':
        unblockReply ??
        ((fields) => {
          blocked = false
          return { unblocked: true, identity: fields.identity }
        })
    })
    return r
  }

  it('reads blocked from the member, false as not blocked', async () => {
    const { account } = await blockedPhone()
    expect(account.view().account?.phones[0]).toMatchObject({ id: ID, blocked: true })
    const open = await setup({ 'account.devices': { members: [{ ...MEMBER, blocked: false }] } })
    expect(open.account.view().account?.phones[0]).not.toHaveProperty('blocked')
  })

  it('sends account.unblock {identity}, then reads again: the row waits for Allow, not Blocked', async () => {
    const { account, h } = await blockedPhone()
    await account.unblock(ID)
    expect(h.sent('account.unblock')).toEqual([{ identity: ID }])
    const row = account.view().account?.phones[0]
    expect(row).not.toHaveProperty('blocked')
    expect(row).toMatchObject({ waiting: REQUEST })
    // The helper's new card shows as any other.
    h.emit({ ev: 'approval', ...CARD })
    expect(account.approvals()).toEqual([SHOWN])
  })

  it.each([
    ['bad_request', "That phone couldn't be unblocked. Try again."],
    ['store_failed', "Unblocked, but this computer couldn't save it. It may be blocked again after a restart."],
    ['account_off', 'Phones on your Mousse ID account are off on this computer.']
  ])('%s reads "%s"', async (code, words) => {
    const { account } = await blockedPhone(helperError(code))
    await expect(account.unblock(ID)).rejects.toMatchObject({ message: words, details: { reason: code } })
  })

  it('a second Unblock while one runs is refused, and sends nothing more', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const { account, h } = await blockedPhone(() => ({ unblocked: true }))
    const slow = h.stub.request
    ;(h.stub as unknown as { request: typeof slow }).request = async (op: string, fields?: Json) => {
      if (op === 'account.unblock') await held
      return slow(op, fields)
    }
    const first = account.unblock(ID)
    await expect(account.unblock(ID)).rejects.toThrow('Unblocking already.')
    release()
    await first
    expect(h.sent('account.unblock')).toHaveLength(1)
  })
})
