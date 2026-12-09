import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { registerSecretMethods } from '../../src/mms/secrets/registerMethods'
import { SecretRequests } from '../../src/mms/secrets/SecretRequests'
import { SecretShares } from '../../src/mms/secrets/SecretShares'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'

/**
 * `/secform` (asks i121, i125): what a person fills in goes to the secret store once, for the thread or bot chosen, and
 * only names come back; the chip's state follows the store (saved, expired, revoked).
 */

const EMAIL = 'me@example.test'
const PASSWORD = 'pw-Synthetic-For-Tests-Only-1'
const KEY = 'sk-or-SyntheticKeyForTestsOnly1234567890'
const HOUR = 60 * 60 * 1000

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'secform-')); homes.push(home)
  let now = Date.parse('2026-12-01T10:00:00Z')
  let shares: SecretShares | undefined
  const vault = new SecretVault({ profileRoot: home, threadAlive: (id) => id !== 'gone', now: () => now, usedUp: (name, shareId) => shares?.usedUp(name, shareId) })
  shares = new SecretShares({ profileRoot: home, vault, threadAlive: (id) => id !== 'gone', botHome: (botId) => ({ threadId: `home-${botId}`, allowed: botId !== 'new' }), now: () => now })
  const domains = new DomainHandlerRegistry()
  registerSecretMethods(domains, async () => ({ requests: new SecretRequests(vault), list: () => vault.list(), delete: (name) => vault.delete(name), shares }))
  const call = (method: string, params: Record<string, unknown>, connection: Record<string, unknown> = { clientType: 'gui' }) =>
    domains.dispatch({ connection: { binding: { profileId: 'p', epoch: 1 }, capabilities: new Set(), ...connection } } as unknown as HandlerContext, method, params)
  const share = (params: Record<string, unknown> = {}, connection?: Record<string, unknown>) => call('secrets.share', {
    threadId: 't1',
    fields: [{ name: 'EMAIL', label: 'Email' }, { name: 'PASSWORD', label: 'Password' }, { name: 'OPENROUTER_API_KEY', label: 'Openrouter API key' }],
    values: [EMAIL, PASSWORD, KEY],
    expiry: '1d',
    singleUse: false,
    ...params
  }, connection) as Promise<{ share: { shareId: string; names: string[]; state: string; expiresAt?: string } }>
  const allFiles = (): string => readdirSync(join(home, 'secrets'), { recursive: true })
    .map((entry) => join(home, 'secrets', String(entry)))
    .filter((path) => statSync(path).isFile() && !path.endsWith('refs.json'))
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n')
  return { home, vault, shares: shares!, call, share, allFiles, advance: (ms: number) => { now += ms } }
}

it('keeps every value for the thread, answers with names only, and keeps no value beside the store', async () => {
  const { vault, share, allFiles } = setup()
  const { share: view } = await share()
  expect(view).toMatchObject({ names: ['EMAIL', 'PASSWORD', 'OPENROUTER_API_KEY'], state: 'saved', expiresAt: '2026-12-02T10:00:00.000Z' })
  expect(vault.value('PASSWORD')).toBe(PASSWORD)
  expect(vault.usableIn('OPENROUTER_API_KEY', 't1')).toBe(true)
  expect(vault.usableIn('OPENROUTER_API_KEY', 'other')).toBe(false)
  for (const value of [EMAIL, PASSWORD, KEY]) {
    expect(JSON.stringify(view)).not.toContain(value)
    // shares.json, meta.json and every other file but the store itself.
    expect(allFiles()).not.toContain(value)
  }
  // Kept for a thread, not offered to other threads as a saved key.
  expect(vault.isSaved('EMAIL')).toBe(false)
  expect(vault.savedKeyNames()).toEqual([])
})

it('never replaces a secret of the same name: the second form gets the next free name', async () => {
  const { share, vault } = setup()
  await share()
  const { share: second } = await share({ fields: [{ name: 'PASSWORD' }], values: ['another-Synthetic-1'] })
  expect(second.names).toEqual(['PASSWORD_2'])
  expect(vault.value('PASSWORD')).toBe(PASSWORD)
})

