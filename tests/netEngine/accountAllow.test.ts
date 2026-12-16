/**
 * Allow for phones on the Mousse ID account, on the daemon side (account trust §15): the helper's `approval` of kind
 * `account` becomes a card in `netEngine.status`'s `approvals`; Allow, Not now and Block go out as `approval.answer`
 * with the role of the level picked; `approval.ended` takes the card away; `account.pending` lists waiting phones,
 * whose card Allow… shows again; `account.auto_allow` is the setting. The helper is stubbed at its app channel; the
 * shapes are the helper's at mousse-net 5619268 (`plus/account.rs`, `app/engine_ops.rs`, `app/pairing.rs`).
 */
import { describe, expect, it, vi } from 'vitest'
import { engineLimits } from '../../src/mms/netEngine/limits'
import { accessPreset, type AccessPresetFields } from '../../src/shared/net/accessPresets'
import { NetError } from '../../src/shared/net'
import { EngineAccount, type AccountPort } from '../../src/mms/netEngine/account'
import { roleForLevel } from '../../src/mms/netEngine/roles'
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
const ACTIVE = { state: 'active', account: 'ab', epoch: 1, sequence: 1, notAfter: 1_900_000_000_000, autoAllow: null }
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
    role: (access) => roleForLevel({ ...(access ?? accessPreset('work').fields), blocked: false }),
    saveLevel: (identity, access) => calls.push(`saveLevel ${identity.slice(0, 4)} ${roleForLevel({ ...access, blocked: false })}`),
    allowed: () => calls.push('allowed')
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
    expect(account.approvals()).toEqual([CARD])
  })

  it.each(['allowed', 'denied', 'not_now', 'left'])('goes on approval.ended %s', async (reason) => {
    const { account, h } = await setup()
    h.emit({ ev: 'approval', ...CARD })
    h.emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason })
    expect(account.approvals()).toEqual([])
  })
})

