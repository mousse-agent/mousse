import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { FileBlobStore } from '../../../../src/mms/net/store/blobs'
import { SqliteExecutionLedger } from '../../../../src/mms/net/store/executions'
import { DurableRpcDispatcher } from '../../../../src/mms/net/sync/rpcDispatcher'
import { NetSyncSession } from '../../../../src/mms/net/sync/session'
import { openSecureChannel } from '../../../../src/mms/net/link/secureChannel'
import { fingerprint } from '../../../../src/mms/net/link/selfSignedCert'
import { systemClock } from '../../../../src/mms/net/clock'
import { RemoteApi, MmsRemoteBackend } from '../../../../src/mms/bridge/remote'
import { NetError, newId, type NodeDelegation, type WireMessage } from '../../../../src/shared/net'
import { REFUSES_STREAMS } from '../../streamAuthority'
import { memoryPair } from '../../harness/MemoryTransport'
import { PeerDirectory } from '../../../../src/mms/bridge/peers'

const resources: Array<() => void | Promise<void>> = [],
  paths: string[] = []
afterEach(async () => {
  for (const dispose of resources.splice(0).reverse()) await dispose()
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true })
})
function temp() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bridge-secret-')))
  paths.push(path)
  return path
}

async function setup(caps: NodeDelegation['caps'] = ['read', 'chat', 'write']) {
  const mms = await MousseMainService.create({ homeDir: temp(), headless: true, ownerKind: 'test' })
  await mms.start()
  resources.push(() => mms.stop())
  const aPath = mms.getProfileHomeDir(),
    bPath = temp(),
    aDb = new NetDatabase({ profileDir: aPath }),
    bDb = new NetDatabase({ profileDir: bPath })
  resources.push(
    () => aDb.close(),
    () => bDb.close()
  )
  const aKeys = new FileKeyStore(aPath),
    bKeys = new FileKeyStore(bPath),
    aIdentity = new NetIdentityService({
      database: aDb.database,
      keys: aKeys,
      clock: systemClock,
      coordinator: aDb
    })
  await aIdentity.bootstrapAuthority('Bridge source')
  await bKeys.initialize({ asAuthority: false })
  const node = newId('node'),
    user = aIdentity.self()!.user
  aIdentity.issueNodeDelegation({ node, keys: bKeys.nodeKeys(), name: 'Phone', caps })
  const bIdentity = new NetIdentityService({
    database: bDb.database,
    keys: bKeys,
    clock: systemClock,
    coordinator: bDb,
    self: { user, node }
  })
  bIdentity.pinUser(user, aKeys.rootKey()!)
  bIdentity.acceptRoster(aIdentity.roster()!, aKeys.rootKey()!)
  const aStore = new SqliteStreamStore(aDb),
    bStore = new SqliteStreamStore(bDb),
    aBlobs = new FileBlobStore(aDb)
  resources.push(
    () => aStore.close(),
    () => bStore.close(),
    () => aBlobs.close()
  )
  const dispatcher = new DurableRpcDispatcher({
      db: aDb,
      executions: new SqliteExecutionLedger(aDb),
      identity: aIdentity,
      clock: systemClock
    }),
    api = new RemoteApi(new MmsRemoteBackend(mms), systemClock)
  api.register(dispatcher)
  resources.push(() => api.close())
  async function connect() {
    const transport = memoryPair(),
      [aChannel, bChannel] = await Promise.all([
        openSecureChannel(transport.b, {
          role: 'server',
          credentials: aKeys.tlsCredentials(),
          deadlineMs: 2000
        }),
        openSecureChannel(transport.a, {
          role: 'client',
          credentials: bKeys.tlsCredentials(),
          expectedPeerFingerprint: fingerprint(
            Buffer.from(aKeys.nodeKeys().transport, 'base64url')
          ),
          deadlineMs: 2000
        })
      ])
    const a = new NetSyncSession({
        channel: aChannel,
        identity: aIdentity,
        store: aStore,
        authority: REFUSES_STREAMS,
        blobs: aBlobs,
        rpc: dispatcher
      }),
      b = new NetSyncSession({
        channel: bChannel,
        identity: bIdentity,
        store: bStore,
        capabilities: ['streams.v1', 'rpc.v1', 'blobs.v1']
      })
    resources.push(
      () => a.close(),
      () => b.close(),
      () => transport.cut()
    )
    await Promise.all([a.opened, b.opened])
    return { a, b }
  }
  return { mms, aDb, aStore, bStore, aKeys, aIdentity, connect }
}

