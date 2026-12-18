/**
 * One Allow for chosen computers, on the daemon side (account trust §16): with a helper that lists
 * `account-shared-allow`, the card offers the account's other computers ("Also allow on") and Allow names the ticked
 * ones in `approval.answer {computers}`; a phone another computer allowed (`approval.ended {reason: "allowed", by}`)
 * gets its level saved here as a local Allow's is, and a notice names that computer; `account.shared {state: "failed"}`
 * says the other computers still ask; this computer's name goes out with `account.label`; and "Accept phone approvals
 * from your other computers" is `account.accept_shared` / `account.status.acceptShared`. The helper is stubbed at its
 * app channel with the shapes of mousse-net#131 (`feat/account-shared-allow` at 7edaf45); `account.status.sharedAllow` is
 * the live field that PR is adding (name as briefed, not yet in it).
 */
import { describe, expect, it } from 'vitest'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { NetError } from '../../src/shared/net'
import { accountLabel, EngineAccount, type AccountPort } from '../../src/mms/netEngine/account'
import { shortDeviceId } from '../../src/mms/netEngine/pairing'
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
const STUDIO = { identity: 'c1'.repeat(65), kind: 'computer', platform: 'macOS arm64', endpoint: 'c1'.repeat(16), label: 'Studio' }
const LAPTOP = { identity: 'd2'.repeat(65), kind: 'computer', platform: 'windows x64', endpoint: 'd2'.repeat(16) }
const PHONE = { identity: ID, kind: 'client', platform: 'android', endpoint: 'bb'.repeat(16) }
const ACTIVE = { state: 'active', acceptShared: true }
const SHARED = ['account-access', 'account-shared-allow']
const helperError = (code: string) => new NetError('bad_request', code, { details: { helper: code } })

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** An account module over a stubbed helper with a phone and two other computers on the account. */
async function setup(options: { replies?: Record<string, Reply>; features?: string[]; name?: () => string } = {}) {
  const requests: Array<[string, Json]> = []
  const listeners = new Set<(event: Json) => void>()
  const replies: Record<string, Reply> = {
    'account.status': ACTIVE,
    'account.devices': { members: [PHONE, STUDIO, LAPTOP] },
    'account.pending': { pending: [] },
    'grants.list': { grants: [] },
    ...options.replies
  }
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
    features: () => options.features ?? SHARED
  }
  const calls: string[] = []
  const port: AccountPort = {
    role: (access) => roleForLevel({ ...(access ?? accessPreset('work').fields), blocked: false }),
    saveLevel: (identity, access) => calls.push(`saveLevel ${identity.slice(0, 4)} ${roleForLevel({ ...access, blocked: false })}`),
    label: options.name ?? (() => 'Desk (Work)')
  }
  const account = new EngineAccount(() => undefined)
  account.connect(port)
  account.attach(stub as unknown as EngineHelper)
  await settle()
  return {
    account,
    calls,
    sent: (op: string) => requests.filter(([name]) => name === op).map(([, fields]) => fields),
    emit: async (event: Json) => {
      for (const listener of listeners) listener(event)
      await settle()
    }
  }
}

describe('Also allow on', () => {
  it('lists the other computers: their name, else their platform’s, and short device id', async () => {
    const { account } = await setup()
    expect(account.view().account?.computers).toEqual([
      { endpoint: STUDIO.endpoint, name: 'Studio', device: shortDeviceId(STUDIO.identity) },
      { endpoint: LAPTOP.endpoint, name: 'Windows PC', device: shortDeviceId(LAPTOP.identity) }
    ])
  })

  it('lists none for a helper without account-shared-allow', async () => {
    const { account } = await setup({ features: ['account-access'] })
    expect(account.view().account?.computers).toBeUndefined()
  })

  it('Allow names the ticked computers in approval.answer', async () => {
    const { account, emit, sent } = await setup()
    await emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('full').fields, [STUDIO.endpoint])
    expect(sent('approval.answer')).toEqual([{ request: REQUEST, yes: true, role: 'owner', computers: [STUDIO.endpoint] }])
  })

  it.each([
    ['a helper without the feature', ['account-access'], [STUDIO.endpoint]],
    ['no computer ticked', SHARED, []]
  ])('Allow names no computers with %s', async (_case, features, computers) => {
    const { account, emit, sent } = await setup({ features })
    await emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('work').fields, computers)
    expect(sent('approval.answer')).toEqual([{ request: REQUEST, yes: true, role: 'work' }])
  })
})

