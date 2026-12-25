/**
 * Mousse ID and "Remove on all my hosts" on the daemon side (Phase 4, M16 and M17): what the helper says on
 * `plus.*` and `removal.*` becomes `netEngine.status`, and the window's calls reach the helper through the
 * registered `netEngine.*` handlers. The helper is stubbed at its app channel (`request` and `onEvent`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NetError } from '../../src/shared/net'
import {
  ENGINE_PLUS_VARIABLE,
  EnginePlus,
  NO_PICTURES,
  PICTURE_NOT_OFFERED,
  PLUS_WEB_ORIGINS_VARIABLE,
  PLUS_WRONG_PAGE,
  readPlusState
} from '../../src/mms/netEngine/plus'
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
  state: 'connected',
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
    expect(plus.view().plus?.state).toBe('connected')

    replies['plus.status'] = { state: 'unlinked' }
    h.emit({ ev: 'plus.link', state: 'unlinked', already_unlinked: true })
    expect(plus.view().plus).toMatchObject({ state: 'unlinked', linkResult: 'revoked' })
    await settle()
    expect(plus.view().plus).toMatchObject({ state: 'unlinked', linkResult: 'revoked' })
    await plus.signOut()
    expect(plus.view().plus?.linkResult).toBeUndefined()
  })

  it('reads every Plus state the helper names, and anything else as unlinked', () => {
    expect(readPlusState({ state: 'unlinked' })).toEqual({ state: 'unlinked' })
    expect(readPlusState({ state: 'linking' })).toEqual({ state: 'linking' })
    expect(readPlusState({ state: 'connected' })).toEqual({ state: 'connected' })
    expect(readPlusState({ state: 'degraded' })).toEqual({ state: 'degraded' })
    expect(readPlusState({ state: 'offline', since: 1_700_000_000 })).toEqual({ state: 'offline', since: 1_700_000_000 })
    expect(readPlusState({ state: 'offline' })).toMatchObject({ state: 'offline', since: expect.any(Number) })
    expect(readPlusState({ state: 'Linked' })).toEqual({ state: 'unlinked' })
    expect(readPlusState({ link_state: 'linked' })).toEqual({ state: 'unlinked' })
  })

  it('follows plus.state, which carries the whole status: degraded, offline since a time and back', async () => {
    const h = helper({ 'plus.status': LINKED })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    h.emit({ ev: 'plus.state', ...LINKED, state: 'degraded', since: null })
    expect(plus.view().plus).toMatchObject({ state: 'degraded', plan: 'active' })
    h.emit({ ev: 'plus.state', ...LINKED, state: 'offline', since: 1_700_000_000 })
    expect(plus.view().plus).toMatchObject({ state: 'offline', since: 1_700_000_000, plan: 'active' })
    h.emit({ ev: 'plus.state', ...LINKED, state: 'connected', since: null })
    expect(plus.view().plus).toMatchObject({ state: 'connected', plan: 'active' })
    expect(plus.view().plus).not.toHaveProperty('since')
    expect(plus.linked()).toBe(true)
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
    const h = helper({ 'plus.status': { configured: true, state: 'linking', url: 'https://plus.test', link } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    expect(plus.view().plus?.link).toBeUndefined()
    h.emit({ ev: 'plus.status', configured: true, state: 'linking', link: { ...link, verify_url: 'https://plus.test/link' } })
    expect(plus.view().plus?.link).toEqual({ userCode: 'WXYZ-1234', verifyUrl: 'https://plus.test/link', expiresAt: 99 })
  })
})

describe('the netEngine.* handlers for Plus and removals', () => {
  /** The registered handlers over one profile's engine: a paired device and the Plus state above. */
  function handlers() {
    const methods = new Map<string, { validate: (p: unknown) => unknown; handle: (...args: unknown[]) => Promise<unknown> }>()
    const registry = { register: (m: { method: string }) => methods.set(m.method, m as never) }
    const h = helper({
      'plus.status': { configured: true, state: 'unlinked', url: 'https://plus.test' },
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
      removeDevice: async () => undefined,
      pairing: () => ({ refuseManaged: () => undefined }),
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
          : { configured: true, state: 'unlinked', url: 'https://plus.test' }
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
    ['the first listed Plus website', 'https://account.plusweb.test, https://other.test', 'https://account.plusweb.test'],
    ['the default Plus website when none is listed', undefined, 'https://dash.mousse.work'],
    ['the default Plus website when nothing listed is an https origin', 'http://account.plusweb.test', 'https://dash.mousse.work']
  ])('sends the dashboard links to %s, as sign-in does', async (_name, listed, dashboard) => {
    const before = process.env[PLUS_WEB_ORIGINS_VARIABLE]
    if (listed === undefined) delete process.env[PLUS_WEB_ORIGINS_VARIABLE]
    else process.env[PLUS_WEB_ORIGINS_VARIABLE] = listed
    try {
      const plus = new EnginePlus(() => undefined)
      plus.attach(helper({ 'plus.status': LINKED }).stub)
      await settle()
      expect(plus.view().plus?.dashboard).toBe(dashboard)
    } finally {
      if (before === undefined) delete process.env[PLUS_WEB_ORIGINS_VARIABLE]
      else process.env[PLUS_WEB_ORIGINS_VARIABLE] = before
    }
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
    const status = (await call('netEngine.remove', { node: 'n1', hosts: [{ host: 'h1', grant: 4 }] })) as Json
    expect(h.sent('removal.confirm')).toEqual([{ identity: 'x1', name: 'Phone', hosts: [{ host: 'h1', grant: 4 }] }])
    expect(status.removals).toEqual([expect.objectContaining({ id: 'r1', host: 'h1' })])
  })

  it('refuses a removal without a grant id per host', () => {
    const { methods } = handlers()
    expect(() =>
      methods.get('netEngine.remove')!.validate({ node: 'n1', hosts: [{ host: 'h1' }] })
    ).toThrow(/hosts/)
    expect(() => methods.get('netEngine.remove')!.validate({ node: 'n1', hosts: [] })).toThrow(/hosts/)
    expect(() =>
      methods.get('netEngine.removeEverywhere.answer')!.validate({ identity: 'x1', host: 'h1', yes: true })
    ).toThrow(/grant/)
  })
})

