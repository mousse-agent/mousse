/**
 * The Extensions page of another computer, over two real daemons linked together. A window of the caller installs,
 * connects and configures the owner's extensions through the routed rows; keys and sign-ins are saved by the owner and
 * kept nowhere on the caller. Google is a stand-in, and the "browser" is this test following the consent address.
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ExtensionAccountsView, ExtensionListResponse } from '../../../../src/shared/extensions/types'
import { authorityOf, manifest, packageZip } from '../../../extensions/extensionFixtures'
import { cleanupAll, homeOf, linked } from './routerFixture'

const EXT = 'acme.tools'
const KEY = { clientId: '1234567890-abcdef123.apps.googleusercontent.com', clientSecret: 'GOCSPX-sEcReT_value' }
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify'

let t: Awaited<ReturnType<typeof linked>>
/** What Google was asked, and what it says to a code. */
const asked: URLSearchParams[] = []
let tokenAnswer: () => Record<string, unknown>

const idToken = (email: string) => `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`

beforeAll(async () => {
  t = await linked()
  const value = manifest('1.0.0')
  value.contributes.mcpServers = [{ id: 'engine', transport: 'stdio', command: '${extensionRoot}/bin/server.sh', env: { ACCOUNTS: '${secret:accounts}' } }]
  value.contributes.settings = [
    { key: 'projectId', label: 'Project', kind: 'string' },
    { key: 'loud', label: 'Loud', kind: 'boolean' },
    { key: 'limit', label: 'Limit', kind: 'number', minimum: 1, maximum: 9 },
    { key: 'mode', label: 'Mode', kind: 'select', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    { key: 'token', label: 'Token', kind: 'secret' },
    { key: 'accounts', label: 'Accounts', kind: 'accounts', accounts: { google: { scopes: [SCOPE], setupUrl: 'https://console.cloud.google.com/' }, appPassword: { createUrl: 'https://myaccount.google.com/apppasswords' } } }
  ]
  const path = join(homeOf.get(t.owner)!, 'acme.mousse-ext')
  writeFileSync(path, packageZip(value))
  await t.owner.extensions.ready
  await t.owner.extensions.installer.install({ source: 'local', path, approvedAuthority: authorityOf(value) })
  const accounts = t.owner.extensions.accounts as unknown as { fetch: typeof fetch; options: { askExtension: unknown } }
  accounts.fetch = async (_url, init) => {
    const form = new URLSearchParams(String(init?.body))
    asked.push(form)
    return Response.json(form.get('grant_type') === 'authorization_code' ? tokenAnswer() : {})
  }
  accounts.options.askExtension = async (_id: string, _server: string, { account }: { account: { appPassword: string } }) =>
    account.appPassword === 'abcdefghijklmnop' ? { status: 'ok' } : { status: 'refused', message: 'Not accepted.' }
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  asked.length = 0
})

const call = (method: string, params: Record<string, unknown> = {}, connection?: Parameters<typeof t.dispatch>[2]) =>
  t.dispatch(`extensions.${method}`, { node: t.node, ...params }, connection)
const ownRecord = () => t.owner.extensions.store.getInstalled(EXT)!

function filesHolding(home: string, text: string): string[] {
  const wanted = Buffer.from(text)
  const found: string[] = []
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name)
      const stat = statSync(path, { throwIfNoEntry: false })
      if (stat?.isDirectory()) walk(path)
      else if (stat?.isFile() && readFileSync(path).includes(wanted)) found.push(path)
    }
  }
  walk(home)
  return found
}

async function browserReturns(authUrl: string, query: Record<string, string>): Promise<Response> {
  const consent = new URL(authUrl).searchParams
  const back = new URL(consent.get('redirect_uri')!)
  back.search = new URLSearchParams({ state: consent.get('state')!, ...query }).toString()
  return fetch(back)
}
const start = async (attemptId = `attempt-${randomUUID()}`, extra: Record<string, unknown> = KEY) =>
  ({ attemptId, ...(await call('accounts.startGoogleSignIn', { extensionId: EXT, key: 'accounts', attemptId, ...extra }) as { authUrl: string }) })