describe('a Plus that cannot take approvals (helper answers unsupported)', () => {
  /** The helper refuses an Allow naming computers (nothing allowed) and takes one without them. */
  const unsupported = {
    'approval.answer': (fields: Json) => (fields.computers ? helperError('unsupported') : { re: 1, shared: 0 })
  }
  const OTHER = { ...CARD, request: `account-${'ee'.repeat(32)}-${'ff'.repeat(16)}`, identity: 'ee'.repeat(32) }

  it('Allow is sent again without computers, so the phone is still let in here', async () => {
    const { account, emit, sent, calls } = await setup({ replies: unsupported })
    await emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('work').fields, [STUDIO.endpoint, LAPTOP.endpoint])
    expect(sent('approval.answer')).toEqual([
      { request: REQUEST, yes: true, role: 'work', computers: [STUDIO.endpoint, LAPTOP.endpoint] },
      { request: REQUEST, yes: true, role: 'work' }
    ])
    expect(calls).toEqual(['saveLevel aaaa work'])
    expect(account.approvals()).toEqual([])
  })

  it('says calmly that the other computers still ask, and offers them no more in this helper’s run', async () => {
    const { account, emit, sent } = await setup({ replies: unsupported })
    await emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('work').fields, [STUDIO.endpoint])
    expect(account.view().account?.notices).toEqual([
      { id: `shared-${REQUEST}`, kind: 'shared_failed', name: 'Android phone', at: expect.any(Number) }
    ])
    expect(account.view().account?.computers).toBeUndefined()
    // A window still holding the old list: the next Allow names no computers and goes through at once.
    await emit({ ev: 'approval', ...OTHER })
    await account.answer(OTHER.request, 'allow', accessPreset('work').fields, [STUDIO.endpoint])
    expect(sent('approval.answer').at(-1)).toEqual({ request: OTHER.request, yes: true, role: 'work' })
    expect(sent('approval.answer')).toHaveLength(3)
  })

  it('another failure of the Allow naming computers is not retried', async () => {
    const { account, emit, sent } = await setup({ replies: { 'approval.answer': helperError('no_request') } })
    await emit({ ev: 'approval', ...CARD })
    await expect(account.answer(REQUEST, 'allow', accessPreset('work').fields, [STUDIO.endpoint])).rejects.toThrow(
      "This phone isn't waiting anymore."
    )
    expect(sent('approval.answer')).toHaveLength(1)
  })

  it('account.status sharedAllow unsupported hides the computers, and an account event shows them again', async () => {
    let sharedAllow = 'unsupported'
    const { account, emit } = await setup({ replies: { 'account.status': () => ({ ...ACTIVE, sharedAllow }) } })
    expect(account.view().account?.computers).toBeUndefined()
    sharedAllow = 'supported'
    await emit({ ev: 'account' })
    expect(account.view().account?.computers?.map((c) => c.name)).toEqual(['Studio', 'Windows PC'])
    sharedAllow = 'unsupported'
    await emit({ ev: 'account' })
    expect(account.view().account?.computers).toBeUndefined()
  })

  it('after a refused Allow, only sharedAllow supported offers the computers again', async () => {
    let sharedAllow: string | undefined = 'unknown'
    const { account, emit } = await setup({
      replies: { ...unsupported, 'account.status': () => ({ ...ACTIVE, ...(sharedAllow ? { sharedAllow } : {}) }) }
    })
    await emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('work').fields, [STUDIO.endpoint])
    await emit({ ev: 'account' })
    expect(account.view().account?.computers).toBeUndefined()
    sharedAllow = undefined
    await emit({ ev: 'account' })
    expect(account.view().account?.computers).toBeUndefined()
    sharedAllow = 'supported'
    await emit({ ev: 'account' })
    expect(account.view().account?.computers).toHaveLength(2)
  })

  it.each(['unknown', undefined])('account.status sharedAllow %s keeps them', async (sharedAllow) => {
    const { account } = await setup({ replies: { 'account.status': { ...ACTIVE, ...(sharedAllow ? { sharedAllow } : {}) } } })
    expect(account.view().account?.computers).toHaveLength(2)
  })
})