it.each([
  ['an hour', '1h', HOUR],
  ['a day', '1d', 24 * HOUR],
  ['7 days', '7d', 7 * 24 * HOUR]
])('expires after %s: the chip reads expired and the sweep deletes the values', async (_label, expiry, ms) => {
  const { share, shares, vault, advance } = setup()
  const { share: view } = await share({ expiry })
  advance(ms - 1000)
  expect(shares.list('t1')[0]!.state).toBe('saved')
  advance(1000)
  expect(shares.list('t1')[0]!.state).toBe('expired')
  vault.sweep()
  expect(vault.value('EMAIL')).toBeUndefined()
  expect(shares.list('t1')[0]).toMatchObject({ shareId: view.shareId, state: 'expired' })
})

it('Never keeps them until revoked; Revoke deletes them at once and the chip reads revoked', async () => {
  const { share, call, vault, advance } = setup()
  const { share: view } = await share({ expiry: 'never' })
  expect(view.expiresAt).toBeUndefined()
  advance(365 * 24 * HOUR)
  vault.sweep()
  expect(vault.value('EMAIL')).toBe(EMAIL)
  const revoked = await call('secrets.shares.revoke', { threadId: 't1', shareId: view.shareId }) as { share: { state: string } }
  expect(revoked.share.state).toBe('revoked')
  expect(vault.value('EMAIL')).toBeUndefined()
  expect(vault.value('OPENROUTER_API_KEY')).toBeUndefined()
})

it('reads revoked when its secrets were removed in Settings', async () => {
  const { share, shares, vault } = setup()
  await share()
  for (const name of ['EMAIL', 'PASSWORD', 'OPENROUTER_API_KEY']) vault.delete(name)
  expect(shares.list('t1')[0]!.state).toBe('revoked')
})

it('a single-use secret has no readable file, is deleted by its first use, and its output is still masked', async () => {
  const { home, share, vault, shares } = setup()
  await share({ fields: [{ name: 'GITHUB_TOKEN' }], values: ['ghp_SyntheticTokenForTestsOnly1234567890'], singleUse: true })
  vault.allowCopies('t1', true)
  expect(vault.fileFor('GITHUB_TOKEN', 't1')).toBeUndefined()
  expect(existsSync(join(home, 'secrets', 'threads', 't1', 'GITHUB_TOKEN'))).toBe(false)
  const host = createSecretToolHost({ vault, requests: new SecretRequests(vault), scratchRoot: join(home, 'run') })
  const command = process.platform === 'win32' ? 'echo %GITHUB_TOKEN%' : 'echo "$GITHUB_TOKEN"'
  const result = await host.run({ threadId: 't1', command, cwd: home, secrets: [{ name: 'GITHUB_TOKEN', as: 'env' }] } as never)
  expect(JSON.stringify(result)).not.toContain('ghp_SyntheticTokenForTestsOnly1234567890')
  expect(vault.value('GITHUB_TOKEN')).toBeUndefined()
  expect(shares.list('t1')[0]!.state).toBe('expired')
  await expect(host.run({ threadId: 't1', command, cwd: home, secrets: [{ name: 'GITHUB_TOKEN', as: 'env' }] } as never)).rejects.toThrow(/no secret named GITHUB_TOKEN/)
})

it('for a bot: kept for its chat thread, and listed there as well as where the form was filled in', async () => {
  const { share, shares, vault } = setup()
  const { share: view } = await share({ audience: { kind: 'bot', botId: 'juniper' } })
  expect(view).toMatchObject({ botId: 'juniper' })
  expect(vault.usableIn('EMAIL', 'home-juniper')).toBe(true)
  expect(vault.usableIn('EMAIL', 't1')).toBe(false)
  expect(shares.list('home-juniper').map((entry) => entry.shareId)).toEqual([view.shareId])
  expect(shares.list('t1').map((entry) => entry.shareId)).toEqual([view.shareId])
  await expect(share({ audience: { kind: 'bot', botId: 'new' } })).rejects.toThrow(/not set up/)
})

