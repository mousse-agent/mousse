/**
 * A password the owner saves for a bot to sign in to one site (`secret_request` with `for: {signIn}`): what the owner's
 * card says, where it is kept, which other secret uses refuse it, and the one way it is handed out
 * (`vaultSignInSecrets`): to the thread it was given to, for that site only.
 */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSecretBinding } from '../../src/mms/secrets/secretBinding'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { SecretRequests, secretOutcomeText } from '../../src/mms/secrets/SecretRequests'
import { prepareSecretFetch } from '../../src/mms/secrets/secretFetch'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'

const homes: string[] = []
afterEach(() => homes.splice(0).forEach((home) => rmSync(home, { recursive: true, force: true })))
const fixture = () => {
  const home = mkdtempSync(join(tmpdir(), 'sign-in-secret-')); homes.push(home)
  const vault = new SecretVault({ profileRoot: home, threadAlive: () => true })
  return { home, vault, requests: new SecretRequests(vault) }
}
const VALUE = 'hunter2-private-0123456789'

it.each(['http://example.com', 'http://192.168.1.1', 'https://example.com/login', 'https://user@example.com', 'https://example.com?next=1', 'https://example.com#x', 'ftp://example.com', 'example.com', ''])('refuses the sign-in site %s', (signIn) => {
  expect(() => resolveSecretBinding({ signIn })).toThrow(/origin/)
})

it('the card says it is a password for one site; the bot is told how to use it; it is kept across a restart and refused by secret_run, settings and secret_fetch', async () => {
  const { home, vault, requests } = fixture()
  const binding = resolveSecretBinding({ signIn: 'https://accounts.example.com' })
  const asked = requests.request('bot-home', { label: 'Example password', reason: 'Sign in to Example', name: 'EXAMPLE_PASSWORD', binding })
  const [card] = requests.list('bot-home')
  expect(card.binding).toEqual({ host: 'accounts.example.com', readOnly: true, signIn: true })
  requests.answer('bot-home', card.requestId, VALUE, 'saved')
  const told = secretOutcomeText(await asked).text
  expect(told).toMatch(/password for signing in at accounts\.example\.com/)
  expect(told).toContain('"secret": "EXAMPLE_PASSWORD"')
  expect(told).not.toContain(VALUE)
  // No readable copy, no command, no settings reference: bound secrets never leave Mousse but through their binding.
  vault.allowCopies('bot-home', true)
  expect(vault.fileFor('EXAMPLE_PASSWORD', 'bot-home')).toBeUndefined()
  const tools = createSecretToolHost({ vault, requests, scratchRoot: home })
  await expect(tools.run({ threadId: 'bot-home', cwd: home, command: 'true', secrets: [{ name: 'EXAMPLE_PASSWORD', as: 'env' }], timeoutMs: 5_000, signal: new AbortController().signal })).rejects.toThrow(/is bound to/)
  const fetched = prepareSecretFetch(vault, { threadId: 'bot-home', folder: home, args: { secret: 'EXAMPLE_PASSWORD', path: '/' }, signal: new AbortController().signal })
  expect(fetched.refusal?.text).toMatch(/password for signing in at accounts\.example\.com: click that site.s password field, then type it with browser_act \(action type, secret EXAMPLE_PASSWORD\)/)
  const restarted = new SecretVault({ profileRoot: home, threadAlive: () => true })
  expect(restarted.bindingFor('EXAMPLE_PASSWORD')).toEqual(binding)
  requests.dispose()
})

it('a saved sign-in password is offered again only for the same site; never as a service key, nor a service key as it', async () => {
  const { vault, requests } = fixture()
  vault.store('SITE_PASSWORD', VALUE, { threadId: 'first', keep: 'saved', binding: resolveSecretBinding({ signIn: 'https://a.example.com' }) })
  vault.store('API_KEY', VALUE, { threadId: 'first', keep: 'saved', binding: resolveSecretBinding({ origin: 'https://a.example.com' }) })
  const rows: Array<[string, Parameters<typeof resolveSecretBinding>[0] | undefined, boolean]> = [
    ['SITE_PASSWORD', { signIn: 'https://a.example.com' }, true],
    ['SITE_PASSWORD', { signIn: 'https://b.example.com' }, false],
    ['SITE_PASSWORD', { origin: 'https://a.example.com' }, false],
    ['SITE_PASSWORD', undefined, false],
    ['API_KEY', { signIn: 'https://a.example.com' }, false]
  ]
  for (const [name, wanted, offered] of rows) {
    const asked = requests.request('second', { name, label: 'Key', reason: 'Sign in', ...(wanted ? { binding: resolveSecretBinding(wanted) } : {}) })
    const [card] = requests.list('second')
    expect(card.savedExists, `${name} for ${JSON.stringify(wanted)}`).toBe(offered)
    requests.decline('second', card.requestId)
    await asked
  }
  requests.dispose()
})