const finish = (attemptId: string) => call('accounts.finishGoogleSignIn', { extensionId: EXT, key: 'accounts', attemptId })
const emails = async () => ((await call('accounts.list', { extensionId: EXT, key: 'accounts' })) as ExtensionAccountsView).accounts.map((row) => row.email)

describe('the Extensions page of another computer', () => {
  it('shows what is installed there, and turns it off and on there', async () => {
    const list = await call('list') as ExtensionListResponse
    expect(list.extensions.map((row) => row.record.extensionId)).toEqual([EXT])
    expect((await t.dispatch('extensions.list', {})).extensions).toEqual([])

    const before = await call('changes')
    expect(await call('changes')).toEqual(before)
    await call('setEnabled', { extensionId: EXT, expectedGeneration: ownRecord().generation, enabled: false })
    expect(ownRecord().status).toBe('disabled')
    // A page that is open elsewhere sees it should read again.
    const after = await call('changes')
    expect(after.revision).not.toBe(before.revision)
    expect(after.catalog).toBe(before.catalog)
    await call('setEnabled', { extensionId: EXT, expectedGeneration: ownRecord().generation, enabled: true })
    expect(ownRecord().status).toBe('ready')
  }, 60_000)

  it('installs a listing of a source there, and never a package file', async () => {
    const installed = vi.spyOn(t.owner.extensions.installer, 'install').mockResolvedValue({} as never)
    const approvedAuthority = ownRecord().approvedAuthority
    await call('install', { registryId: 'mousse', extensionId: 'acme.other', approvedAuthority })
    expect(installed).toHaveBeenCalledWith(expect.objectContaining({ source: 'registry', registryId: 'mousse', extensionId: 'acme.other' }))
    installed.mockClear()
    for (const params of [
      { source: 'local', path: '/tmp/x.mousse-ext', approvedAuthority },
      { registryId: 'mousse', extensionId: 'acme.other', path: '/tmp/x.mousse-ext', approvedAuthority }
    ]) expect((await t.refused(call('install', params))).code).toBe('invalid_params')
    expect((await t.refused(call('inspectLocal', { path: '/tmp/x.mousse-ext' }))).message).toBeTruthy()
    expect(installed).not.toHaveBeenCalled()
  }, 60_000)

  it('saves every kind of setting there, one named like an id of Mousse too', async () => {
    const values = { projectId: 'my-cloud-project', loud: true, limit: 4, mode: 'b' }
    expect((await call('updateSettings', { extensionId: EXT, values })).values).toEqual(values)
    expect((await call('settings', { extensionId: EXT })).values).toEqual(values)
    expect(await t.owner.extensions.store.readSettings(EXT)).toEqual(values)
    expect((await call('updateSettings', { extensionId: EXT, values: { limit: null } })).values).toEqual({ projectId: 'my-cloud-project', loud: true, mode: 'b' })
    // The refusal is the owner's own line.
    expect((await t.refused(call('updateSettings', { extensionId: EXT, values: { limit: 99 } }))).message).toBe('limit must be a valid number.')
  }, 60_000)

  it('saves a key there only; this computer keeps none of it', async () => {
    const value = `tok-${randomUUID()}`
    const before = t.events.length
    expect(JSON.stringify(await call('setSecret', { extensionId: EXT, slot: 'token', value }))).not.toContain(value)
    expect((await call('settings', { extensionId: EXT })).secretsSet.token).toBe(true)
    expect(JSON.stringify(t.events.slice(before))).not.toContain(value)
    expect(filesHolding(homeOf.get(t.caller)!, value)).toEqual([])
    // There it is in the profile's secrets, and in no request ledger.
    expect(filesHolding(homeOf.get(t.owner)!, value).every((path) => path.includes('secrets'))).toBe(true)
    await call('deleteSecret', { extensionId: EXT, slot: 'token' })
    expect((await call('settings', { extensionId: EXT })).secretsSet.token).toBe(false)
  }, 60_000)

  it('lists the bots there, and gives one the extension', async () => {
    const connected = new Map([['bot-a', false]])
    vi.spyOn(t.owner.extensions, 'botConnections').mockImplementation(async () => [...connected].map(([botId, on]) => ({ botId, name: 'Ada', connected: on })))
    const set = vi.spyOn(t.owner.extensions, 'setBotConnection').mockImplementation(async (botId, _extension, on) => void connected.set(botId, on))
    const [bot] = (await call('connections', { extensionId: EXT })).bots
    expect(bot).toEqual({ botId: 'bot-a', name: 'Ada', connected: false })
    const after = await call('setConnection', { extensionId: EXT, kind: 'bot', botId: bot.botId, connected: true })
    expect(set).toHaveBeenCalledWith('bot-a', EXT, true)
    expect(after.bots).toEqual([{ botId: bot.botId, name: 'Ada', connected: true }])
    expect((await call('setConnection', { extensionId: EXT, kind: 'threadPolicy', threadPolicy: 'all' })).threadPolicy).toBe('all')
    expect(ownRecord().threadPolicy).toBe('all')
  }, 60_000)

  it('is refused without Full control there, and from the command line, and nothing changes', async () => {
    const before = ownRecord()
    const change = () => call('setEnabled', { extensionId: EXT, expectedGeneration: before.generation, enabled: false })
    for (const level of ['off', 'read'] as const) {
      t.may(level)
      try {
        for (const refused of [call('list'), call('syncCatalog', { due: true }), call('settings', { extensionId: EXT }), change(), start()])
          expect((await t.refused(refused)).message).toMatch(/^[^\n]+$/)
      } finally {
        t.may('full')
      }
    }
    await expect(call('setEnabled', { extensionId: EXT, expectedGeneration: before.generation, enabled: false }, t.connection('cli-1', 'cli'))).rejects.toMatchObject({ code: 'forbidden' })
    // A fresh catalog may turn off what it withdraws.
    await expect(call('syncCatalog', {}, t.connection('cli-1', 'cli'))).rejects.toMatchObject({ code: 'forbidden' })
    expect(ownRecord()).toEqual(before)
  }, 60_000)
})