describe('a phone another computer allowed', () => {
  it('saves the level its role gives, writes its row, and names the computer', async () => {
    const { account, emit, calls } = await setup()
    await emit({ ev: 'approval', ...CARD })
    await emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'allowed', role: 'view', by: STUDIO.endpoint })
    expect(calls).toEqual(['saveLevel aaaa view'])
    expect(account.approvals()).toEqual([])
    expect(account.view().account?.notices).toEqual([
      { id: `allowed-${REQUEST}`, kind: 'allowed_by', name: 'Android phone', by: 'Studio', at: expect.any(Number) }
    ])
  })

  it('names no computer when the one that allowed it set no name', async () => {
    const { account, emit } = await setup()
    await emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'allowed', role: 'work', by: LAPTOP.endpoint })
    expect(account.view().account?.notices?.[0]?.by).toBeUndefined()
  })

  it('saves nothing for an Allow without by (this computer’s own, saved when it was answered)', async () => {
    const { account, emit, calls } = await setup()
    await emit({ ev: 'approval', ...CARD })
    await emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'allowed', role: 'work' })
    expect(calls).toEqual([])
    expect(account.view().account?.notices).toBeUndefined()
  })

  it('a notice shows in the first window that claims it, and only there', async () => {
    const { account, emit } = await setup()
    await emit({ ev: 'approval.ended', kind: 'account', request: REQUEST, reason: 'allowed', role: 'work', by: STUDIO.endpoint })
    expect(account.claimNotice(`allowed-${REQUEST}`)).toEqual({ show: true })
    expect(account.claimNotice(`allowed-${REQUEST}`)).toEqual({ show: false })
    expect(account.view().account?.notices).toBeUndefined()
  })
})

describe('an approval that did not reach the other computers', () => {
  it('account.shared failed leaves a notice naming the phone', async () => {
    const { account, emit } = await setup()
    await emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('work').fields, [STUDIO.endpoint])
    await emit({ ev: 'account.shared', request: REQUEST, state: 'failed', error: 'forbidden' })
    expect(account.view().account?.notices).toEqual([
      { id: `shared-${REQUEST}`, kind: 'shared_failed', name: 'Android phone', at: expect.any(Number) }
    ])
  })

  it('account.shared sent reports that Plus received the approval', async () => {
    const { account, emit } = await setup()
    await emit({ ev: 'approval', ...CARD })
    await account.answer(REQUEST, 'allow', accessPreset('work').fields, [STUDIO.endpoint])
    await emit({ ev: 'account.shared', request: REQUEST, state: 'sent' })
    expect(account.view().account?.notices).toEqual([
      { id: `shared-${REQUEST}`, kind: 'shared_sent', name: 'Android phone', at: expect.any(Number) }
    ])
  })
})

