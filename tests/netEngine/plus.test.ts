/**
 * Mousse ID and "Remove on all my hosts" on the daemon side (Phase 4, M16 and M17): what the helper says on
 * `plus.*` and `removal.*` becomes `netEngine.status`, and the window's calls reach the helper through the
 * registered `netEngine.*` handlers. The helper is stubbed at its app channel (`request` and `onEvent`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net'
import { ENGINE_PLUS_VARIABLE, EnginePlus, PLUS_WEB_ORIGINS_VARIABLE, PLUS_WRONG_PAGE } from '../../src/mms/netEngine/plus'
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

describe('EnginePlus', () => {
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

  it('distinguishes an unauthorized request from revocation of the link', async () => {
    const replies: Record<string, Json | Error> = { 'plus.status': LINKED }
    const h = helper(replies)
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    replies['plus.refresh'] = new NetError('forbidden', '', { details: { helper: 'unauthorized' } })
    await expect(plus.refresh()).rejects.toMatchObject({ details: { reason: 'unauthorized' } })
    expect(plus.view().plus?.linkState).toBe('Linked')

    replies['plus.status'] = { linked: false }
    h.emit({ ev: 'plus.link', state: 'unlinked', already_unlinked: true })
    expect(plus.view().plus).toMatchObject({ linkState: 'Revoked', linked: false })
    await settle()
    expect(plus.view().plus?.linkState).toBe('Revoked')
    await plus.signOut()
    expect(plus.view().plus?.linkState).toBe('SignedOut')
  })

  it('takes a cold-start link_state of revoked straight to Revoked', async () => {
    const h = helper({ 'plus.status': { configured: true, linked: false, url: 'https://plus.test', link_state: 'revoked' } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(plus.view().plus).toMatchObject({ linkState: 'Revoked', linked: false })
  })

  it('reads an older helper without link_state as signed out on a cold start', async () => {
    const h = helper({ 'plus.status': { configured: true, linked: false, url: 'https://plus.test' } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(plus.view().plus).toMatchObject({ linkState: 'SignedOut', linked: false })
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

  it('refuses, and cancels, a browser page off the Plus address and its websites', async () => {
    const evil = { ...START, browser_url: 'https://dash.mousse.work.evil.example/link/r/abc#v=x' }
    const h = helper({ 'plus.link.start': evil, 'plus.status': STATUS })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    await expect(plus.signIn()).rejects.toThrow(PLUS_WRONG_PAGE)
    expect(h.sent('plus.link.cancel')).toHaveLength(1)
  })
})

describe('the Mousse ID profile', () => {
  const PROFILE = { username: 'ada.l-1', avatarUrl: 'https://plus.test/v1/avatars/7f3a.webp', revision: 7 }
  const attached = async (status: Json, changed = () => undefined) => {
    const h = helper({ 'plus.status': status })
    const plus = new EnginePlus(changed)
    plus.attach(h.stub)
    await settle()
    return { h, plus }
  }

  it('reads the username and picture from plus.status', async () => {
    const { plus } = await attached({ ...LINKED, linked_account: 'ada@example.com', profile: PROFILE })
    expect(plus.view().plus).toMatchObject({ linkedAccount: 'ada@example.com', profile: PROFILE })
  })

  it('has no profile when the helper or Plus sends none, or an empty one', async () => {
    for (const profile of [undefined, null, {}, { username: null, avatarUrl: null, revision: 1 }]) {
      const { plus } = await attached({ ...LINKED, ...(profile === undefined ? {} : { profile }) })
      expect(plus.view().plus?.linked).toBe(true)
      expect(plus.view().plus?.profile).toBeUndefined()
    }
  })

  it('keeps only an https picture, or http on loopback for a local stand-in', async () => {
    for (const avatarUrl of ['http://plus.test/a.webp', 'http://10.0.0.2/a.webp', 'javascript:alert(1)', 'data:image/png;base64,AA', 'https://u:p@plus.test/a.webp', 'not a url']) {
      const { plus } = await attached({ ...LINKED, profile: { username: 'ada', avatarUrl, revision: 1 } })
      expect(plus.view().plus?.profile).toEqual({ username: 'ada', revision: 1 })
    }
    for (const avatarUrl of ['http://127.0.0.1:8080/v1/avatars/a.webp', 'http://localhost:8080/a.webp', 'http://[::1]:8080/a.webp']) {
      const { plus } = await attached({ ...LINKED, profile: { username: 'ada', avatarUrl, revision: 1 } })
      expect(plus.view().plus?.profile?.avatarUrl).toBe(avatarUrl)
    }
  })

  it('follows a newer plus.profile event and drops an older one', async () => {
    let changes = 0
    const { h, plus } = await attached({ ...LINKED, profile: PROFILE }, () => { changes++ })
    const before = changes
    h.emit({ ev: 'plus.profile', username: 'ada', avatarUrl: 'https://plus.test/v1/avatars/9b1c.webp', revision: 8 })
    expect(plus.view().plus?.profile).toEqual({ username: 'ada', avatarUrl: 'https://plus.test/v1/avatars/9b1c.webp', revision: 8 })
    expect(changes).toBe(before + 1)
    h.emit({ ev: 'plus.profile', username: 'old', avatarUrl: null, revision: 3 })
    expect(plus.view().plus?.profile?.username).toBe('ada')
  })

  it('ignores a profile while signed out', async () => {
    const { h, plus } = await attached({ configured: true, linked: false, url: 'https://plus.test', profile: PROFILE })
    expect(plus.view().plus?.profile).toBeUndefined()
    h.emit({ ev: 'plus.profile', ...PROFILE })
    expect(plus.view().plus?.profile).toBeUndefined()
  })
})

describe('choosing the Mousse ID picture', () => {
  const PROFILE = { username: 'ada', avatarUrl: 'https://plus.test/v1/avatars/lilac.webp', revision: 7 }
  const EMBER = 'https://plus.test/v1/avatars/ember.webp'
  /** `netEngine.plus.pictures` and `netEngine.plus.setPicture` as a window calls them, over a signed-in helper. */
  async function picker(replies: Record<string, Json | Error>) {
    const methods = new Map<string, { validate: (p: unknown) => unknown; handle: (...args: unknown[]) => Promise<unknown> }>()
    const registry = { register: (m: { method: string }) => methods.set(m.method, m as never) }
    const h = helper({ 'plus.status': { ...LINKED, profile: PROFILE }, ...replies })
    let changes = 0
    const plus = new EnginePlus(() => { changes++ })
    plus.attach(h.stub)
    await settle()
    registerNetEngineMethods(registry as unknown as DomainHandlerRegistry, () => ({ plus, status: () => plus.view() }) as never)
    const call = async (method: string, params: Json) => {
      const m = methods.get(method)!
      return m.handle({}, m.validate(params), { profileId: 'p1' }) as Promise<{ plus?: { profile?: unknown }; pictures?: unknown }>
    }
    return { h, plus, call, changes: () => changes }
  }

  it('saves the chosen default by its id and shows the new picture at once', async () => {
    const { h, call, changes } = await picker({ 'plus.profile.set': { profile: { username: 'ada', avatarUrl: EMBER, revision: 8 } } })
    const before = changes()
    const status = await call('netEngine.plus.setPicture', { id: 'ember' })
    expect(h.sent('plus.profile.set')).toEqual([{ avatar: 'ember' }])
    expect(status.plus?.profile).toEqual({ username: 'ada', avatarUrl: EMBER, revision: 8 })
    expect(changes()).toBeGreaterThan(before)
  })

  it('never rolls back a newer profile that arrived while the choice was saved', async () => {
    // The dashboard changed the picture again (revision 9) before this computer's answer (revision 8) came back.
    const { h, call } = await picker({ 'plus.profile.set': { profile: { username: 'ada', avatarUrl: EMBER, revision: 8 } } })
    h.emit({ ev: 'plus.profile', username: 'ada', avatarUrl: 'https://plus.test/v1/avatars/tide.webp', revision: 9 })
    const status = await call('netEngine.plus.setPicture', { id: 'ember' })
    expect(status.plus?.profile).toMatchObject({ avatarUrl: 'https://plus.test/v1/avatars/tide.webp', revision: 9 })
  })

  it('sends Plus only a default picture id', async () => {
    const { h, call } = await picker({})
    for (const id of [undefined, 5, '', 'Ember', '../avatars/x', 'ember\n', 'a'.repeat(65), 'https://plus.test/x.webp']) {
      await expect(call('netEngine.plus.setPicture', { id })).rejects.toMatchObject({ code: 'bad_request' })
    }
    expect(h.sent('plus.profile.set')).toHaveLength(0)
  })

  it('offers only defaults with an id and an address the window may load, in Plus order', async () => {
    const defaults = [
      { id: 'lilac', url: 'https://plus.test/v1/avatars/lilac.webp' },
      { id: 'sorbet', url: 'http://plus.test/v1/avatars/sorbet.webp' },
      { id: 'lagoon', url: 'javascript:alert(1)' },
      { id: 'honey', url: 'https://u:p@plus.test/v1/avatars/honey.webp' },
      { id: 'Cosmos', url: 'https://plus.test/v1/avatars/cosmos.webp' },
      { id: 'lilac', url: 'https://plus.test/v1/avatars/lilac-2.webp' },
      'tide',
      { id: 'ember', url: 'http://127.0.0.1:18788/v1/avatars/ember.webp' }
    ]
    const { call } = await picker({ 'plus.profile.defaults': { defaults } })
    expect((await call('netEngine.plus.pictures', {})).pictures).toEqual([
      { id: 'lilac', url: 'https://plus.test/v1/avatars/lilac.webp' },
      { id: 'ember', url: 'http://127.0.0.1:18788/v1/avatars/ember.webp' }
    ])
  })

  it('shows a refused choice as a plain line, never the words the helper or Plus used', async () => {
    for (const code of ['rate_limited', 'unavailable', 'forbidden', 'invalid', 'unreachable', 'not_linked', 'plus_error', 'bad_answer']) {
      const reason = `Plus answered ${code} (503) internal detail`
      const { call, plus } = await picker({ 'plus.profile.set': new NetError('internal', reason, { details: { helper: code, reason } }) })
      const refused = await call('netEngine.plus.setPicture', { id: 'ember' }).then(() => undefined, (error: Error) => error)
      expect(refused).toBeInstanceOf(Error)
      expect(refused!.message).not.toContain('internal detail')
      expect(refused!.message.length).toBeGreaterThan(0)
      expect(plus.view().plus?.profile).toEqual(PROFILE)
    }
  })
})
