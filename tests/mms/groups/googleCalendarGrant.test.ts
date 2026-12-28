import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { GOOGLE_ENDPOINTS } from '../../../src/mms/extensions/extensionAccounts'
import { googleCalendarGrant, type GoogleCalendarGrantScope } from '../../../src/mms/groups/runtime/googleCalendarGrant'

const busy = 'https://www.googleapis.com/auth/calendar.freebusy'
const events = 'https://www.googleapis.com/auth/calendar.events'
const api = 'https://www.googleapis.com/calendar/v3/'
const create = api + 'calendars/owner%40example.com/events?sendUpdates=none'
const request = { method: 'POST', body: '{}' }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'calendar-grant-'))
  dirs.push(root)
  const lifetime = new AbortController()
  const calls: string[] = []
  const state: { active: boolean; protected: boolean; signIns: number; beforeReply(url: string): void } =
    { active: true, protected: true, signIns: 0, beforeReply: () => undefined }
  const id = 'mousse.google-calendar'
  const scope: GoogleCalendarGrantScope = {
    identity: { profileId: 'p', groupId: 'g', nativeProfile: 'n', owner: 'o', epoch: '1', memberId: 'm', stay: 's' },
    record: {
      extensionId: id, version: '1.0.1', status: 'ready', trustTier: 'official', sha256: 'a'.repeat(64), generation: 1,
      manifest: { id, version: '1.0.1', contributes: { settings: [
        { kind: 'secret', key: 'clientId', label: 'Client ID' },
        { kind: 'secret', key: 'clientSecret', label: 'Client secret' },
        { kind: 'secret', key: 'refreshToken', label: 'Refresh token' },
        { kind: 'string', key: 'defaultCalendarId', label: 'Default calendar' }
      ] } }
    } as GoogleCalendarGrantScope['record'],
    installationId: 'install', isolatedProfileId: 'separate', isolatedProfileRoot: root,
    profileRoot: root + '-personal', consentId: 'consent', scopes: [busy, events],
    groupDesktopKeyJson: JSON.stringify({ installed: {
      client_id: '123-group.apps.googleusercontent.com', client_secret: 'GOCSPX-synthetic'
    } }),
    // Reversible marker for testing the codec boundary only.
    codec: {
      canEncrypt: () => true, osProtected: () => state.protected,
      encrypt: plain => Buffer.from(Buffer.from(plain).toString('base64')),
      decrypt: sealed => Buffer.from(sealed.toString(), 'base64').toString()
    },
    lifetime: lifetime.signal, current: () => state.active,
    async openExternal(url) {
      state.signIns++
      const consent = new URL(url)
      expect(consent.searchParams.get('client_id')).toBe('123-group.apps.googleusercontent.com')
      expect(consent.searchParams.get('prompt')).toBe('consent')
      expect(consent.searchParams.get('scope')?.split(' ').sort()).toEqual([...scope.scopes, 'openid', 'email'].sort())
      expect(consent.searchParams.get('code_challenge_method')).toBe('S256')
      const callback = new URL(consent.searchParams.get('redirect_uri')!)
      expect(callback.hostname).toBe('127.0.0.1')
      callback.searchParams.set('state', consent.searchParams.get('state')!)
      callback.searchParams.set('code', 'synthetic')
      await (await fetch(callback)).text()
    },
    async fetch(input, init) {
      const url = String(input)
      calls.push(url)
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' })
      state.beforeReply(url)
      if (url === GOOGLE_ENDPOINTS.revoke) return new Response('')
      if (url === GOOGLE_ENDPOINTS.token) {
        const form = new URLSearchParams(String(init?.body))
        if (form.get('grant_type') === 'authorization_code') {
          const claims = Buffer.from(JSON.stringify({ email: 'owner@example.com' })).toString('base64url')
          return Response.json({ refresh_token: 'private-refresh-' + state.signIns,
            scope: [...scope.scopes, 'openid', 'email'].join(' '), id_token: 'a.' + claims + '.b' })
        }
        expect(form.get('refresh_token')).toBe('private-refresh-' + state.signIns)
        return Response.json({ access_token: 'synthetic-access', token_type: 'Bearer' })
      }
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-access')
      return Response.json({ ok: true })
    }
  }
  const grant = googleCalendarGrant(scope)
  const connect = () => grant.connect(new AbortController().signal)
  return { scope, root, grant, connect, state, calls, lifetime }
}

