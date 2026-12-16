/**
 * Mousse ID and "Remove on all my hosts" on the daemon side (Phase 4, M16 and M17): what the helper says on
 * `plus.*` and `removal.*` becomes `netEngine.status`, and the window's calls reach the helper through the
 * registered `netEngine.*` handlers. The helper is stubbed at its app channel (`request` and `onEvent`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net'
import { ENGINE_PLUS_VARIABLE, EnginePlus, PLUS_CODE_REJECTED, PLUS_FAILED, PLUS_WEB_ORIGINS_VARIABLE, PLUS_WRONG_PAGE } from '../../src/mms/netEngine/plus'
import { registerNetEngineMethods } from '../../src/mms/netEngine/registerMethods'
import type { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import type { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'

type Json = Record<string, unknown>

/** The helper's side: canned replies per op, every request kept, and events the test sends. */
function helper(replies: Record<string, Json | Error> = {}) {
  const requests: Array<[string, Json]> = []
  const listeners = new Set<(event: Json) => void>()
  const stub = {
    request: async (op: string, fields: Json = {}) => {
      requests.push([op, fields])
      const reply = replies[op]
      if (reply instanceof Error) throw reply
      return reply ?? {}
    },
    onEvent: (listener: (event: Json) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  return {
    stub: stub as unknown as EngineHelper,
    requests,
    sent: (op: string) => requests.filter(([name]) => name === op).map(([, fields]) => fields),
    emit: (event: Json) => {
      for (const listener of listeners) listener(event)
    }
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const LINKED = {
  configured: true,
  linked: true,
  url: 'https://plus.test',
  account: { plan: 'active', plan_id: 'free', period_ends_at: 1_800_000_000 },
  usage: { bulk: { allowance: 100, available: 40 }, interactive: { allowance: 50, available: 50 } }
}

// The rest of the file runs with Plus over the engine turned on.
beforeEach(() => {
  process.env[ENGINE_PLUS_VARIABLE] = '1'
})
afterEach(() => {
  delete process.env[ENGINE_PLUS_VARIABLE]
})

describe('Mousse ID over the engine: on by default, 0 turns it off', () => {
  it('reads the Plus state with no switch set', async () => {
    delete process.env[ENGINE_PLUS_VARIABLE]
    const h = helper({ 'plus.status': LINKED, 'removal.list': {} })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(h.requests.map(([op]) => op)).toContain('plus.status')
    expect(plus.view(() => undefined).plus).toMatchObject({ configured: true, linked: true })
  })

  it('sends the helper no Plus request, ignores its Plus events and shows no Plus state with 0', async () => {
    process.env[ENGINE_PLUS_VARIABLE] = '0'
    const h = helper({ 'plus.status': LINKED, 'removal.list': {} })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    h.emit({ ev: 'plus.status', ...LINKED })
    h.emit({ ev: 'plus.link' })
    await expect(plus.signIn()).rejects.toThrow("This build isn't set up for Mousse ID.")
    await expect(plus.refresh()).rejects.toThrow()
    await settle()
    expect(h.requests.map(([op]) => op).filter((op) => op.startsWith('plus.'))).toEqual([])
    expect(plus.view(() => undefined).plus).toBeUndefined()
  })
})

describe('EnginePlus', () => {
  it('reads what is used of each allowance and when the allowances reset', async () => {
    const h = helper({
      'plus.status': {
        ...LINKED,
        account: { plan: 'none' },
        usage: {
          period_ends_at: 1_800_000_000,
          bulk: { allowance: 100, used: 85, available: 15 },
          interactive: { allowance: 50, used: 10, available: 40 }
        }
      },
      'removal.list': {}
    })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(plus.view().plus).toMatchObject({
      plan: 'none',
      usageResetsAt: 1_800_000_000,
      bulk: { allowance: 100, used: 85, available: 15 },
      interactive: { allowance: 50, used: 10, available: 40 }
    })
  })

  it('reads the account and removals when the helper says hello', async () => {
    const h = helper({
      'plus.status': LINKED,
      'removal.list': {
        removals: [{ id: 'r1', host: 'h1', removed: 'x1', name: 'Phone', grant: 4, state: 'sent' }],
        asks: [{ identity: 'x1', name: 'Phone', host: 'h2', grant: 9 }]
      }
    })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    const view = plus.view((id) => (id === 'h1' ? 'Studio' : undefined))
    expect(view.plus).toMatchObject({ linked: true, plan: 'active', planId: 'free', bulk: { allowance: 100, available: 40 } })
    expect(view.plus?.usageResetsAt).toBeUndefined()
    expect(view.removals).toEqual([expect.objectContaining({ id: 'r1', state: 'sent', hostName: 'Studio' })])
    expect(view.removalAsks).toEqual([expect.objectContaining({ host: 'h2', grant: 9 })])
    expect(view.removalAsks![0]!.hostName).toBeUndefined()
  })

  it('pauses only the class the helper names, and resumes it, with no other state touched', async () => {
    const h = helper({ 'plus.status': LINKED })
    let changes = 0
    const plus = new EnginePlus(() => changes++)
    plus.attach(h.stub)
    await settle()
    h.emit({
      ev: 'plus.relay',
      interactive: { state: 'funded', bytes_left: 1000, lasts_secs: 7200 },
      bulk: { state: 'funded', bytes_left: 5000 }
    })
    h.emit({ ev: 'plus.relay.paused', class: 'bulk', paused: true })
    expect(plus.view().plus?.relay).toEqual({
      interactive: { state: 'funded', bytesLeft: 1000, lastsSecs: 7200 },
      bulk: { state: 'paused', bytesLeft: 5000 }
    })
    h.emit({ ev: 'plus.relay.paused', class: 'bulk', paused: false })
    expect(plus.view().plus?.relay?.bulk?.state).toBe('funded')
    expect(plus.view().plus?.plan).toBe('active')
    expect(changes).toBeGreaterThanOrEqual(3)
  })

  it('follows removal states and drops an ask once answered', async () => {
    const h = helper({
      'removal.ask.answer': {
        removals: [{ id: 'r2', host: 'h2', removed: 'x1', name: 'Phone', grant: 9, state: 'waiting' }]
      }
    })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    h.emit({ ev: 'removal.ask', identity: 'x1', name: 'Phone', host: 'h2', grant: 9 })
    h.emit({ ev: 'removal.ask', identity: 'x1', name: 'Phone', host: 'h2', grant: 9 })
    expect(plus.view().removalAsks).toHaveLength(1)
    await plus.answer('x1', 'h2', 9, true)
    expect(h.sent('removal.ask.answer')).toEqual([{ identity: 'x1', host: 'h2', grant: 9, yes: true }])
    expect(plus.view().removalAsks).toBeUndefined()
    h.emit({ ev: 'removal.state', id: 'r2', host: 'h2', removed: 'x1', name: 'Phone', grant: 9, state: 'done', result: 'stale' })
    expect(plus.view().removals).toEqual([expect.objectContaining({ id: 'r2', state: 'done', result: 'stale' })])
  })

  it("words the helper's Plus failures for the window", async () => {
    const notLinked = new NetError('internal', undefined, { details: { helper: 'not_linked' } })
    const h = helper({ 'plus.refresh': notLinked })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await expect(plus.refresh()).rejects.toThrow('Sign in to Mousse ID first.')
  })

  it('says one fixed line for a Plus failure it has no words for, never the helper’s reason', async () => {
    const h = helper({
      'plus.refresh': new NetError('internal', 'plus said: db shard 7 down', { details: { helper: 'plus_new_thing' } })
    })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await expect(plus.refresh()).rejects.toMatchObject({
      message: PLUS_FAILED,
      details: { reason: 'plus_new_thing' }
    })
  })

  it('does not say signed in from a paid relay state that comes before the Plus state', async () => {
    const h = helper({ 'plus.status': { ...LINKED, linked: false } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    h.emit({ ev: 'plus.relay', bulk: { state: 'funded', bytes_left: 5000 } })
    h.emit({ ev: 'plus.relay.paused', class: 'interactive', paused: true })
    expect(plus.view().plus).toBeUndefined()
    await settle()
    expect(plus.view().plus).toMatchObject({
      linked: false,
      relay: { bulk: { state: 'funded', bytesLeft: 5000 }, interactive: { state: 'paused' } }
    })
  })

  it('starts from nothing when a new helper says hello', async () => {
    const first = helper({
      'plus.status': LINKED,
      'removal.list': {
        removals: [{ id: 'r1', host: 'h1', removed: 'x1', name: 'Phone', grant: 4, state: 'sent' }],
        asks: [{ identity: 'x1', name: 'Phone', host: 'h2', grant: 9 }]
      }
    })
    const plus = new EnginePlus(() => undefined)
    plus.attach(first.stub)
    await settle()
    first.emit({ ev: 'plus.relay', bulk: { state: 'funded', bytes_left: 5000 } })
    expect(plus.view().removals).toHaveLength(1)
    // The new helper has not answered yet.
    const second = helper()
    ;(second.stub as unknown as { request: () => Promise<never> }).request = () => new Promise(() => undefined)
    plus.attach(second.stub)
    expect(plus.view()).toEqual({})
    // The old helper's events no longer count.
    first.emit({ ev: 'removal.ask', identity: 'x1', name: 'Phone', host: 'h3', grant: 2 })
    expect(plus.view()).toEqual({})
  })

  it('shows a sign-in code only with a page on the Plus address', async () => {
    const link = { user_code: 'WXYZ-1234', verify_url: 'https://elsewhere.test/link', expires_at: 99 }
    const h = helper({ 'plus.status': { configured: true, linked: false, url: 'https://plus.test', link } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(plus.view().plus?.link).toBeUndefined()
    h.emit({ ev: 'plus.status', configured: true, linked: false, link: { ...link, verify_url: 'https://plus.test/link' } })
    expect(plus.view().plus?.link).toEqual({ userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 99 })
  })
})

describe('the netEngine.* handlers for Plus and removals', () => {
  /** The registered handlers over one profile's engine: a paired device and the Plus state above. */
  function handlers() {
    const methods = new Map<string, { validate: (p: unknown) => unknown; handle: (...args: unknown[]) => Promise<unknown> }>()
    const registry = { register: (m: { method: string }) => methods.set(m.method, m as never) }
    const h = helper({
      'plus.status': { configured: true, linked: false, url: 'https://plus.test' },
      'plus.link.start': { user_code: 'WXYZ-1234', verify_url: 'https://plus.test/link', expires_at: 99 },
      'removal.plan': { hosts: [{ host: 'h1', name: 'Studio', grant: 4 }, { host: 'h2', name: 'Laptop' }] },
      'removal.confirm': {
        removals: [{ id: 'r1', host: 'h1', removed: 'x1', name: 'Phone', grant: 4, state: 'waiting' }]
      }
    })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    const engine = {
      plus,
      device: (node: string) => {
        if (node !== 'n1') throw new NetError('bad_request', 'No such device.')
        return { identity: 'x1', name: 'Phone' }
      },
      status: () => ({ ...plus.view() })
    }
    registerNetEngineMethods(registry as unknown as DomainHandlerRegistry, () => engine as never)
    const call = async (method: string, params: Json) => {
      const m = methods.get(method)!
      return m.handle({}, m.validate(params), { profileId: 'p1' })
    }
    return { h, call, methods }
  }

  /** Sign-in where Plus names `page`, with `MOUSSE_NET_ENGINE_PLUS_WEB_ORIGINS` set to `listed`: what it sent. */
  async function signInAt(page: string, listed?: string) {
    const sent: string[] = []
    const stub = {
      onEvent: () => () => undefined,
      request: async (op: string): Promise<Json> => {
        sent.push(op)
        return op === 'plus.link.start'
          ? { user_code: 'WXYZ-1234', verify_url: page, expires_at: 99 }
          : { configured: true, linked: false, url: 'https://plus.test' }
      }
    }
    const before = process.env[PLUS_WEB_ORIGINS_VARIABLE]
    if (listed === undefined) delete process.env[PLUS_WEB_ORIGINS_VARIABLE]
    else process.env[PLUS_WEB_ORIGINS_VARIABLE] = listed
    try {
      const plus = new EnginePlus(() => undefined)
      plus.attach(stub as unknown as EngineHelper)
      await settle()
      const result = await plus.signIn().then(
        (link) => ({ link }),
        (error: Error) => ({ error })
      )
      return { ...result, sent }
    } finally {
      if (before === undefined) delete process.env[PLUS_WEB_ORIGINS_VARIABLE]
      else process.env[PLUS_WEB_ORIGINS_VARIABLE] = before
    }
  }

  it('takes a sign-in page on the Plus address, or on a listed Plus website', async () => {
    expect((await signInAt('https://plus.test/link')).link?.verifyUrl).toBe('https://plus.test/link')
    const listed = await signInAt('https://account.plusweb.test/link', 'https://other.test, https://account.plusweb.test/')
    expect(listed.link?.verifyUrl).toBe('https://account.plusweb.test/link')
    expect(listed.sent).not.toContain('plus.link.cancel')
  })

  it('takes the default Plus website (dash.mousse.work) when no website is listed, and only over https', async () => {
    const page = await signInAt('https://dash.mousse.work/link')
    expect(page.link?.verifyUrl).toBe('https://dash.mousse.work/link')
    expect(page.sent).not.toContain('plus.link.cancel')
    expect((await signInAt('http://dash.mousse.work/link')).error?.message).toBe(PLUS_WRONG_PAGE)
    // A list replaces the default.
    expect((await signInAt('https://dash.mousse.work/link', 'https://other.test')).error?.message).toBe(PLUS_WRONG_PAGE)
  })

  it.each([
    ['a look-alike of the Plus address', 'https://plus.test.evil.example/link', undefined],
    ['a look-alike of a listed website', 'https://account.plusweb.test.evil.example/link', 'https://account.plusweb.test'],
    ['a listed website over http', 'http://account.plusweb.test/link', 'https://account.plusweb.test'],
    ['a website listed over http', 'http://account.plusweb.test/link', 'http://account.plusweb.test'],
    ['a website not listed', 'https://account.plusweb.test/link', undefined],
    ['the Plus address with a user name in it', 'https://someone@plus.test/link', undefined],
    ['a listed website with a password in it', 'https://a:b@account.plusweb.test/link', 'https://account.plusweb.test']
  ])('refuses %s, and cancels the sign-in the helper started', async (_name, page, listed) => {
    const result = await signInAt(page, listed)
    expect(result.error?.message).toBe(PLUS_WRONG_PAGE)
    expect(result.sent).toContain('plus.link.cancel')
  })

  it('starts sign-in and hands the window the code and the page to type it on', async () => {
    const { call } = handlers()
    expect(await call('netEngine.plus.signIn', {})).toEqual({
      userCode: 'WXYZ-1234',
      verifyUrl: 'https://plus.test/link',
      expiresAt: 99
    })
  })

  it('plans by the device row, and removes only on the hosts confirmed, with the grant id seen there', async () => {
    const { h, call } = handlers()
    expect(await call('netEngine.removeEverywhere.plan', { node: 'n1' })).toEqual({
      hosts: [
        { host: 'h1', name: 'Studio', grant: 4 },
        { host: 'h2', name: 'Laptop', grant: null }
      ]
    })
    expect(h.sent('removal.plan')).toEqual([{ identity: 'x1' }])
    const status = (await call('netEngine.removeEverywhere', { node: 'n1', hosts: [{ host: 'h1', grant: 4 }] })) as Json
    expect(h.sent('removal.confirm')).toEqual([{ identity: 'x1', name: 'Phone', hosts: [{ host: 'h1', grant: 4 }] }])
    expect(status.removals).toEqual([expect.objectContaining({ id: 'r1', host: 'h1' })])
  })

  it('refuses a removal without a grant id per host', () => {
    const { methods } = handlers()
    expect(() =>
      methods.get('netEngine.removeEverywhere')!.validate({ node: 'n1', hosts: [{ host: 'h1' }] })
    ).toThrow(/hosts/)
    expect(() => methods.get('netEngine.removeEverywhere')!.validate({ node: 'n1', hosts: [] })).toThrow(/hosts/)
    expect(() =>
      methods.get('netEngine.removeEverywhere.answer')!.validate({ identity: 'x1', host: 'h1', yes: true })
    ).toThrow(/grant/)
  })
})

describe('sign-in through the browser (design A.3, return links)', () => {
  const BROWSER_URL = 'https://dash.mousse.work/link/r/abc#v=verifier'
  const START = { user_code: 'WXYZ-1234', verify_url: 'https://plus.test/link', expires_at: 99, browser_url: BROWSER_URL }
  const STATUS = { configured: true, linked: false, url: 'https://plus.test' }

  it('hands the window the browser page from the start reply and the pending link', async () => {
    const h = helper({ 'plus.link.start': START, 'plus.status': { ...STATUS, link: START } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(await plus.signIn()).toEqual({ userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 99, browserUrl: BROWSER_URL })
    expect(plus.view().plus?.link).toEqual({ userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 99, browserUrl: BROWSER_URL })
    expect(h.sent('plus.link.cancel')).toHaveLength(0)
  })

  it('refuses, and cancels, a browser page off the Plus address and its websites', async () => {
    const evil = { ...START, browser_url: 'https://dash.mousse.work.evil.example/link/r/abc#v=x' }
    const h = helper({ 'plus.link.start': evil, 'plus.status': STATUS })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    await expect(plus.signIn()).rejects.toThrow(PLUS_WRONG_PAGE)
    expect(h.sent('plus.link.cancel')).toHaveLength(1)
  })

  it('sends a pasted code with plus.link.code, and words its failures', async () => {
    const h = helper({ 'plus.status': STATUS })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    await plus.submitCode(' abcd-efgh ')
    expect(h.sent('plus.link.code')).toEqual([{ code: 'abcd-efgh' }])
    for (const [code, line] of [
      ['bad_code', "That isn't a sign-in code. Copy it from the Mousse ID page and try again."],
      ['no_link', 'No sign-in is waiting for a code. Sign in again.'],
      ['code_rejected', PLUS_CODE_REJECTED]
    ]) {
      const failing = helper({ 'plus.link.code': new NetError('internal', 'x', { details: { helper: code } }) })
      const other = new EnginePlus(() => undefined)
      other.attach(failing.stub)
      await expect(other.submitCode('ABCD-EFGH')).rejects.toMatchObject({ message: line, details: { reason: code } })
    }
  })

  it('marks a code Plus refused on the pending link until the next code or start, and reads the linked account', async () => {
    let status: Json = { ...STATUS, link: START }
    const stub = {
      onEvent: (listener: (event: Json) => void) => ((emit = listener), () => undefined),
      request: async (op: string): Promise<Json> => (op === 'plus.status' ? status : {})
    }
    let emit: (event: Json) => void = () => undefined
    const plus = new EnginePlus(() => undefined)
    plus.attach(stub as unknown as EngineHelper)
    await settle()
    emit({ ev: 'plus.link', state: 'code_rejected' })
    await settle()
    expect(plus.view().plus?.codeRejected).toBe(true)
    await plus.submitCode('ABCD-EFGH')
    expect(plus.view().plus?.codeRejected).toBeUndefined()
    status = { ...STATUS, linked: true, link_result: 'approved', linked_account: 'ada@example.com' }
    emit({ ev: 'plus.link', state: 'approved', linked_account: 'ada@example.com' })
    await settle()
    expect(plus.view().plus).toMatchObject({ linked: true, linkedAccount: 'ada@example.com' })
    expect(plus.view().plus?.codeRejected).toBeUndefined()
  })

  it.each([
    ['plus_key_create', "Couldn't save the Mousse ID key in the system keyring. Try again."],
    ['plus_key_load', "Couldn't read the Mousse ID key from the system keyring. Try again."],
    ['plus_key_sign', PLUS_FAILED]
  ])('keeps the local reason %s and says a specific line where there is one', async (local, line) => {
    const h = helper({ 'plus.link.start': new NetError('internal', 'keyring said no', { details: { helper: 'local', local } }) })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await expect(plus.signIn()).rejects.toMatchObject({ message: line, details: { reason: 'local', local } })
  })

  it('takes netEngine.plus.code only with a code', async () => {
    const methods = new Map<string, { validate: (p: unknown) => unknown }>()
    registerNetEngineMethods({ register: (m: { method: string }) => methods.set(m.method, m as never) } as unknown as DomainHandlerRegistry, () => ({}) as never)
    const m = methods.get('netEngine.plus.code')!
    expect(() => m.validate({})).toThrow('needs code')
    expect(() => m.validate({ code: 'x'.repeat(65) })).toThrow('too long')
    expect(m.validate({ code: 'ABCD-EFGH' })).toEqual({ code: 'ABCD-EFGH' })
  })
})

describe('sign out after Plus unlinked this computer already (mousse-net 85b9e04, already_unlinked)', () => {
  it('ends signed out, with no error', async () => {
    let linked = true
    const listeners = new Set<(event: Json) => void>()
    const stub = {
      onEvent: (listener: (event: Json) => void) => (listeners.add(listener), () => listeners.delete(listener)),
      request: async (op: string): Promise<Json> => {
        if (op === 'plus.status') return { ...LINKED, linked, ...(linked ? {} : { link_result: 'unlinked' }) }
        if (op === 'plus.unlink') {
          // Plus answered 401: the helper clears the link here, answers success and says so in the event.
          linked = false
          for (const listener of listeners) listener({ ev: 'plus.link', state: 'unlinked', already_unlinked: true })
          return {}
        }
        return {}
      }
    }
    const plus = new EnginePlus(() => undefined)
    plus.attach(stub as unknown as EngineHelper)
    await settle()
    expect(plus.view().plus?.linked).toBe(true)
    await expect(plus.signOut()).resolves.toBeUndefined()
    await settle()
    expect(plus.view().plus).toMatchObject({ linked: false })
    expect(plus.view().plus?.codeRejected).toBeUndefined()
  })
})

describe('the Mousse ID profile (mousse-net #128)', () => {
  const PROFILE = { username: 'ada.l-1', avatarUrl: 'https://cdn.example/avatars/7f3a.webp', revision: 7 }

  it('reads the username and picture from plus.status', async () => {
    const h = helper({ 'plus.status': { ...LINKED, linked_account: 'ada@example.com', profile: PROFILE } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(plus.view().plus).toMatchObject({ linkedAccount: 'ada@example.com', profile: PROFILE })
  })

  it('shows no profile with a helper that sends none, or a null one', async () => {
    for (const profile of [undefined, null, {}, { username: null, avatarUrl: null, revision: 1 }]) {
      const h = helper({ 'plus.status': { ...LINKED, ...(profile === undefined ? {} : { profile }) } })
      const plus = new EnginePlus(() => undefined)
      plus.attach(h.stub)
      await settle()
      expect(plus.view().plus?.linked).toBe(true)
      expect(plus.view().plus?.profile).toBeUndefined()
    }
  })

  it('keeps only an https picture', async () => {
    for (const avatarUrl of ['http://cdn.example/a.png', 'javascript:alert(1)', 'data:image/png;base64,AA', 'https://u:p@cdn.example/a.png', 'not a url']) {
      const h = helper({ 'plus.status': { ...LINKED, profile: { username: 'ada', avatarUrl, revision: 1 } } })
      const plus = new EnginePlus(() => undefined)
      plus.attach(h.stub)
      await settle()
      expect(plus.view().plus?.profile).toEqual({ username: 'ada', revision: 1 })
    }
  })

  it('follows a newer plus.profile event and drops an older one', async () => {
    const changes: number[] = []
    const h = helper({ 'plus.status': { ...LINKED, profile: PROFILE } })
    const plus = new EnginePlus(() => changes.push(1))
    plus.attach(h.stub)
    await settle()
    h.emit({ ev: 'plus.profile', username: 'ada', avatarUrl: 'https://cdn.example/new.png', revision: 8 })
    expect(plus.view().plus?.profile).toEqual({ username: 'ada', avatarUrl: 'https://cdn.example/new.png', revision: 8 })
    h.emit({ ev: 'plus.profile', username: 'old', avatarUrl: null, revision: 3 })
    expect(plus.view().plus?.profile?.username).toBe('ada')
  })

  it('ignores a plus.profile event while signed out', async () => {
    const h = helper({ 'plus.status': { configured: true, linked: false, url: 'https://plus.test' } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    h.emit({ ev: 'plus.profile', ...PROFILE })
    expect(plus.view().plus?.profile).toBeUndefined()
  })
})