describe('sign-in through the browser (design A.3, return links)', () => {
  const BROWSER_URL = 'https://dash.mousse.work/link/r/abc#v=verifier'
  const START = { user_code: 'WXYZ-1234', verify_url: 'https://plus.test/link', expires_at: 99, browser_url: BROWSER_URL }
  const STATUS = { configured: true, state: 'unlinked', url: 'https://plus.test' }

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

  /** A picture address on plus.test exactly `length` characters long. */
  const longPicture = (length: number) => {
    const head = 'https://plus.test/v1/avatars/'
    return `${head}${'a'.repeat(length - head.length - '.webp'.length)}.webp`
  }

  it('reads the username and picture from plus.status', async () => {
    const { plus } = await attached({ ...LINKED, linked_account: 'ada@example.com', profile: PROFILE })
    expect(plus.view().plus).toMatchObject({ linkedAccount: 'ada@example.com', profile: PROFILE })
  })

  it('has no profile when the helper or Plus sends none, or an empty one', async () => {
    for (const profile of [undefined, null, {}, { username: null, avatarUrl: null, revision: 1 }]) {
      const { plus } = await attached({ ...LINKED, ...(profile === undefined ? {} : { profile }) })
      expect(plus.linked()).toBe(true)
      expect(plus.view().plus?.profile).toBeUndefined()
    }
  })

  // Pictures come only from the Plus this computer is signed in to: its address (`plus.status` `url`), or the default
  // Plus address, which Plus builds every picture address from. Each row is the Plus address, then the picture.
  it('keeps only a picture from the signed-in Plus', async () => {
    const refused: Array<[string, string]> = [
      ['https://plus.test', 'https://evil.example/v1/avatars/a.webp'],
      ['https://plus.test', 'https://plus.test.evil.example/a.webp'],
      ['https://plus.test', 'https://plus.test:8443/a.webp'],
      ['https://plus.test', 'http://plus.test/a.webp'],
      ['https://plus.test', 'http://127.0.0.1:8080/v1/avatars/a.webp'],
      ['https://plus.test', 'https://u:p@plus.test/a.webp'],
      ['https://plus.test', 'javascript:alert(1)'],
      ['https://plus.test', 'data:image/png;base64,AA'],
      ['https://plus.test', 'not a url'],
      ['http://127.0.0.1:8080', 'http://127.0.0.1:9090/v1/avatars/a.webp'],
      ['http://127.0.0.1:8080', 'http://localhost:8080/v1/avatars/a.webp'],
      // An address is at most 2048 characters.
      ['https://plus.test', longPicture(2049)]
    ]
    for (const [url, avatarUrl] of refused) {
      const { plus } = await attached({ ...LINKED, url, profile: { username: 'ada', avatarUrl, revision: 1 } })
      expect(plus.view().plus?.profile, `${avatarUrl} on ${url}`).toEqual({ username: 'ada', revision: 1 })
    }
    const kept: Array<[string, string]> = [
      ['https://plus.test', 'https://plus.test/v1/avatars/a.webp'],
      ['https://plus.test', 'https://api.mousse.work/v1/avatars/a.webp'],
      ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/v1/avatars/a.webp'],
      ['https://plus.test', longPicture(2048)]
    ]
    for (const [url, avatarUrl] of kept) {
      const { plus } = await attached({ ...LINKED, url, profile: { username: 'ada', avatarUrl, revision: 1 } })
      expect(plus.view().plus?.profile?.avatarUrl, `${avatarUrl} on ${url}`).toBe(avatarUrl)
    }
  })

  it('does not take back a newer profile with an older status of the same account', async () => {
    const NEWER = { username: 'ada', avatarUrl: 'https://plus.test/v1/avatars/9b1c.webp', revision: 8 }
    const rows: Array<[string, Json, unknown]> = [
      ['an older revision keeps the newer', { ...LINKED, linked_account: 'ada@example.com', profile: PROFILE }, NEWER],
      ['no profile keeps the newer', { ...LINKED, linked_account: 'ada@example.com' }, NEWER],
      ['a newer revision replaces it', { ...LINKED, linked_account: 'ada@example.com', profile: { ...PROFILE, revision: 9 } }, { ...PROFILE, revision: 9 }],
      ['another account shows its own', { ...LINKED, linked_account: 'bob@example.com', profile: PROFILE }, PROFILE],
      ['signed out shows none', { configured: true, linked: false, url: 'https://plus.test', profile: NEWER }, undefined]
    ]
    for (const [what, later, expected] of rows) {
      const { h, plus } = await attached({ ...LINKED, linked_account: 'ada@example.com', profile: PROFILE })
      h.emit({ ev: 'plus.profile', ...NEWER })
      h.emit({ ev: 'plus.status', ...later })
      expect(plus.view().plus?.profile, what).toEqual(expected)
    }
  })

  it('passes on what the stream says of the Groups, also when it spoke before the sign-in was read, and nothing after signing out', async () => {
    const h = helper({ 'plus.status': LINKED })
    const plus = new EnginePlus(() => {})
    const heard: unknown[] = []
    plus.onLinkChange((_gen, linked) => heard.push(linked ? 'signed in' : 'signed out'))
    plus.onGroups((word) => heard.push(word))
    plus.attach(h.stub)
    h.emit({ ev: 'plus.groups', state: 'connected', seq: 7 })
    await settle()
    // Said again after the sign-in: whoever starts over for the account hears it.
    expect(heard.at(-2)).toBe('signed in')
    expect(heard.at(-1)).toEqual({ live: true, seq: 7 })
    h.emit({ ev: 'plus.groups', state: 'disconnected' })
    expect(heard.at(-1)).toEqual({ live: false, seq: undefined })
    h.emit({ ev: 'plus.link', state: 'unlinked' })
    await settle()
    expect(heard.filter((word) => typeof word === 'object')).toHaveLength(3)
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

  // Plus gives a default picture whose image was replaced a new address without a new revision (mousse-plus
  // `profile-api.md`), and the helper says so with a plus.profile event at the same revision.
  it('shows a new picture address the helper sends at the same revision, and keeps it', async () => {
    const REDRAWN = 'https://plus.test/v1/avatars/c0de.webp'
    let changes = 0
    const { h, plus } = await attached({ ...LINKED, linked_account: 'ada@example.com', profile: PROFILE }, () => { changes++ })
    const before = changes
    h.emit({ ev: 'plus.profile', ...PROFILE, avatarUrl: REDRAWN })
    expect(plus.view().plus?.profile).toEqual({ ...PROFILE, avatarUrl: REDRAWN })
    expect(changes).toBe(before + 1)
    // The status the same refresh raises carries it too.
    h.emit({ ev: 'plus.status', ...LINKED, linked_account: 'ada@example.com', profile: { ...PROFILE, avatarUrl: REDRAWN } })
    expect(plus.view().plus?.profile?.avatarUrl).toBe(REDRAWN)
  })

  // Signed out, then signed in to another account: its status comes before its own profile is read. Rows with and
  // without the email Plus names the account by (a sign-in with a typed code names none).
  it('carries no profile of the account signed out of into the next one', async () => {
    const rows: Array<[string, Json, Json]> = [
      ['named accounts', { linked_account: 'ada@example.com' }, { linked_account: 'bob@example.com' }],
      ['unnamed accounts', {}, {}]
    ]
    for (const [what, first, next] of rows) {
      const { h, plus } = await attached({ ...LINKED, ...first, profile: PROFILE })
      expect(plus.view().plus?.profile, what).toEqual(PROFILE)
      h.emit({ ev: 'plus.state', configured: true, state: 'unlinked', url: 'https://plus.test' })
      expect(plus.view().plus?.profile, what).toBeUndefined()
      h.emit({ ev: 'plus.state', ...LINKED, ...next })
      expect(plus.linked(), what).toBe(true)
      expect(plus.view().plus?.profile, what).toBeUndefined()
      const BOB = { username: 'bob', avatarUrl: 'https://plus.test/v1/avatars/b0b0.webp', revision: 1 }
      h.emit({ ev: 'plus.profile', ...BOB })
      expect(plus.view().plus?.profile, what).toEqual(BOB)
    }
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
  const DEFAULTS = { defaults: [{ id: 'lilac', url: PROFILE.avatarUrl }, { id: 'ember', url: EMBER }] }
  type Reply = { plus?: { linked?: boolean; profile?: unknown }; pictures?: unknown }
  /** `netEngine.plus.pictures` and `netEngine.plus.setPicture` as a window calls them, over a signed-in helper. */
  async function picker(replies: Record<string, Json | Error>, request?: (op: string) => Promise<Json> | undefined) {
    const methods = new Map<string, { validate: (p: unknown) => unknown; handle: (...args: unknown[]) => Promise<unknown> }>()
    const registry = { register: (m: { method: string }) => methods.set(m.method, m as never) }
    const h = helper({ 'plus.status': { ...LINKED, linked_account: 'ada@example.com', profile: PROFILE }, 'plus.profile.defaults': DEFAULTS, ...replies })
    if (request) {
      const canned = h.stub.request.bind(h.stub)
      ;(h.stub as unknown as { request: (op: string, fields?: Json) => Promise<Json> }).request = (op, fields) => request(op) ?? canned(op, fields)
    }
    let changes = 0
    const plus = new EnginePlus(() => { changes++ })
    plus.attach(h.stub)
    await settle()
    registerNetEngineMethods(registry as unknown as DomainHandlerRegistry, () => ({ plus, status: () => plus.view() }) as never)
    const call = async (method: string, params: Json) => {
      const m = methods.get(method)!
      return m.handle({}, m.validate(params), { profileId: 'p1' }) as Promise<Reply>
    }
    return { h, plus, call, changes: () => changes }
  }

  it('saves the chosen default by its id and shows the new picture at once', async () => {
    const { h, call, changes } = await picker({ 'plus.profile.set': { profile: { username: 'ada', avatarUrl: EMBER, revision: 8 } } })
    await call('netEngine.plus.pictures', {})
    const before = changes()
    const status = await call('netEngine.plus.setPicture', { id: 'ember' })
    expect(h.sent('plus.profile.set')).toEqual([{ avatar: 'ember' }])
    expect(status.plus?.profile).toEqual({ username: 'ada', avatarUrl: EMBER, revision: 8 })
    expect(changes()).toBeGreaterThan(before)
  })

  it('never rolls back a newer profile that arrived while the choice was saved', async () => {
    // The dashboard changed the picture again (revision 9) before this computer's answer (revision 8) came back.
    const { h, call } = await picker({ 'plus.profile.set': { profile: { username: 'ada', avatarUrl: EMBER, revision: 8 } } })
    await call('netEngine.plus.pictures', {})
    h.emit({ ev: 'plus.profile', username: 'ada', avatarUrl: 'https://plus.test/v1/avatars/tide.webp', revision: 9 })
    const status = await call('netEngine.plus.setPicture', { id: 'ember' })
    expect(status.plus?.profile).toMatchObject({ avatarUrl: 'https://plus.test/v1/avatars/tide.webp', revision: 9 })
  })

  it('changes nothing when the answer comes after signing out, or into another account', async () => {
    const BOB = { username: 'bob', avatarUrl: 'https://plus.test/v1/avatars/tide.webp', revision: 2 }
    const rows: Array<[string, Json, unknown]> = [
      ['signed out', { configured: true, linked: false, url: 'https://plus.test' }, undefined],
      ['another account', { ...LINKED, linked_account: 'bob@example.com', profile: BOB }, BOB]
    ]
    for (const [what, meanwhile, expected] of rows) {
      let answer!: (reply: Json) => void
      const { h, plus, call } = await picker({}, (op) =>
        op === 'plus.profile.set' ? new Promise<Json>((resolve) => { answer = resolve }) : undefined
      )
      await call('netEngine.plus.pictures', {})
      const saving = call('netEngine.plus.setPicture', { id: 'ember' })
      await settle()
      h.emit({ ev: 'plus.status', ...meanwhile })
      answer({ profile: { username: 'ada', avatarUrl: EMBER, revision: 8 } })
      await saving
      expect(plus.view().plus?.profile, what).toEqual(expected)
    }
  })

  it('sends Plus only a default picture id it offered', async () => {
    const { h, call } = await picker({})
    for (const id of [undefined, 5, '', 'Ember', '../avatars/x', 'ember\n', 'a'.repeat(65), 'https://plus.test/x.webp']) {
      await expect(call('netEngine.plus.setPicture', { id })).rejects.toMatchObject({ code: 'bad_request' })
    }
    // A well-formed id, but none read yet, then one the last read did not offer.
    await expect(call('netEngine.plus.setPicture', { id: 'ember' })).rejects.toThrow(PICTURE_NOT_OFFERED)
    await call('netEngine.plus.pictures', {})
    await expect(call('netEngine.plus.setPicture', { id: 'tide' })).rejects.toThrow(PICTURE_NOT_OFFERED)
    expect(h.sent('plus.profile.set')).toHaveLength(0)
  })

  it('neither keeps nor answers a list read from a helper that restarted meanwhile', async () => {
    let answer!: (reply: Json) => void
    const { plus, call } = await picker({}, (op) =>
      op === 'plus.profile.defaults' ? new Promise<Json>((resolve) => { answer = resolve }) : undefined
    )
    const reading = call('netEngine.plus.pictures', {})
    await settle()
    const restarted = helper({ 'plus.status': { ...LINKED, linked_account: 'ada@example.com', profile: PROFILE } })
    plus.attach(restarted.stub)
    await settle()
    answer(DEFAULTS)
    await expect(reading).rejects.toThrow("The Mousse ID request didn't go through.")
    await expect(call('netEngine.plus.setPicture', { id: 'ember' })).rejects.toThrow(PICTURE_NOT_OFFERED)
    expect(restarted.sent('plus.profile.set')).toHaveLength(0)
  })

  it('offers only defaults with an id and an address from the signed-in Plus, in Plus order', async () => {
    const defaults = [
      { id: 'lilac', url: 'https://plus.test/v1/avatars/lilac.webp' },
      { id: 'sorbet', url: 'http://plus.test/v1/avatars/sorbet.webp' },
      { id: 'lagoon', url: 'javascript:alert(1)' },
      { id: 'honey', url: 'https://u:p@plus.test/v1/avatars/honey.webp' },
      { id: 'Cosmos', url: 'https://plus.test/v1/avatars/cosmos.webp' },
      { id: 'lilac', url: 'https://plus.test/v1/avatars/lilac-2.webp' },
      'tide',
      { id: 'glacier', url: 'https://evil.example/v1/avatars/glacier.webp' },
      { id: 'iris', url: 'http://127.0.0.1:18788/v1/avatars/iris.webp' },
      { id: 'ember', url: 'https://api.mousse.work/v1/avatars/ember.webp' }
    ]
    const { call } = await picker({ 'plus.profile.defaults': { defaults } })
    expect((await call('netEngine.plus.pictures', {})).pictures).toEqual([
      { id: 'lilac', url: 'https://plus.test/v1/avatars/lilac.webp' },
      { id: 'ember', url: 'https://api.mousse.work/v1/avatars/ember.webp' }
    ])
  })

  it('reads as one plain line when Plus offers no picture this computer may load', async () => {
    for (const defaults of [[], [{ id: 'glacier', url: 'https://evil.example/v1/avatars/glacier.webp' }]]) {
      const { call } = await picker({ 'plus.profile.defaults': { defaults } })
      await expect(call('netEngine.plus.pictures', {})).rejects.toThrow(NO_PICTURES)
    }
  })

  // Each refusal Plus or the helper can give a picture change, and the line a person reads for it (mousse-plus
  // profile-api.md has the codes). None shows the helper's own words.
  it('shows each refused choice as its own plain line', async () => {
    const lines: Array<[string, string]> = [
      ['rate_limited', 'Too many tries. Wait a moment.'],
      ['unavailable', 'Mousse ID is busy. Try again in a few seconds.'],
      ['forbidden', "This Mousse ID is closing, so its picture can't change."],
      ['invalid', "That picture isn't offered any more. Pick another."],
      ['unreachable', "Mousse ID can't be reached. Try again later."],
      ['not_linked', 'Sign in to Mousse ID first.'],
      ['plus_error', "The Mousse ID request didn't go through."],
      ['bad_answer', "The Mousse ID request didn't go through."]
    ]
    for (const [code, line] of lines) {
      const reason = `Plus answered ${code} (503) internal detail`
      const { call, plus } = await picker({ 'plus.profile.set': new NetError('internal', reason, { details: { helper: code, reason } }) })
      await call('netEngine.plus.pictures', {})
      await expect(call('netEngine.plus.setPicture', { id: 'ember' }), code).rejects.toThrow(line)
      expect(plus.view().plus?.profile).toEqual(PROFILE)
    }
  })

  it('takes a new username and shows it at once, unless this computer changed account meanwhile', async () => {
    const saved = { profile: { ...PROFILE, username: 'grace', revision: 8 } }
    const { h, call } = await picker({ 'plus.profile.set': saved })
    const status = await call('netEngine.plus.setUsername', { username: 'grace' })
    expect(h.sent('plus.profile.set')).toEqual([{ username: 'grace' }])
    expect(status.plus?.profile).toMatchObject({ username: 'grace', revision: 8 })

    let answer!: (reply: Json) => void
    const late = await picker({}, (op) =>
      op === 'plus.profile.set' ? new Promise<Json>((resolve) => { answer = resolve }) : undefined
    )
    const saving = late.call('netEngine.plus.setUsername', { username: 'grace' })
    await settle()
    late.h.emit({ ev: 'plus.status', configured: true, linked: false, url: 'https://plus.test' })
    answer(saved)
    await saving
    expect(late.plus.view().plus?.profile).toBeUndefined()
  })

  it('says why a username is refused, and passes on only a free name Plus could take', async () => {
    const { call } = await picker({ 'plus.profile.check': { available: false, reason: 'taken', suggestion: 'ada2' } })
    expect(await call('netEngine.plus.checkUsername', { username: 'ada' })).toEqual({ available: false, reason: 'taken', suggestion: 'ada2' })
    const odd = await picker({ 'plus.profile.check': { available: false, reason: 'because', suggestion: 'Not A Name' } })
    expect(await odd.call('netEngine.plus.checkUsername', { username: 'ada' })).toEqual({ available: false })
    for (const [details, line] of [
      [{ helper: 'taken' }, 'That username is taken.'],
      [{ helper: 'local', local: 'username_invalid' }, 'Use 3 to 24 letters, numbers, or single . _ - between them, starting with a letter.']
    ] as const) {
      const refused = await picker({ 'plus.profile.set': new NetError('internal', 'internal detail', { details }) })
      await expect(refused.call('netEngine.plus.setUsername', { username: 'ada' })).rejects.toThrow(line)
    }
  })

  it('uploads a photo whole, in parts the helper can read', async () => {
    const photo = Buffer.from(Array.from({ length: 100_001 }, (_, i) => i % 251)).toString('base64')
    const { h, call } = await picker({ 'plus.profile.avatar': { upload: 'u1' } })
    await call('netEngine.plus.setPhoto', { data: photo })
    const parts = h.sent('plus.profile.avatar') as Array<{ data: string; upload?: string; more?: boolean }>
    expect(Buffer.concat(parts.map((part) => Buffer.from(part.data, 'base64'))).toString('base64')).toBe(photo)
    expect(parts.map(({ upload, more }) => ({ upload, more }))).toEqual([
      { upload: undefined, more: true },
      { upload: 'u1', more: true },
      { upload: 'u1', more: undefined }
    ])
    for (const part of parts) expect(part.data.length % 4 === 0 && part.data.length < 64 * 1024).toBe(true)
    for (const data of ['', 'not base64!', 'abc', 'A'.repeat(2_000_004)])
      await expect(call('netEngine.plus.setPhoto', { data })).rejects.toMatchObject({ code: 'bad_request' })
  })

  it('never finishes a photo on another account than it began with', async () => {
    let answer!: (reply: Json) => void
    const { h, call } = await picker({}, (op) =>
      op === 'plus.profile.avatar' ? new Promise<Json>((resolve) => { answer = resolve }) : undefined
    )
    const sent: number[] = []
    const request = h.stub.request.bind(h.stub)
    ;(h.stub as unknown as { request: (op: string, fields?: Json) => Promise<Json> }).request = (op, fields) => {
      if (op === 'plus.profile.avatar') sent.push(1)
      return request(op, fields)
    }
    const uploading = call('netEngine.plus.setPhoto', { data: 'A'.repeat(120_000) })
    await settle()
    h.emit({ ev: 'plus.status', ...LINKED, linked_account: 'bob@example.com' })
    answer({ upload: 'u1' })
    await expect(uploading).rejects.toThrow("The Mousse ID request didn't go through.")
    expect(sent).toHaveLength(1)
  })
})

describe('EnginePlus linkGeneration', () => {
  it('bumps monotonically on attach, unlink, and direct account switch without firing unlinked on attach', async () => {
    const events: Array<{ gen: number; linked: boolean; account?: string }> = []
    const h = helper({ 'plus.status': { ...LINKED, linked_account: 'ada@example.com' } })
    const plus = new EnginePlus(() => undefined)
    plus.attach(h.stub)
    await settle()
    const startGen = plus.generation()
    expect(startGen).toBeGreaterThan(0)
    const off = plus.onLinkChange((gen, linked, account) => events.push({ gen, linked, account }))

    // Direct account switch while staying linked.
    h.emit({ ev: 'plus.status', ...LINKED, linked_account: 'bob@example.com' })
    expect(plus.generation()).toBe(startGen + 1)
    expect(events.at(-1)).toEqual({ gen: startGen + 1, linked: true, account: 'bob@example.com' })

    // Same account status does not bump.
    h.emit({ ev: 'plus.status', ...LINKED, linked_account: 'bob@example.com' })
    expect(plus.generation()).toBe(startGen + 1)

    // Unlink event bumps and notifies linked=false.
    h.emit({ ev: 'plus.link', state: 'unlinked' })
    expect(plus.generation()).toBe(startGen + 2)
    expect(events.at(-1)).toEqual({ gen: startGen + 2, linked: false, account: undefined })

    // Helper restart bumps generation immediately without prematurely notifying linked=false.
    const countBeforeAttach = events.length
    plus.attach(h.stub)
    expect(plus.generation()).toBe(startGen + 3)
    expect(events).toHaveLength(countBeforeAttach)
    off()
  })
})