it('requires an explicit Desktop application and OS protection before opening consent', async () => {
  const { scope, root, state, connect } = fixture()
  for (const groupDesktopKeyJson of ['', '{"web":{}}'])
    expect(() => googleCalendarGrant({ ...scope, groupDesktopKeyJson })).toThrow()
  state.protected = false
  await expect(connect()).rejects.toThrow()
  expect(state.signIns).toBe(0)
  expect(readdirSync(root)).toEqual([])
  state.protected = true
  await expect(connect()).resolves.toMatchObject({ email: 'owner@example.com' })
})

it('does not infer consent or OAuth scopes from an official installation', () => {
  const { scope, state, grant, calls } = fixture()
  expect(grant.read()).toBeUndefined()
  expect(() => googleCalendarGrant({ ...scope, consentId: '' })).toThrow()
  for (const scopes of [[], [busy, busy], [busy, 'https://www.googleapis.com/auth/calendar']])
    expect(() => googleCalendarGrant({ ...scope, scopes })).toThrow()
  expect(state.signIns).toBe(0)
  expect(calls).toEqual([])
})

it('restores only the generation without starting OAuth and fails closed on loss of authority or damaged storage', async () => {
  const { scope, root, connect, calls, state, lifetime } = fixture()
  const original = structuredClone(scope.record)
  const { generation } = await connect()
  expect(scope.record).toEqual(original)
  lifetime.abort()
  const restart = { ...scope, lifetime: new AbortController().signal }
  const restored = googleCalendarGrant(restart)
  expect(restored.read()).toEqual({ generation })
  const session = restored.session(generation)
  expect(session.matchesPrimary('Owner@example.com')).toBe(true)
  expect(session.matchesPrimary('other@example.com')).toBe(false)
  expect(session.matchesPrimary('primary')).toBe(false)
  expect(readFileSync(join(root, readdirSync(root)[0]), 'utf8')).not.toContain('owner@example.com')
  for (const change of [{ consentId: 'new' }, { installationId: 'new' }, { scopes: [busy] },
    { identity: { ...scope.identity, stay: 'new' } }, { identity: { ...scope.identity, owner: 'new' } }])
    expect(googleCalendarGrant({ ...restart, ...change }).read()).toBeUndefined()
  state.active = false
  expect(restored.read()).toBeUndefined()
  expect(session.matchesPrimary('owner@example.com')).toBe(false)
  state.active = true
  state.protected = false
  expect(restored.read()).toBeUndefined()
  state.protected = true
  expect(restored.read()).toEqual({ generation })
  writeFileSync(join(root, readdirSync(root)[0]), 'damaged')
  expect(restored.read()).toBeUndefined()
  expect(state.signIns).toBe(1)
  expect(calls).toEqual([GOOGLE_ENDPOINTS.token])
})

it('restores only the exact protected grant and refuses other owners, stays, consent or installations', async () => {
  const { scope, root, connect, state } = fixture()
  const { generation } = await connect()
  const files = readdirSync(root)
  expect(files).toHaveLength(1)
  expect(readFileSync(join(root, files[0]), 'utf8')).not.toContain('private-refresh')
  for (const change of [{ owner: 'other' }, { stay: 'new' }, { epoch: '2' }, { memberId: 'other' }])
    expect(() => googleCalendarGrant({ ...scope, identity: { ...scope.identity, ...change } }).session(generation)).toThrow()
  for (const change of [{ consentId: 'other' }, { installationId: 'other' }, { record: { ...scope.record, generation: 2 } }])
    expect(() => googleCalendarGrant({ ...scope, ...change }).session(generation)).toThrow()
  const session = googleCalendarGrant(scope).session(generation)
  await expect(session.fetch(api + 'freeBusy', request)).resolves.toMatchObject({ ok: true })
  state.protected = false
  expect(session.current()).toBe(false)
})