const rpc = (idem?: string) => ({ id: newId('rpc'), deadlineMs: 2000, ...(idem ? { idem } : {}) })
const VALUE = 'phone-typed-secret-7Hq2xZ91kLmN'

/** Every row of every table in net.db, as text: what a retry or a crash would leave on disk. */
function ledgerText(db: NetDatabase): string {
  const tables = db.database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  return tables
    .map(({ name }) => JSON.stringify(db.database.prepare(`SELECT * FROM "${name}"`).all(), (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value)))
    .join('\n')
}

describe('secret requests answered from a phone', () => {
  it('answers a retry with the same key and no value with the first result, and keeps no trace of the value', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Needs a key')
    const logged: string[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')))
    const waiting = p.mms.secretRequests.request(thread.id, { label: 'API key', reason: 'r', name: 'API_KEY' })
    const [{ requestId }] = p.mms.secretRequests.list(thread.id)
    const params = { threadId: thread.id, requestId, value: VALUE, keep: 'thread' }
    const firstResult = await b.rpc('secrets.requests.answer', params, rpc('answer-once'))
    expect(firstResult).toEqual({ ok: true, name: 'API_KEY' })
    await waiting
    expect(await b.rpc('secrets.requests.answer', { threadId: thread.id, requestId, keep: 'thread' }, rpc('answer-once'))).toEqual(firstResult)
    // A different value under the same key is the same call: the first result, nothing stored again.
    expect(await b.rpc('secrets.requests.answer', { ...params, value: 'another-value-9zzz' }, rpc('answer-once'))).toEqual(firstResult)
    expect(p.mms.secretVault.value('API_KEY')).toBe(VALUE)

    // A refusal's words never repeat the value.
    const refused = await b.rpc('secrets.requests.answer', params, rpc('answer-after-end'))
    expect(refused).toMatchObject({ ok: false, code: 'not_found' })
    expect(JSON.stringify(refused)).not.toContain(VALUE)

    const hash = createHash('sha256').update(VALUE).digest('hex')
    const stored = ledgerText(p.aDb)
    expect(stored).toContain('secrets.requests.answer')
    expect(stored).not.toContain(VALUE)
    expect(stored).not.toContain(hash)
    expect(logged.join('\n')).not.toContain(VALUE)
  })

  it('refuses a device that may not send messages to the thread', async () => {
    const p = await setup(['read']),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Needs a key')
    void p.mms.secretRequests.request(thread.id, { label: 'Key', reason: 'r' })
    const [{ requestId }] = p.mms.secretRequests.list(thread.id)
    expect(await b.rpc('secrets.requests.list', { threadId: thread.id }, rpc())).toMatchObject({ requests: [{ requestId }] })
    for (const [method, params] of [
      ['secrets.requests.answer', { threadId: thread.id, requestId, value: VALUE, keep: 'thread' }],
      ['secrets.requests.decline', { threadId: thread.id, requestId }],
      ['secrets.requests.useSaved', { threadId: thread.id, requestId }]
    ] as const)
      await expect(b.rpc(method, params, rpc('read-only-' + method))).rejects.toMatchObject({ code: 'forbidden' })
    expect(p.mms.secretRequests.list(thread.id)).toHaveLength(1)
  })
})

/** The computer above, with bot `bot-1` whose chat is `home`; `reach` is what the device may do with its bots. */
async function withBot(caps?: NodeDelegation['caps']) {
  const p = await setup(caps),
    { b } = await p.connect(),
    home = p.mms.threads.createThread('Pip'),
    reach = { level: 'use', bots: ['bot-1'] }
  p.mms.botReach = { level: () => reach.level, canReach: (botId: string) => reach.bots.includes(botId), hiddenFor: () => undefined } as never
  vi.spyOn(p.mms.personalBots!.service, 'secretHome').mockImplementation((botId) => {
    if (botId !== 'bot-1') throw new Error('no such bot')
    return { threadId: home.id, allowed: true }
  })
  return { ...p, b, home, reach, ask: (name: string) => p.mms.secretRequests.request(home.id, { label: 'Weather API key', reason: 'r', name }) }
}