it.each([
  ['a missing name', { fields: [{ name: 'bad name' }], values: [PASSWORD] }, /GITHUB_TOKEN/],
  ['a name twice', { fields: [{ name: 'A_KEY' }, { name: 'A_KEY' }], values: [PASSWORD, KEY] }, /named twice/],
  ['a short value', { fields: [{ name: 'A_KEY' }], values: ['abc'] }, /at least/],
  ['names and values that do not pair', { fields: [{ name: 'A_KEY' }], values: [PASSWORD, KEY] }, /again/],
  ['an unknown expiry', { expiry: '2d' }, /expires/],
  ['an unknown key', { note: 'x' }, /again/],
  ['a gone thread', { threadId: 'gone' }, /gone/],
  ['a name commands already use', { fields: [{ name: 'PATH' }], values: [PASSWORD] }, /Commands already use PATH/]
])('refuses %s, stores nothing, and never repeats a value', async (_label, params, message) => {
  const { share, vault } = setup()
  const failure = await share(params).then(() => undefined, (error: Error) => error)
  expect(failure?.message).toMatch(message)
  for (const value of [EMAIL, PASSWORD, KEY]) expect(failure?.message).not.toContain(value)
  expect(vault.list()).toEqual([])
})

it.each([
  ['a window of this computer', { clientType: 'gui' }, true],
  ['a window of another of the user\'s computers (routed)', { clientType: 'bridge', bridgeCaller: { node: 'mac' } }, true],
  ['an agent or the CLI', { clientType: 'cli' }, false],
  ['a bridge connection with no caller', { clientType: 'bridge' }, false]
])('shares and revokes only for a person: %s', async (_label, connection, allowed) => {
  const { share, vault } = setup()
  const outcome = await share({}, connection).then(() => 'ok', (error: Error) => error.message)
  if (allowed) expect(outcome).toBe('ok')
  else {
    expect(outcome).toMatch(/Mousse window/)
    expect(vault.list()).toEqual([])
  }
})

it('tells the agent the names, the end as a time and how to use them; single use says not to test first', async () => {
  const { secretShareNote } = await import('../../src/mms/secrets/secretShareNote')
  const timed = secretShareNote({ names: ['EMAIL', 'PASSWORD'], expiresAt: '2026-12-02T10:00:00.000Z' })
  expect(timed).toContain('Names: `EMAIL`, `PASSWORD`.')
  expect(timed).toContain('They expire at 2026-12-02 10:00 UTC.')
  expect(timed).toContain('asks for nothing')
  expect(timed).toContain('${secret:EMAIL}')
  const once = secretShareNote({ names: ['GITHUB_TOKEN'], singleUse: true })
  expect(once).toContain('No expiry')
  expect(once).toContain('do not test it first')
  expect(once).not.toContain('${secret:')
})

it('takes the values back when the share\'s record can\'t be saved, so nothing usable is left without a way to revoke it', async () => {
  const { vault, shares, share } = setup()
  const write = vi.spyOn(shares as unknown as { write: (records: unknown) => void }, 'write').mockImplementation(() => { throw new Error('disk full') })
  await expect(share()).rejects.toBeDefined()
  expect([vault.value('EMAIL'), vault.value('PASSWORD'), vault.value('OPENROUTER_API_KEY')]).toEqual([undefined, undefined, undefined])
  write.mockRestore()
  // Shared again, the values keep their own names: nothing was left under them.
  expect((await share()).share.names).toEqual(['EMAIL', 'PASSWORD', 'OPENROUTER_API_KEY'])
})

it('when the full folder that stopped the share also stops taking values back, it tries every one and names what is left', async () => {
  const { vault, shares, share } = setup()
  vi.spyOn(shares as unknown as { write: (records: unknown) => void }, 'write').mockImplementation(() => { throw new Error('disk full') })
  const remove = vault.delete.bind(vault)
  vi.spyOn(vault, 'delete').mockImplementation((name: string) => {
    if (name === 'EMAIL') throw new Error('disk full')
    return remove(name)
  })
  await expect(share()).rejects.toMatchObject({ message: expect.stringContaining('EMAIL could not be removed') })
  // The others went all the same.
  expect([vault.value('PASSWORD'), vault.value('OPENROUTER_API_KEY')]).toEqual([undefined, undefined])
})