it('retires old sessions across replacement and revokes the replacement locally and at Google', async () => {
  const { grant, connect, calls, root } = fixture()
  const first = await connect()
  const session = grant.session(first.generation)
  const next = await connect()
  expect(grant.read()).toEqual({ generation: next.generation })
  expect(next.generation).not.toBe(first.generation)
  expect(session.lifetime.aborted).toBe(true)
  expect(session.matchesPrimary('owner@example.com')).toBe(false)
  expect(() => grant.session(first.generation)).toThrow()
  const replacement = grant.session(next.generation)
  await grant.revoke()
  expect(grant.read()).toBeUndefined()
  expect(replacement.current()).toBe(false)
  expect(readdirSync(root)).toEqual([])
  expect(calls.filter(url => url === GOOGLE_ENDPOINTS.revoke)).toHaveLength(2)
})

it('rejects a late exchange when membership ends during sign-in', async () => {
  const { state, lifetime, connect, root } = fixture()
  state.beforeReply = url => { if (url === GOOGLE_ENDPOINTS.token) lifetime.abort() }
  await expect(connect()).rejects.toThrow()
  expect(readdirSync(root)).toEqual([])
})

it('blocks unrelated URLs and checks authority after refresh before dispatch', async () => {
  const { state, calls, grant, connect } = fixture()
  const session = grant.session((await connect()).generation)
  for (const url of [api + 'calendars', create + '&alt=json', 'https://example.org/calendar/v3/freeBusy'])
    await expect(session.fetch(url, request)).rejects.toThrow()
  expect(calls).toEqual([GOOGLE_ENDPOINTS.token])
  state.beforeReply = () => { state.active = false }
  await expect(session.fetch(create, request)).rejects.toThrow()
  expect(calls).toEqual([GOOGLE_ENDPOINTS.token, GOOGLE_ENDPOINTS.token])
})

it('drops the stale create response and never repeats the write', async () => {
  const { state, calls, grant, connect } = fixture()
  const session = grant.session((await connect()).generation)
  state.beforeReply = url => { if (url === create) state.active = false }
  await expect(session.fetch(create, request)).rejects.toThrow()
  expect(calls.filter(url => url === create)).toHaveLength(1)
  expect(session.current()).toBe(false)
})

it('honors a final dispatch refusal after refresh without sending an event', async () => {
  const { grant, connect, calls } = fixture()
  const session = grant.session((await connect()).generation)
  let atDispatch = 0
  await expect(session.fetch(create, request, () => {
    atDispatch = calls.length
    throw new Error('approval withdrawn')
  })).rejects.toThrow()
  expect(atDispatch).toBe(2)
  expect(calls).toEqual([GOOGLE_ENDPOINTS.token, GOOGLE_ENDPOINTS.token])
})

it('does not refresh or create events under a free/busy-only grant', async () => {
  const { scope, calls } = fixture()
  scope.scopes = [busy]
  const grant = googleCalendarGrant(scope)
  const session = grant.session((await grant.connect(new AbortController().signal)).generation)
  await expect(session.fetch(create, request)).rejects.toThrow()
  expect(calls).toEqual([GOOGLE_ENDPOINTS.token])
  await expect(session.fetch(api + 'freeBusy', request)).resolves.toMatchObject({ ok: true })
})

it('removes local authority even when provider revocation fails', async () => {
  const { grant, connect, state, root } = fixture()
  const { generation } = await connect()
  state.beforeReply = url => {
    if (url === GOOGLE_ENDPOINTS.revoke) throw new Error('offline')
  }
  await expect(grant.revoke()).rejects.toThrow('Group Calendar grant unavailable')
  expect(readdirSync(root)).toEqual([])
  expect(() => grant.session(generation)).toThrow()
})
