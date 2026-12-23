/** Why Grok's usage can't be read when its sign-in has to be renewed first: only a refused renewal means signing in again. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ProviderAuthService } from '../src/mms/providers/ProviderAuthService'
import { attentionReason } from '../src/renderer/lib/usageSections'

const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Grok's row after its access ran out, when the renewal ends as `renewal` says. */
async function usage(renewal: () => Promise<Response>) {
  const dir = await mkdtemp(join(tmpdir(), 'mousse-grok-usage-'))
  dirs.push(dir)
  const service = new ProviderAuthService(join(dir, 'auth.json'))
  const credentials = (service as unknown as { credentials: { modify(id: string, change: () => Promise<unknown>): Promise<unknown> } }).credentials
  await credentials.modify('xai', async () => ({ type: 'oauth', access: 'old', refresh: 'kept', expires: Date.now() - 1_000 }))
  const asked: string[] = []
  vi.stubGlobal('fetch', async (url: string | URL | Request) => {
    asked.push(String(url instanceof Request ? url.url : url))
    return renewal()
  })
  const row = (await service.getUsage((id) => id === 'xai')).providers.find((provider) => provider.id === 'xai')!
  expect(asked.some((url) => url.includes('/oauth2/token'))).toBe(true)
  return row
}

it('asks to sign in again when the renewal is refused', async () => {
  const row = await usage(async () => Response.json({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, { status: 400 }))
  expect(row).toMatchObject({ status: 'error', problem: 'session_expired' })
  expect(attentionReason(row)).toMatchObject({ text: 'Session expired', reconnect: true })
})

it('says it is not reachable when the computer is offline', async () => {
  const row = await usage(async () => { throw new TypeError('fetch failed') })
  expect(row).toMatchObject({ status: 'error', problem: 'unavailable' })
  expect(attentionReason(row)).toMatchObject({ text: 'Not reachable', reconnect: false })
})

it('says it is not reachable when the sign-in server fails', async () => {
  const row = await usage(async () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 }))
  expect(row).toMatchObject({ status: 'error', problem: 'unavailable' })
  expect(attentionReason(row)).toMatchObject({ text: 'Not reachable', reconnect: false })
})