describe('the answers', () => {
  it('Allow saves the level, then sends the role it gives, and writes the row', async () => {
    const { account, h, calls } = await setup()
    h.emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('full').fields)
    expect(calls).toEqual([
      `saveLevel aaaa owner`,
      `answer ${JSON.stringify({ request: REQUEST, yes: true, role: 'owner' })}`,
      'allowed'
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
    expect(account.approvals()).toEqual([CARD])
    h.emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'not_now' })
    await settle()
    expect(account.approvals()).toEqual([])
    expect(account.view().account?.phones[0]).toMatchObject({ id: ID, waiting: REQUEST })
    account.reopen(REQUEST)
    // Opened again: marked, so a window that closed it shows it again.
    expect(account.approvals()).toEqual([{ ...CARD, opened: expect.any(Number) }])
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
      expect(account.approvals()).toEqual([CARD])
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

  it('an allowed phone shows the level its grant role gives', async () => {
    const { account } = await setup({ 'grants.list': { grants: [{ identity: ID, source: 'account', role: 'view' }] } })
    expect(account.view().account?.phones[0]).toMatchObject({ id: ID, level: 'view' })
    expect(account.view().account?.phones[0]).not.toHaveProperty('waiting')
  })
})

describe('auto-allow', () => {
  it('is off (null) by default, and on with the role of the level picked', async () => {
    const { account, h } = await setup({ 'account.auto_allow': (fields) => ({ autoAllow: fields.role }) })
    expect(account.view().account?.autoAllow).toBeNull()
    await account.setAutoAllow(accessPreset('view').fields)
    expect(h.sent('account.auto_allow')).toEqual([{ role: 'view' }])
    expect(account.view().account?.autoAllow).toBe('view')
    await account.setAutoAllow(null)
    expect(h.sent('account.auto_allow').at(-1)).toEqual({ role: null })
    expect(account.view().account?.autoAllow).toBeNull()
  })

  it('account_off hides the setting and says so', async () => {
    const { account } = await setup({ 'account.auto_allow': helperError('account_off') })
    await expect(account.setAutoAllow(accessPreset('work').fields)).rejects.toThrow(
      'Phones on your Mousse ID account are off on this computer.'
    )
    expect(account.view().account).not.toHaveProperty('autoAllow')
  })

  it('a setting the helper could not save says so as a setting, not as an answer', async () => {
    const { account } = await setup({ 'account.auto_allow': helperError('store_failed') })
    await expect(account.setAutoAllow(accessPreset('work').fields)).rejects.toThrow(
      "This computer couldn't save that setting. Try again."
    )
  })

  it('a helper that does not say autoAllow shows no setting', async () => {
    const { account } = await setup({ 'account.status': { state: 'active' } })
    expect(account.view().account).not.toHaveProperty('autoAllow')
  })
})

describe('auto-allow starts on at Full control (owner, 2026-12-16)', () => {
  /**
   * A helper that keeps the setting as the real one does: on, the waiting phone holds a grant with its role; off, it
   * waits. `settled` is the daemon's record that the setting was settled on this computer.
   */
  async function start(
    options: {
      settled?: boolean
      autoAllow?: string | null
      state?: string
      fail?: number
      card?: boolean
      /** The helper's store_failed: the setting changed in memory, not on disk. */
      unsaved?: boolean
      /** This computer's record of the setting can't be written. */
      unrecorded?: boolean
      /** The owner's own choice, sent as the first read starts; its reply waits for `answer()`. */
      owner?: AccessPresetFields
    } = {}
  ) {
    let answer = () => {}
    let autoAllow = options.autoAllow ?? null
    let failures = options.fail ?? 0
    let settled = options.settled ?? false
    const h = helper({
      'account.status': () => ({ ...ACTIVE, state: options.state ?? 'active', autoAllow }),
      'account.devices': { members: [MEMBER] },
      'account.pending': () => ({ pending: autoAllow ? [] : [CARD] }),
      'grants.list': () => ({ grants: autoAllow ? [{ source: 'account', identity: ID, role: autoAllow }] : [] }),
      'account.auto_allow': (fields) => {
        if (failures-- > 0) return helperError('store_failed')
        autoAllow = (fields.role as string | null) ?? null
        if (options.unsaved) return helperError('store_failed')
        if (options.owner && fields.role !== 'owner')
          return new Promise<Json>((resolve) => (answer = () => resolve({ autoAllow }))) as unknown as Json
        return { autoAllow }
      }
    })
    const port: AccountPort = {
      role: (access) => roleForLevel({ ...(access ?? accessPreset('work').fields), blocked: false }),
      saveLevel: () => undefined,
      allowed: () => undefined,
      autoAllowSettled: () => settled,
      settleAutoAllow: () => {
        settled = true
        return !options.unrecorded
      }
    }
    const account = new EngineAccount(() => undefined)
    account.connect(port)
    account.attach(h.stub)
    const owner = options.owner ? account.setAutoAllow(options.owner) : undefined
    // The helper announces a waiting phone as soon as the account is active, ahead of the daemon's first read.
    let early: unknown[] | undefined
    if (options.card) {
      h.emit({ ev: 'approval', ...CARD })
      early = account.approvals()
    }
    await settle()
    return { account, h, settled: () => settled, early, owner, answer: () => answer() }
  }

  it('turns on at Full control the first time the account is active, so the phone is in with no card', async () => {
    const { account, h, settled } = await start()
    expect(h.sent('account.auto_allow')).toEqual([{ role: 'owner' }])
    expect(settled()).toBe(true)
    expect(account.view().account?.autoAllow).toBe('owner')
    expect(account.view().account?.phones[0]).toMatchObject({ id: ID, level: 'full' })
    expect(account.view().account?.phones[0]).not.toHaveProperty('waiting')
    expect(account.approvals()).toEqual([])
  })

  it('never shows the Allow card the helper raised before the default turned on', async () => {
    const { account, early } = await start({ card: true })
    expect(early).toEqual([])
    expect(account.approvals()).toEqual([])
    expect(account.view().account?.autoAllow).toBe('owner')
  })

  it('shows that card once the default could not be turned on, and at once when already settled', async () => {
    const failed = await start({ card: true, fail: 1 })
    expect(failed.early).toEqual([])
    expect(failed.account.approvals()).toEqual([CARD])
    const settledBefore = await start({ card: true, settled: true })
    expect(settledBefore.early).toEqual([CARD])
  })

  it('stays off once the owner turned it off, across a new helper', async () => {
    const first = await start()
    await first.account.setAutoAllow(null)
    expect(first.settled()).toBe(true)
    const again = await start({ settled: true })
    expect(again.h.sent('account.auto_allow')).toEqual([])
    expect(again.account.view().account?.phones[0]).toMatchObject({ waiting: REQUEST })
  })

  it('an owner who turns it on at another level keeps that level', async () => {
    const { h } = await start({ autoAllow: 'work' })
    expect(h.sent('account.auto_allow')).toEqual([])
  })

  it('never sends the default behind an owner choice still waiting for its reply', async () => {
    const run = await start({ owner: accessPreset('view').fields })
    run.answer()
    await run.owner
    await settle()
    expect(run.h.sent('account.auto_allow')).toEqual([{ role: 'view' }])
    expect(run.account.view().account?.autoAllow).toBe('view')
  })

  it("refuses an owner's choice whose record can't be saved, so a restart can't undo it", async () => {
    const { account, h } = await start({ autoAllow: 'work', unrecorded: true })
    await expect(account.setAutoAllow(null)).rejects.toThrow("This computer couldn't save that setting. Try again.")
    expect(h.sent('account.auto_allow')).toEqual([])
  })

  it('a default the helper holds but could not save is still owed: a read of it records nothing', async () => {
    const { h, settled } = await start({ unsaved: true })
    h.emit({ ev: 'account' })
    await settle()
    expect(settled()).toBe(false)
  })

  it('a default the helper could not save is tried again at the next read, and not recorded meanwhile', async () => {
    const { account, h, settled } = await start({ fail: 1 })
    expect(settled()).toBe(false)
    expect(account.view().account?.autoAllow).toBeNull()
    h.emit({ ev: 'account' })
    await settle()
    expect(h.sent('account.auto_allow')).toEqual([{ role: 'owner' }, { role: 'owner' }])
    expect(settled()).toBe(true)
    expect(account.view().account?.autoAllow).toBe('owner')
  })

  it('waits for an active account: off or stale, nothing is turned on', async () => {
    for (const state of ['off', 'stale']) {
      const { h, settled } = await start({ state })
      expect(h.sent('account.auto_allow')).toEqual([])
      expect(settled()).toBe(false)
    }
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
    expect(calls.at(-2)).toBe(`answer ${JSON.stringify({ request: REQUEST, yes: true, role: 'work' })}`)
  })
})

describe('the row an allowed phone gets (pairing)', () => {
  /** EnginePairing over a stubbed store and helper: what reconciling the helper's grants writes, and the levels saved. */
  async function reconcile(
    grants: Json[],
    reserved: Record<string, string> = {},
    saveFails = false,
    /** Nodes with a saved level (the store's `net_node_policy`); a reservation alone is not one. */
    saved = new Set<string>()
  ) {
    const { EnginePairing } = await import('../../src/mms/netEngine/pairing')
    const rows: Array<{ localId: string; endpoint: string; grant: string }> = []
    const levels: Array<[string, string]> = []
    const order: string[] = []
    const peers = {
      holdsGrant: (grant: string) => rows.some((row) => row.grant === grant),
      byEndpoint: (endpoint: string) => rows.find((row) => row.endpoint === endpoint),
      reserved: (key: string | undefined) => (key ? reserved[key] : undefined),
      pendingAccess: (key: string) => (reserved[key] ??= `node-reserved-${key.slice(0, 12)}`),
      add: (row: { endpoint: string; grant: string }, reservedFor?: string) => {
        order.push('row')
        const added = { ...row, localId: (reservedFor && reserved[reservedFor]) || `node-${rows.length + 1}` }
        rows.push(added)
        return added
      },
      directChoiceByGrant: () => undefined,
      all: () => rows
    }
    const pairing = new EnginePairing({
      peers,
      helper: () => ({ request: async () => ({ grants }), claim: () => undefined, has: () => true }),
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

  it('auto-allowed (no level picked here): takes the level its role gives, so following the role keeps it', async () => {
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

describe('an allowed phone’s level follows its grant at once (release E2E 2)', () => {
  it('reads the account again on grant.role_changed, not at the next list', async () => {
    let role = 'work'
    const { account, h } = await setup({ 'grants.list': () => ({ grants: [{ identity: ID, source: 'account', role }] }) })
    expect(account.view().account?.phones[0]).toMatchObject({ level: 'work' })
    role = 'owner'
    h.emit({ ev: 'grant.role_changed', grant: 7, identity: ID, role: 'owner', revision: 2 })
    await settle()
    expect(account.view().account?.phones[0]).toMatchObject({ level: 'full' })
  })

  it('refresh() reads it again and resolves once read', async () => {
    let role = 'view'
    const { account } = await setup({ 'grants.list': () => ({ grants: [{ identity: ID, source: 'account', role }] }) })
    role = 'owner'
    await account.refresh()
    expect(account.view().account?.phones[0]).toMatchObject({ level: 'full' })
  })

  it('shows a phone as blocked only when the helper says so (a member\'s blocked)', async () => {
    const plain = await setup()
    expect(plain.account.view().account?.phones[0]).not.toHaveProperty('blocked')
    const said = await setup({ 'account.devices': { members: [{ ...MEMBER, blocked: true }] } })
    expect(said.account.view().account?.phones[0]).toMatchObject({ blocked: true })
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
    expect(account.approvals()).toEqual([CARD])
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