describe('this computer’s name (account.label)', () => {
  it('goes out at the first read, and again only when it changes', async () => {
    let name = 'Desk (Work)'
    const { account, sent } = await setup({ name: () => name })
    expect(sent('account.label')).toEqual([{ label: 'Desk (Work)' }])
    await account.tellLabel()
    expect(sent('account.label')).toHaveLength(1)
    name = 'Studio desk (Work)'
    await account.tellLabel()
    expect(sent('account.label')).toEqual([{ label: 'Desk (Work)' }, { label: 'Studio desk (Work)' }])
  })

  it('is not sent to a helper without account-shared-allow', async () => {
    const { account, sent } = await setup({ features: ['account-access'] })
    await account.tellLabel()
    expect(sent('account.label')).toEqual([])
  })

  it('is tried again at the next account read after account_off, not on every status', async () => {
    let off = true
    const { account, sent } = await setup({ replies: { 'account.label': () => (off ? helperError('account_off') : {}) } })
    await account.tellLabel()
    expect(sent('account.label')).toHaveLength(1)
    off = false
    await account.refresh()
    await settle()
    expect(sent('account.label')).toHaveLength(2)
  })

  it.each([
    ['plain', 'Desk', 'Desk'],
    ['control characters become spaces, then trimmed', '\u0007Desk\nTwo\u0000', 'Desk Two'],
    ['cut at 64 bytes between characters', 'é'.repeat(40), 'é'.repeat(32)],
    ['nothing left', ' \t ', '']
  ])('accountLabel: %s', (_case, name, label) => {
    expect(accountLabel(name)).toBe(label)
  })
})

describe('Accept phone approvals from your other computers', () => {
  it('shows what account.status says, and absent when it says nothing', async () => {
    expect((await setup()).account.view().account?.acceptShared).toBe(true)
    const older = await setup({ replies: { 'account.status': { state: 'active' } } })
    expect(older.account.view().account?.acceptShared).toBeUndefined()
  })

  it('turning it off sends account.accept_shared and shows it off', async () => {
    const { account, sent } = await setup({ replies: { 'account.accept_shared': { acceptShared: false } } })
    await account.setAcceptShared(false)
    expect(sent('account.accept_shared')).toEqual([{ on: false }])
    expect(account.view().account?.acceptShared).toBe(false)
  })

  it('a failure to save says so in plain words', async () => {
    const { account } = await setup({ replies: { 'account.accept_shared': helperError('store_failed') } })
    await expect(account.setAcceptShared(false)).rejects.toThrow("This computer couldn't save that setting. Try again.")
  })
})

describe('the registered handlers', () => {
  async function handlers() {
    const methods = new Map<string, { validate: (p: unknown) => unknown; handle: (...args: unknown[]) => Promise<unknown> }>()
    const registry = { register: (m: { method: string }) => methods.set(m.method, m as never) }
    const { account, emit, sent } = await setup({ replies: { 'account.accept_shared': { acceptShared: false } } })
    await emit({ ev: 'approval', ...CARD })
    const engine = { plus: { account }, status: () => ({}) }
    registerNetEngineMethods(registry as unknown as DomainHandlerRegistry, () => engine as never)
    return { methods, sent }
  }

  it('netEngine.account.answer passes the computers ticked, and takes them only with allow', async () => {
    const { methods, sent } = await handlers()
    const answer = methods.get('netEngine.account.answer')!
    const work = accessPreset('work').fields
    expect(() => answer.validate({ request: REQUEST, choice: 'not_now', computers: [STUDIO.endpoint] })).toThrow()
    expect(() => answer.validate({ request: REQUEST, choice: 'allow', access: work, computers: ['nothex'] })).toThrow()
    await answer.handle({}, answer.validate({ request: REQUEST, choice: 'allow', access: work, computers: [LAPTOP.endpoint] }), {
      profileId: 'p1'
    })
    expect(sent('approval.answer')).toEqual([{ request: REQUEST, yes: true, role: 'work', computers: [LAPTOP.endpoint] }])
  })

  it('netEngine.account.acceptShared needs on', async () => {
    const { methods, sent } = await handlers()
    const method = methods.get('netEngine.account.acceptShared')!
    expect(() => method.validate({})).toThrow()
    await method.handle({}, method.validate({ on: false }), { profileId: 'p1' })
    expect(sent('account.accept_shared')).toEqual([{ on: false }])
  })
})
