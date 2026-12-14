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
import { NodeStreamAuthority } from '../../../../src/mms/net/sync/nodeAuthority'
import { openSecureChannel } from '../../../../src/mms/net/link/secureChannel'
import { fingerprint } from '../../../../src/mms/net/link/selfSignedCert'
import type { Clock, StreamStore } from '../../../../src/mms/net/contracts'
import { systemClock } from '../../../../src/mms/net/clock'
import {
  RemoteApi,
  MmsRemoteBackend,
  MmsThreadSource,
  ThreadStreamAdapter,
  type ThreadSourceEvent,
  type ThreadSourcePort
} from '../../../../src/mms/bridge/remote'
import { NetError, newId, type NodeDelegation, type WireMessage } from '../../../../src/shared/net'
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
  async function connect(
    store: StreamStore = aStore,
    presence = false,
    latestDeltas?: ConstructorParameters<typeof NetSyncSession>[0]['latestDeltas']
  ) {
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
        store,
        authority: new NodeStreamAuthority(aIdentity, store, aBlobs, systemClock),
        blobs: aBlobs,
        rpc: dispatcher,
        capabilities: ['streams.v1', 'rpc.v1', 'blobs.v1', 'presence.v1'],
        verifyPresence: () => false,
        ...(latestDeltas ? { latestDeltas } : {})
      }),
      b = new NetSyncSession({
        channel: bChannel,
        identity: bIdentity,
        store: bStore,
        capabilities: [
          'streams.v1',
          'rpc.v1',
          'blobs.v1',
          ...(presence ? ['presence.v1' as const] : [])
        ],
        ...(presence ? { verifyPresence: () => false } : {})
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
  it('lists, answers, declines and uses saved, only for a request of the named thread', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      requests = p.mms.secretRequests,
      thread = p.mms.threads.createThread('Needs a key'),
      other = p.mms.threads.createThread('Other')
    const first = requests.request(thread.id, { label: 'GitHub token', reason: 'push', name: 'GH_TOKEN' })
    const { requests: listed } = (await b.rpc('secrets.requests.list', { threadId: thread.id }, rpc())) as { requests: Array<{ requestId: string; name: string }> }
    expect(listed).toEqual([expect.objectContaining({ threadId: thread.id, name: 'GH_TOKEN' })])
    expect(await b.rpc('secrets.requests.list', { threadId: other.id }, rpc())).toEqual({ requests: [] })
    const requestId = listed[0].requestId

    // Another thread's request is not found, and stays open.
    for (const [method, params] of [
      ['secrets.requests.answer', { threadId: other.id, requestId, value: VALUE, keep: 'thread' }],
      ['secrets.requests.decline', { threadId: other.id, requestId }],
      ['secrets.requests.useSaved', { threadId: other.id, requestId }]
    ] as const)
      expect(await b.rpc(method, params, rpc('wrong-' + method))).toMatchObject({ ok: false, code: 'not_found' })
    expect(requests.list(thread.id)).toHaveLength(1)

    // A bad keep is refused before anything runs; a first answer with no value is `invalid` from the service.
    await expect(b.rpc('secrets.requests.answer', { threadId: thread.id, requestId, value: VALUE, keep: 'forever' }, rpc('bad-keep'))).rejects.toMatchObject({ code: 'bad_request' })
    await expect(b.rpc('secrets.requests.answer', { threadId: thread.id, requestId, value: VALUE, keep: 'thread', extra: 1 }, rpc('bad-key'))).rejects.toMatchObject({ code: 'bad_request' })
    expect(await b.rpc('secrets.requests.answer', { threadId: thread.id, requestId, keep: 'thread' }, rpc('no-value'))).toMatchObject({ ok: false, code: 'invalid' })
    // No saved secret of that name yet.
    expect(await b.rpc('secrets.requests.useSaved', { threadId: thread.id, requestId }, rpc('not-saved'))).toMatchObject({ ok: false, code: 'not_saved' })

    expect(await b.rpc('secrets.requests.answer', { threadId: thread.id, requestId, value: VALUE, keep: 'saved' }, rpc('answer'))).toEqual({ ok: true, name: 'GH_TOKEN' })
    await expect(first).resolves.toMatchObject({ kind: 'stored', name: 'GH_TOKEN', keep: 'saved' })
    expect(p.mms.secretVault.value('GH_TOKEN')).toBe(VALUE)

    // Use saved: the thread may use the saved secret; nothing new is stored.
    const second = requests.request(thread.id, { label: 'GitHub token', reason: 'again', name: 'GH_TOKEN' })
    const [again] = requests.list(thread.id)
    expect(await b.rpc('secrets.requests.useSaved', { threadId: thread.id, requestId: again.requestId }, rpc('use-saved'))).toEqual({ ok: true, name: 'GH_TOKEN' })
    await expect(second).resolves.toMatchObject({ kind: 'saved_reused', name: 'GH_TOKEN' })

    const third = requests.request(thread.id, { label: 'Other', reason: 'r' })
    const [last] = requests.list(thread.id)
    expect(await b.rpc('secrets.requests.decline', { threadId: thread.id, requestId: last.requestId }, rpc('decline'))).toEqual({ ok: true })
    await expect(third).resolves.toEqual({ kind: 'declined' })
    // An ended request is not found.
    expect(await b.rpc('secrets.requests.decline', { threadId: thread.id, requestId: last.requestId }, rpc('decline-again'))).toMatchObject({ ok: false, code: 'not_found' })
  })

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

  it('sends a phone reading the thread a note when its requests change', async () => {
    const p = await setup(),
      thread = p.mms.threads.createThread('Needs a key'),
      source = new MmsThreadSource(p.mms)
    const seen: unknown[] = []
    const stop = source.onThread(thread.id, (event: ThreadSourceEvent) => void seen.push(event))
    resources.push(() => stop())
    void p.mms.secretRequests.request(thread.id, { label: 'Key', reason: 'r' })
    expect(seen).toContainEqual(expect.objectContaining({ type: 'secrets.requests.changed', data: { threadId: thread.id, opened: true } }))
  })
})