describe("a bot's secret requests answered from a phone", () => {
  it('lists, answers, declines and uses a saved one by the bot, and keeps no trace of the value', async () => {
    const p = await withBot()
    const logged: string[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')))
    const replies: unknown[] = []
    const call = async (method: string, params: object) => {
      const reply = await p.b.rpc(method, { botId: 'bot-1', ...params }, rpc(method.endsWith('list') ? undefined : newId('rpc')))
      replies.push(reply)
      return reply
    }
    const next = async () => ((await call('secrets.requests.list', {})) as { requests: Array<{ requestId: string }> }).requests[0]!.requestId

    expect(await call('secrets.requests.list', {})).toEqual({ requests: [] })
    const typed = p.ask('WEATHER_KEY')
    expect(await call('secrets.requests.answer', { requestId: await next(), value: VALUE, keep: 'saved' })).toEqual({ ok: true, name: 'WEATHER_KEY' })
    expect(await typed).toMatchObject({ name: 'WEATHER_KEY' })
    expect(p.mms.secretVault.value('WEATHER_KEY')).toBe(VALUE)
    expect(p.mms.secretVault.usableIn('WEATHER_KEY', p.home.id)).toBe(true)

    void p.ask('WEATHER_KEY')
    expect(await call('secrets.requests.useSaved', { requestId: await next() })).toEqual({ ok: true, name: 'WEATHER_KEY' })
    void p.ask('OTHER_KEY')
    expect(await call('secrets.requests.decline', { requestId: await next() })).toEqual({ ok: true })
    expect(await call('secrets.requests.list', {})).toEqual({ requests: [] })
    expect(await call('secrets.requests.answer', { requestId: 'gone', value: VALUE, keep: 'day' })).toMatchObject({ ok: false, code: 'not_found' })

    expect(JSON.stringify(replies)).not.toContain(VALUE)
    expect(ledgerText(p.aDb)).not.toContain(VALUE)
    expect(logged.join('\n')).not.toContain(VALUE)
  })

  it('refuses a device that does not reach the bot, as it refuses an unknown bot, and one that names a thread too', async () => {
    const p = await withBot()
    void p.ask('WEATHER_KEY')
    const [{ requestId }] = p.mms.secretRequests.list(p.home.id)
    const calls = (botId: string): Array<[string, Record<string, unknown>]> => [
      ['secrets.requests.list', { botId }],
      ['secrets.requests.answer', { botId, requestId, value: VALUE, keep: 'day' }],
      ['secrets.requests.useSaved', { botId, requestId }],
      ['secrets.requests.decline', { botId, requestId }]
    ]
    const each = async (botId: string) => Promise.all(calls(botId).map(([method, params]) => p.b.rpc(method, params, rpc(method.endsWith('list') ? undefined : newId('rpc')))))
    p.reach.bots = ['bot-2']
    const outOfReach = await each('bot-1')
    expect(outOfReach).toEqual(Array(4).fill({ ok: false, code: 'not_found', error: 'This bot is no longer here.' }))
    // Within reach but not there: the very same words.
    expect(await each('bot-2')).toEqual(outOfReach)
    p.reach.bots = ['bot-1']
    p.reach.level = 'off'
    for (const reply of await each('bot-1')) expect(reply).toMatchObject({ ok: false, code: 'forbidden' })
    p.reach.level = 'use'
    for (const [method, params] of calls('bot-1')) {
      await expect(p.b.rpc(method, { ...params, threadId: p.home.id }, rpc(newId('rpc')))).rejects.toMatchObject({ code: 'bad_request' })
      const { botId: _none, ...neither } = params
      await expect(p.b.rpc(method, neither, rpc(newId('rpc')))).rejects.toMatchObject({ code: 'bad_request' })
    }
    expect(p.mms.secretRequests.list(p.home.id)).toHaveLength(1)
    expect(p.mms.secretVault.list()).toEqual([])
  })
})