describe('an account of an extension on another computer', () => {
  it('signs in with Google in the browser here, and is saved there only', async () => {
    const refreshToken = `rt-${randomUUID()}`
    const code = `code-${randomUUID()}`
    tokenAnswer = () => ({ refresh_token: refreshToken, id_token: idToken('me@gmail.com'), scope: `${SCOPE} openid email` })
    const { attemptId, authUrl } = await start()
    expect(authUrl).not.toContain(KEY.clientSecret)
    const waiting = finish(attemptId)
    expect((await browserReturns(authUrl, { state: 'forged', code: 'evil' })).status).toBe(400)
    expect((await browserReturns(authUrl, { code })).status).toBe(200)
    const result = await waiting
    expect(result).toMatchObject({ email: 'me@gmail.com', view: { accounts: [{ email: 'me@gmail.com', method: 'google', isDefault: true }] } })

    expect(asked[0]!.get('code')).toBe(code)
    expect(asked[0]!.get('redirect_uri')).toBe(new URL(authUrl).searchParams.get('redirect_uri'))
    expect(asked[0]!.get('code_verifier')).toBeTruthy()
    // The port it listened on is closed again.
    await expect(browserReturns(authUrl, { code: 'late' })).rejects.toThrow()
    for (const secret of [KEY.clientSecret, refreshToken, code]) {
      expect(JSON.stringify([result, t.events])).not.toContain(secret)
      expect(filesHolding(homeOf.get(t.caller)!, secret)).toEqual([])
      expect(filesHolding(homeOf.get(t.owner)!, secret).every((path) => path.includes('secrets'))).toBe(true)
    }
    // Again with the key it has there.
    const again = await start(undefined, { email: 'me@gmail.com' })
    expect(new URL(again.authUrl).searchParams.get('login_hint')).toBe('me@gmail.com')
    await browserReturns(again.authUrl, { code: 'code-2' })
    expect((await finish(again.attemptId)).email).toBe('me@gmail.com')
  }, 60_000)

  it('ends on both computers when it is cancelled, refused by Google, replaced, or its window goes', async () => {
    const running = () => (t.owner.extensions.accounts as unknown as { attempts: Map<string, unknown> }).attempts.size
    const cancelled = await start()
    const waiting = finish(cancelled.attemptId)
    const refused = t.refused(waiting)
    await call('accounts.cancelConnect', { extensionId: EXT, attemptId: cancelled.attemptId })
    expect((await refused).message).toBe('Sign-in was cancelled.')
    expect(running()).toBe(0)
    await expect(browserReturns(cancelled.authUrl, { code: 'late' })).rejects.toThrow()

    const denied = await start()
    await browserReturns(denied.authUrl, { error: 'org_internal' })
    expect((await t.refused(finish(denied.attemptId))).message).toMatch(/^This key only works inside the company/)
    await vi.waitFor(() => expect(running()).toBe(0))

    const first = await start()
    const second = await start()
    await expect(browserReturns(first.authUrl, { code: 'late' })).rejects.toThrow()
    expect((await t.refused(finish(first.attemptId))).code).toBe('sign_in_not_running')
    await call('accounts.cancelConnect', { extensionId: EXT, attemptId: second.attemptId })

    const gone = new AbortController()
    const attemptId = `attempt-${randomUUID()}`
    const { authUrl } = await call('accounts.startGoogleSignIn', { extensionId: EXT, key: 'accounts', attemptId, ...KEY }, { ...t.connection('window-2'), lifetime: gone.signal })
    gone.abort()
    await vi.waitFor(() => expect(running()).toBe(0))
    // A window that closed before the sign-in got going leaves nothing listening either.
    await expect(call('accounts.startGoogleSignIn', { extensionId: EXT, key: 'accounts', attemptId, ...KEY }, { ...t.connection('window-2'), lifetime: gone.signal })).rejects.toMatchObject({ code: 'cancelled' })
    expect(running()).toBe(0)
    await expect(browserReturns(authUrl, { code: 'late' })).rejects.toThrow()
    expect(asked).toEqual([])
  }, 60_000)

  it('takes the browser’s answer only from this computer’s own listener', async () => {
    const callback = { port: 80, state: 'x'.repeat(43) }
    expect((await t.refused(start(undefined, { ...KEY, callback }))).code).toBe('invalid_params')
    expect(asked).toEqual([])
  }, 60_000)

  it('adds one by app password once the extension there accepts it, makes it the default and disconnects it', async () => {
    const add = (appPassword: string) => call('accounts.connectAppPassword', { extensionId: EXT, key: 'accounts', attemptId: randomUUID(), email: 'work@example.com', appPassword })
    expect((await t.refused(add('wrongwrongwrongw'))).message).toBe('Not accepted.')
    await add('abcdefghijklmnop')
    expect(filesHolding(homeOf.get(t.caller)!, 'abcdefghijklmnop')).toEqual([])
    expect(await emails()).toEqual(['me@gmail.com', 'work@example.com'])
    const view = await call('accounts.setDefault', { extensionId: EXT, key: 'accounts', email: 'work@example.com' }) as ExtensionAccountsView
    expect(view.accounts.find((row) => row.isDefault)?.email).toBe('work@example.com')
    await call('accounts.remove', { extensionId: EXT, key: 'accounts', email: 'me@gmail.com' })
    expect(await emails()).toEqual(['work@example.com'])
  }, 60_000)
})