describe('a key pasted on a phone (secrets.keepPasted)', () => {
  const KEY = 'sk-E5SyntheticKeyForTestsOnly123456AAAAAAAAAAAAAAAA'

  it('is listed for phones and matched on retry without its value', async () => {
    const { bridgeRemoteMethodNames, remoteLedgerMatch } = await import('../../../../src/mms/bridge/remote/capabilities')
    expect(bridgeRemoteMethodNames()).toContain('secrets.keepPasted')
    expect(remoteLedgerMatch('secrets.keepPasted')!({ threadId: 't', value: KEY, keep: 'day' })).toEqual({ threadId: 't', keep: 'day' })
  })

  it('keeps it for the thread named, answers its name, and leaves no trace of it in net.db, logs or refusals', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Got a key'),
      other = p.mms.threads.createThread('Other')
    const logged: string[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')))
    const params = { threadId: thread.id, value: KEY, keep: 'day' }
    const first = await b.rpc('secrets.keepPasted', params, rpc('keep-once'))
    expect(first).toEqual({ ok: true, name: 'OPENAI_API_KEY' })
    expect(p.mms.secretVault.value('OPENAI_API_KEY')).toBe(KEY)
    expect(p.mms.secretVault.usableIn('OPENAI_API_KEY', thread.id)).toBe(true)
    expect(p.mms.secretVault.usableIn('OPENAI_API_KEY', other.id)).toBe(false)
    // A retry, with or without the value, is the first call: nothing kept twice.
    expect(await b.rpc('secrets.keepPasted', { threadId: thread.id, keep: 'day' }, rpc('keep-once'))).toEqual(first)
    expect(p.mms.secretVault.list().map((entry) => entry.name)).toEqual(['OPENAI_API_KEY'])

    const refusals = [
      await b.rpc('secrets.keepPasted', { threadId: thread.id, value: `use ${KEY}`, keep: 'day' }, rpc('not-only-key')),
      await b.rpc('secrets.keepPasted', { threadId: 'thread-gone', value: KEY, keep: 'day' }, rpc('no-thread')),
      await b.rpc('secrets.keepPasted', { botId: 'bot-gone', value: KEY, keep: 'day' }, rpc('no-bot')), // This device may not reach the bots here.
      await b.rpc('secrets.keepPasted', { threadId: thread.id, keep: 'day' }, rpc('no-value'))
    ]
    expect(refusals.map((reply) => (reply as { code: string }).code)).toEqual(['invalid', 'not_found', 'forbidden', 'invalid'])
    for (const reply of refusals) expect(reply).toMatchObject({ ok: false, error: expect.any(String) })
    await expect(b.rpc('secrets.keepPasted', { threadId: thread.id, botId: 'b', value: KEY, keep: 'day' }, rpc('both'))).rejects.toMatchObject({ code: 'bad_request' })
    await expect(b.rpc('secrets.keepPasted', { threadId: thread.id, value: KEY, keep: 'forever' }, rpc('bad-keep'))).rejects.toMatchObject({ code: 'bad_request' })

    const stored = ledgerText(p.aDb)
    expect(stored).toContain('secrets.keepPasted')
    expect(stored).not.toContain(KEY)
    expect(JSON.stringify(refusals)).not.toContain(KEY)
    expect(logged.join('\n')).not.toContain(KEY)
  })

  it('is refused to a device that may not send messages', async () => {
    const p = await setup(['read']),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Got a key')
    await expect(b.rpc('secrets.keepPasted', { threadId: thread.id, value: KEY, keep: 'day' }, rpc('read-only'))).rejects.toMatchObject({ code: 'forbidden' })
    expect(p.mms.secretVault.list()).toEqual([])
  })
})
