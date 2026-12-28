import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GOOGLE_ENDPOINTS } from '../../../src/mms/extensions/extensionAccounts'
import { googleCalendarApi } from '../../../src/mms/groups/abilities/googleCalendarApi'
import { googleCalendarGrant, type GoogleCalendarGrantScope } from '../../../src/mms/groups/runtime/googleCalendarGrant'

it('blocks a Calendar write when consent is revoked during refresh and allows one after fresh consent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'group-calendar-dispatch-'))
  const lifetime = new AbortController()
  const signal = new AbortController().signal
  const installationId = 'approved'
  const id = 'mousse.google-calendar'
  const resource = 'a'.repeat(64)
  const owner = 'owner@example.com'
  const events = 'https://www.googleapis.com/auth/calendar.events'
  const endpoint = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none'
  const posts: string[] = []
  const refreshes: string[] = []
  const revoked: string[] = []
  let consents = 0
  let started!: () => void
  let release!: () => void
  const refreshing = new Promise<void>(resolve => { started = resolve })
  const resume = new Promise<void>(resolve => { release = resolve })
  try {
    const grant = googleCalendarGrant({
      identity: { profileId: 'p', groupId: 'g', nativeProfile: 'n', owner: 'o', epoch: '1', memberId: 'm', stay: 's' },
      record: {
        extensionId: id, version: '1.0.1', status: 'ready', trustTier: 'official', sha256: 'a'.repeat(64), generation: 1,
        manifest: { id, version: '1.0.1' }
      } as GoogleCalendarGrantScope['record'],
      installationId, isolatedProfileId: 'group-only', isolatedProfileRoot: root, profileRoot: root + '-personal',
      consentId: 'owner-consent', scopes: [events], lifetime: lifetime.signal, current: () => true,
      groupDesktopKeyJson: JSON.stringify({ installed: {
        client_id: '123-group.apps.googleusercontent.com', client_secret: 'GOCSPX-synthetic'
      } }),
      codec: {
        canEncrypt: () => true, osProtected: () => true,
        encrypt: plain => Buffer.from(plain).reverse(),
        decrypt: sealed => Buffer.from(sealed).reverse().toString()
      },
      async openExternal(url) {
        const consent = new URL(url)
        const callback = new URL(consent.searchParams.get('redirect_uri')!)
        expect(callback.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        callback.searchParams.set('state', consent.searchParams.get('state')!)
        callback.searchParams.set('code', 'code-' + ++consents)
        await (await fetch(callback, { redirect: 'error' })).text()
      },
      async fetch(input, init) {
        const url = String(input)
        const form = new URLSearchParams(String(init?.body))
        if (url === GOOGLE_ENDPOINTS.revoke) {
          revoked.push(form.get('token')!)
          return new Response('')
        }
        if (url === GOOGLE_ENDPOINTS.token) {
          if (form.get('grant_type') === 'authorization_code') {
            const claims = Buffer.from(JSON.stringify({ email: owner })).toString('base64url')
            return Response.json({ id_token: 'a.' + claims + '.b', scope: events + ' openid email',
              refresh_token: 'refresh-' + form.get('code') })
          }
          const token = form.get('refresh_token')!
          refreshes.push(token)
          if (refreshes.length === 1) {
            started()
            // Return a usable token even though the session has since been aborted.
            await resume
          }
          return Response.json({ access_token: 'access-' + token, token_type: 'Bearer' })
        }
        posts.push(url)
        expect(init?.method).toBe('POST')
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access-refresh-code-2')
        return Response.json({ ...JSON.parse(String(init?.body)), kind: 'calendar#event', status: 'confirmed',
          id: 'created', organizer: { self: true, email: owner } })
      }
    })
    const create = (generation: string) => googleCalendarApi(grant.session(generation), {
      installationId, generation, calendar: resource, providerCalendarId: 'primary'
    }, {
      ability: 'create_event', resource, input: {
        title: 'Planning', invitees: ['guest@example.com'],
        start: Date.parse('2026-12-28T08:00:00Z'), end: Date.parse('2026-12-28T09:00:00Z')
      }
    }, signal)

    const first = await grant.connect(signal)
    const pending = create(first.generation)
    await Promise.race([refreshing, pending.then(() => { throw new Error('Write bypassed refresh') })])
    await grant.revoke()
    expect(revoked).toEqual(['refresh-code-1'])
    expect(grant.read()).toBeUndefined()
    release()
    await expect(pending).rejects.toThrow('Google Calendar unavailable')
    expect(posts).toEqual([])

    const fresh = await grant.connect(signal)
    expect(fresh.generation).not.toBe(first.generation)
    await expect(create(fresh.generation)).resolves.toEqual({ eventId: 'created' })
    expect(consents).toBe(2)
    expect(refreshes).toEqual(['refresh-code-1', 'refresh-code-2'])
    expect(posts).toEqual([endpoint])
  } finally {
    release()
    lifetime.abort()
    rmSync(root, { recursive: true, force: true })
  }
})
