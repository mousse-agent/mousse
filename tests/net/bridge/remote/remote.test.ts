import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
import { decodeEnvelope } from '../../../../src/mms/net/sync/codec'
import type { StreamStore } from '../../../../src/mms/net/contracts'
import { systemClock } from '../../../../src/mms/net/clock'
import {
  BRIDGE_REMOTE_METHODS,
  RemoteApi,
  MmsRemoteBackend,
  MmsThreadSource,
  ThreadStreamAdapter,
  ThreadDisplayProjection
} from '../../../../src/mms/bridge/remote'
import {
  newId,
  type NodeDelegation,
  type RpcId,
  type StoredRecord,
  type Roster
} from '../../../../src/shared/net'
import { memoryPair } from '../../harness/MemoryTransport'
import { cliChild } from '../../../support/build'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { piAdapter } from '../../../run/phase6Fixture'

const resources: Array<() => void | Promise<void>> = [],
  paths: string[] = []
afterEach(async () => {
  for (const dispose of resources.splice(0).reverse()) await dispose()
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true })
})
function temp() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bridge-')))
  paths.push(path)
  return path
}
async function setup(caps: NodeDelegation['caps'] = ['read', 'chat', 'write']) {
  const home = temp(),
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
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
  aIdentity.issueNodeDelegation({ node, keys: bKeys.nodeKeys(), name: 'Remote', caps })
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
  const executions = new SqliteExecutionLedger(aDb),
    dispatcher = new DurableRpcDispatcher({
      db: aDb,
      executions,
      identity: aIdentity,
      clock: systemClock
    }),
    backend = new MmsRemoteBackend(mms),
    api = new RemoteApi(backend, systemClock)
  api.register(dispatcher)
  resources.push(() => api.close())
  const p = {
    home,
    mms,
    aPath,
    bPath,
    aDb,
    bDb,
    aKeys,
    bKeys,
    aIdentity,
    bIdentity,
    aStore,
    bStore,
    aBlobs,
    executions,
    dispatcher,
    backend,
    api
  }
  async function connect(store: StreamStore = aStore) {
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
    const authority = new NodeStreamAuthority(aIdentity, store, aBlobs, systemClock),
      a = new NetSyncSession({
        channel: aChannel,
        identity: aIdentity,
        store,
        authority,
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
    return { a, b, transport }
  }
  return { ...p, connect }
}
function allRecords(
  adapter: ThreadStreamAdapter,
  stream: ReturnType<ThreadStreamAdapter['activate']>['id']
): StoredRecord[] {
  const reader = adapter.store.openSnapshot(stream),
    records: StoredRecord[] = []
  try {
    for (;;) {
      const page = reader.next(512 * 1024)
      records.push(...page.records)
      if (page.done) return records
    }
  } finally {
    reader.close()
  }
}

describe('P3 real MMS remote Bridge', () => {
  it('never exposes a thread\'s permission mode: a remote client cannot loosen it', () => {
    const exposed = Object.keys(BRIDGE_REMOTE_METHODS)
    expect(exposed).not.toContain('threads.setPermissionMode')
    expect(exposed.filter((method) => /permission/i.test(method))).toEqual([])
  })

  it('never exposes Interrupt & send: a phone steers only its own runs', () => {
    expect(Object.keys(BRIDGE_REMOTE_METHODS)).not.toContain('queue.interrupt')
  })

  it('never exposes a thread\'s "Always for this thread" rules: a remote client can answer a request, not list or revoke the rules', () => {
    const exposed = Object.keys(BRIDGE_REMOTE_METHODS)
    expect(exposed).not.toContain('threads.approvalRules')
    expect(exposed).not.toContain('threads.clearApprovalRules')
    expect(exposed.filter((method) => /approvalRules|ApprovalRules/.test(method))).toEqual([])
  })

  it('maps every exposed method, denies local/secret ingress, validates before admission, and deduplicates real thread creation', async () => {
    const p = await setup(),
      { b } = await p.connect()
    expect(
      p.api
        .methods()
        .map((method) => method.method)
        .sort()
    ).toEqual(Object.keys(BRIDGE_REMOTE_METHODS).sort())
    expect(await b.rpc('projects.list', {}, { id: newId('rpc'), deadlineMs: 2000 })).toEqual({
      projects: []
    })
    const id = newId('rpc'),
      bad = { name: 'Invalid', profileId: 'attacker', path: '/tmp/escape' }
    await expect(
      b.rpc('threads.create', bad, { id, idem: 'create-one', deadlineMs: 2000 })
    ).rejects.toMatchObject({ code: 'bad_request' })
    expect(p.mms.threads.listAllThreads()).toHaveLength(0)
    expect(
      p.aDb.database.prepare('SELECT count(*) AS n FROM net_rpc_aliases WHERE id=?').get(id)!.n
    ).toBe(0)
    const result = (await b.rpc(
      'threads.create',
      { name: 'Real remote thread' },
      { id, idem: 'create-one', deadlineMs: 2000 }
    )) as { thread: { id: string } }
    const again = await b.rpc(
      'threads.create',
      { name: 'Real remote thread' },
      { id: newId('rpc'), idem: 'create-one', deadlineMs: 2000 }
    )
    expect(again).toEqual(result)
    expect(p.mms.threads.listAllThreads()).toHaveLength(1)
    for (const method of [
      'providers.setApiKey',
      'providers.instances.setSecret',
      'provider.login',
      'settings.set',
      'pty.create',
      'files.write',
      'service.stop',
      'orchestrator.retry'
    ])
      await expect(
        b.rpc(method, {}, { id: newId('rpc'), idem: 'denied-' + method, deadlineMs: 2000 })
      ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      b.rpc(
        'threads.rename',
        { threadId: result.thread.id, name: 'x', source: 'gui' },
        { id: newId('rpc'), idem: 'bad-rename', deadlineMs: 2000 }
      )
    ).rejects.toMatchObject({ code: 'bad_request' })
    await expect(
      b.rpc('threads.get', { threadId: '../../outside' }, { id: newId('rpc'), deadlineMs: 2000 })
      // A read that fails changed nothing: the caller gets the real reason, not "may have partly happened".
    ).rejects.toMatchObject({ code: 'stream_unknown' })
    expect(p.mms.threads.listAllThreads()).toHaveLength(1)
  })

  it('returns the new thread inline over the phone RPC even when the computer has a large thread list', async () => {
    const p = await setup()
    for (let i = 0; i < 140; i++) p.mms.threads.createThread(`Existing thread ${i} ${'x'.repeat(480)}`)
    const { b } = await p.connect()
    const result = await b.rpc('threads.create', { name: 'New Thread' }, { id: newId('rpc'), idem: 'phone-create', deadlineMs: 3000 })
    expect(result).toEqual({
      thread: expect.objectContaining({ id: expect.any(String), name: 'New Thread' })
    })
    expect(p.mms.threads.listAllThreads()).toHaveLength(141)
  })
  it('tells a phone an archived thread is archived under both names, since phone releases read only settledAt', async () => {
    const p = await setup()
    const open = p.mms.threads.createThread('Still open')
    const archived = p.mms.threads.createThread('Archived by an agent')
    p.mms.threads.setThreadArchived(archived.id, true)
    const archivedAt = p.mms.threads.getThread(archived.id)!.archivedAt!
    const { b } = await p.connect()
    const listed = (await b.rpc('threads.list', {}, { id: newId('rpc'), deadlineMs: 2000 })) as { threads: Array<Record<string, unknown>> }
    expect(listed.threads.find((thread) => thread.id === archived.id)).toMatchObject({ archivedAt, settledAt: archivedAt })
    expect(listed.threads.find((thread) => thread.id === open.id)).not.toHaveProperty('settledAt')
    expect(await b.rpc('threads.get', { threadId: archived.id }, { id: newId('rpc'), deadlineMs: 2000 })).toMatchObject({
      thread: { id: archived.id, archivedAt, settledAt: archivedAt }
    })
  })
  it('enforces current read-only capability and closes an actual active TLS session on revoke', async () => {
    const p = await setup(['read']),
      { a, b } = await p.connect()
    // Thread lists carry the answering daemon's list version (#819).
    expect(await b.rpc('threads.list', {}, { id: newId('rpc'), deadlineMs: 2000 })).toEqual({
      threads: [],
      version: { epoch: expect.any(String), seq: expect.any(Number) }
    })
    for (const [method, params] of [
      ['threads.create', { name: 'No' }],
      ['orchestrator.send', { threadId: 'x', content: 'No' }]
    ] as const)
      await expect(
        b.rpc(method, params, { id: newId('rpc'), idem: 'denied-' + method, deadlineMs: 2000 })
      ).rejects.toMatchObject({ code: 'forbidden' })
    expect(p.mms.threads.listAllThreads()).toHaveLength(0)
    p.aIdentity.revoke(p.bIdentity.self()!.node)
    await vi.waitFor(() => {
      expect(a.state()).toBe('closed')
      expect(b.state()).toBe('closed')
    })
    await expect(
      Promise.resolve().then(() =>
        b.rpc('threads.list', {}, { id: newId('rpc'), deadlineMs: 2000 })
      )
    ).rejects.toMatchObject({ code: 'revoked' })
  })
  it('opens a project only for a write caller and only for an existing folder outside the Mousse home', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      folder = temp(),
      file = join(folder, 'file.txt')
    writeFileSync(file, 'x')
    const open = (path: unknown, idem: string) =>
      b.rpc('projects.open', { path }, { id: newId('rpc'), idem, deadlineMs: 2000 })
    // Shape errors are refused before admission.
    for (const bad of [undefined, '', 42, 'a\0b', 'x'.repeat(4097)])
      await expect(open(bad, 'bad-shape')).rejects.toMatchObject({ code: 'bad_request' })
    await expect(
      b.rpc(
        'projects.open',
        { path: folder, extra: true },
        { id: newId('rpc'), idem: 'extra', deadlineMs: 2000 }
      )
    ).rejects.toMatchObject({ code: 'bad_request' })
    // Everything else is answered with a reason and registers nothing.
    const missing = join(folder, 'missing')
    for (const path of [
      'relative/folder',
      './folder',
      missing,
      file,
      p.mms.getProfileHomeDir(),
      join(p.mms.getProfileHomeDir(), 'nested'),
      p.mms.getHomeDir(),
      '/'
    ])
      expect(await open(path, 'refuse-' + path)).toMatchObject({
        ok: false,
        error: expect.any(String)
      })
    expect(() => realpathSync(missing)).toThrow()
    expect(p.mms.projects.listProjects()).toEqual([])
    // An existing folder becomes a project; repeating the call names the same project.
    const opened = (await open(folder, 'open-folder')) as {
      ok: true
      project: { id: string; path: string; name: string }
    }
    expect(opened).toMatchObject({ ok: true, project: { path: folder } })
    expect(p.mms.projects.listProjects()).toEqual([opened.project])
    expect(await open(folder, 'open-again')).toEqual(opened)
    expect(p.mms.projects.listProjects()).toHaveLength(1)
    // The target's own ledger records the admitted calls like any other remote call.
    expect(
      p.aDb.database
        .prepare('SELECT count(*) AS n FROM net_executions WHERE target=?')
        .get('projects.open')!.n
    ).toBeGreaterThan(0)
    // The new project is usable for a thread, with a worktree request passed through.
    const created = (await b.rpc(
      'threads.create',
      { name: 'In project', projectId: opened.project.id, worktreeEnabled: true },
      { id: newId('rpc'), idem: 'create-in-project', deadlineMs: 2000 }
    )) as { thread: { projectId?: string; worktreeEnabled?: boolean } }
    expect(created.thread).toMatchObject({ projectId: opened.project.id, worktreeEnabled: true })
  })
  it('refuses projects.open without the write capability', async () => {
    const p = await setup(['read', 'chat']),
      { b } = await p.connect(),
      folder = temp()
    mkdirSync(join(folder, 'inner'))
    await expect(
      b.rpc(
        'projects.open',
        { path: folder },
        { id: newId('rpc'), idem: 'no-write', deadlineMs: 2000 }
      )
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(p.mms.projects.listProjects()).toEqual([])
    expect(BRIDGE_REMOTE_METHODS['projects.open']).toEqual({ capability: 'write', mutating: true })
  })
  it('rechecks changed current capabilities on retained results after a real reconnect', async () => {
    const p = await setup(),
      first = await p.connect(),
      id = newId('rpc')
    expect(await first.b.rpc('projects.list', {}, { id, deadlineMs: 2000 })).toEqual({
      projects: []
    })
    p.aIdentity.issueNodeDelegation({
      node: p.bIdentity.self()!.node,
      keys: p.bKeys.nodeKeys(),
      name: 'Reduced',
      caps: ['chat']
    })
    await vi.waitFor(() => expect(first.a.state()).toBe('closed'))
    p.bIdentity.acceptRoster(p.aIdentity.roster()!, p.aKeys.rootKey()!)
    const fresh = await p.connect()
    await expect(fresh.b.rpcResult(id, { deadlineMs: 2000 })).rejects.toMatchObject({
      code: 'forbidden'
    })
    await expect(
      fresh.b.rpc('projects.list', {}, { id: newId('rpc'), deadlineMs: 2000 })
    ).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('keeps an accepted actual MMS turn running when the sender deadline expires, until a Stop ends it', async () => {
    const p = await setup(),
      thread = p.mms.threads.createThread('Owned turn'),
      calls: Array<{ signal: AbortSignal }> = []
    const pi = piAdapter(async ({ signal }) => {
      calls.push({ signal })
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return 'partial fixture output'
    })
    // The turn streams its partial output before it waits for the Stop.
    const startTurn = pi.startTurn.bind(pi)
    pi.startTurn = (input, sink, ...rest) => {
      sink.text({ phase: 'start', content: '', contentIndex: 0 })
      sink.text({ phase: 'delta', content: 'partial fixture output', contentIndex: 0 })
      return startTurn(input, sink, ...rest)
    }
    p.mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: p.mms.getProfileHomeDir() }))
    // The turn runs on the profile's default model, a pi instance over a scripted adapter.
    p.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'fixture' } })
    const deltas: unknown[] = [],
      adapter = new ThreadStreamAdapter({
        db: p.aDb,
        store: p.aStore,
        generations: p.aStore,
        identity: p.aIdentity,
        keys: p.aKeys,
        clock: systemClock,
        source: new MmsThreadSource(p.mms),
        onDelta: (_stream, data) => deltas.push(data)
      })
    resources.push(() => adapter.close())
    adapter.activate(thread.id)
    const { b } = await p.connect()
    const run = newId('rpc'),
      expired = b
        .rpc(
          'orchestrator.send',
          { threadId: thread.id, content: 'Deadline prompt' },
          { id: run, idem: 'deadline-send', deadlineMs: 1000 }
        )
        .catch((error) => error)
    // The first turn of a fresh profile starts its runtime (and loads its modules) first.
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5000 })
    // The sender is verified as the owner in the signed roster, so the run is the person's own (it holds `person`).
    expect(p.mms.runEngine.listRuns(thread.id)[0]).toMatchObject({ source: 'remote', outcome: { sentByOwner: true } })
    // Live deltas are batched and published about every 100 ms.
    await vi.waitFor(() => expect(deltas.length).toBeGreaterThan(0))
    expect(await expired).toMatchObject({ code: 'deadline_exceeded' })
    // The sender stopped waiting, but the turn it started is a turn like any other here: it runs on.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(calls[0].signal.aborted).toBe(false)
    expect(p.mms.orchestrator.getOrCreateSession(thread.id).turnAdmitted).toBe(true)
    // A Stop naming the run ends it and releases the turn.
    expect(
      await b.rpc(
        'orchestrator.abort',
        { threadId: thread.id, run },
        { id: newId('rpc'), idem: 'deadline-stop', deadlineMs: 2000 }
      )
    ).toEqual({ ok: true })
    await vi.waitFor(
      () => {
        expect(calls[0].signal.aborted).toBe(true)
        expect(p.mms.orchestrator.getOrCreateSession(thread.id).turnAdmitted).toBe(false)
      },
      { timeout: 3000 }
    )
  })

  it('a paired device\'s Stop ends a turn the desktop user started, as the window\'s Stop does', async () => {
    const p = await setup(),
      thread = p.mms.threads.createThread('Desktop turn'),
      calls: Array<{ signal: AbortSignal }> = []
    const pi = piAdapter(async ({ signal }) => {
      calls.push({ signal })
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return 'partial fixture output'
    })
    p.mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: p.mms.getProfileHomeDir() }))
    p.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'fixture' } })
    p.mms.orchestrator.enqueueAndDrain(thread.id, { content: 'Desktop prompt', mode: 'agent' }, 'gui')
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5000 })
    expect(p.mms.runEngine.listRuns(thread.id)[0]).toMatchObject({ source: 'gui' })
    const { b } = await p.connect()
    // The device has no run of its own here: its Stop names a fresh id, and still stops the thread.
    expect(
      await b.rpc(
        'orchestrator.abort',
        { threadId: thread.id, run: newId('rpc') },
        { id: newId('rpc'), idem: 'desktop-stop', deadlineMs: 2000 }
      )
    ).toEqual({ ok: true })
    await vi.waitFor(
      () => {
        expect(calls[0].signal.aborted).toBe(true)
        expect(p.mms.orchestrator.isTurnActive(thread.id)).toBe(false)
      },
      { timeout: 3000 }
    )
  })

  it('records an actual child SIGKILL after a real thread effect as uncertain and never recreates the thread', async () => {
    const p = await setup()
    await p.mms.stop()
    const binary = await cliChild('tests/net/bridge/remote/crash-child.ts', 'bridge-crash-child')
    const child = spawn(process.execPath, [binary, p.home], { stdio: ['ignore', 'pipe', 'pipe'] }),
      exited = once(child, 'exit')
    let diagnostic = ''
    child.stderr!.on('data', (bytes) => {
      diagnostic += bytes.toString()
    })
    resources.push(async () => {
      child.kill('SIGKILL')
      await exited
    })
    const ready = await Promise.race([
      once(child.stdout!, 'data'),
      exited.then(() => {
        throw new Error('Crash child exited before listen: ' + diagnostic)
      }),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Crash child listener timeout.')), 5000)
        timer.unref()
      })
    ])
    const port = JSON.parse(Buffer.from(ready[0]).toString()).port,
      raw = connect(port, '127.0.0.1'),
      channel = await openSecureChannel(raw, {
        role: 'client',
        credentials: p.bKeys.tlsCredentials(),
        expectedPeerFingerprint: fingerprint(
          Buffer.from(p.aKeys.nodeKeys().transport, 'base64url')
        ),
        deadlineMs: 2000
      })
    const session = new NetSyncSession({
      channel,
      identity: p.bIdentity,
      store: p.bStore,
      capabilities: ['streams.v1', 'rpc.v1']
    })
    resources.push(() => session.close())
    await session.opened
    const id = newId('rpc'),
      params = { name: 'Effect before result' }
    await expect(
      session.rpc('threads.create', params, { id, idem: 'crash-create', deadlineMs: 3000 })
    ).rejects.toBeDefined()
    const [code, signal] = await exited
    // Windows has no signals: a killed process ends with exit code 1 and none. A thrown error ends with 1 too, but prints.
    if (process.platform === 'win32') expect({ code, signal, diagnostic }).toEqual({ code: 1, signal: null, diagnostic: '' })
    else expect(signal).toBe('SIGKILL')
    const reopened = await MousseMainService.create({
      homeDir: p.home,
      headless: true,
      ownerKind: 'test'
    })
    await reopened.start()
    resources.push(() => reopened.stop())
    expect(reopened.threads.listAllThreads()).toHaveLength(1)
    p.executions.recoverAfterRestart(Date.now())
    const backend = new MmsRemoteBackend(reopened),
      dispatcher = new DurableRpcDispatcher({
        db: p.aDb,
        executions: p.executions,
        identity: p.aIdentity,
        clock: systemClock
      })
    new RemoteApi(backend, systemClock).register(dispatcher)
    const roster = p.bIdentity.verifySigned<Roster>(p.bIdentity.roster()!, p.aKeys.rootKey()!),
      delegation = roster.nodes
        .map((row) => p.bIdentity.verifySigned<NodeDelegation>(row, p.aKeys.rootKey()!))
        .find((row) => row.subject === p.bIdentity.self()!.node)!
    const caller = { node: p.bIdentity.self()!.node, user: p.bIdentity.self()!.user, delegation }
    await expect(
      dispatcher.dispatch('threads.create', params, 'crash-create', {
        id: newId('rpc'),
        caller,
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 3000,
        progress() {}
      })
    ).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(reopened.threads.listAllThreads()).toHaveLength(1)
  }, 15000)

  it('publishes actual thread events, bounds its ring, and advances generations across restart', async () => {
    const p = await setup(),
      thread = p.mms.threads.createThread('Display'),
      source = new MmsThreadSource(p.mms)
    const adapter = new ThreadStreamAdapter({
      db: p.aDb,
      store: p.aStore,
      generations: p.aStore,
      identity: p.aIdentity,
      keys: p.aKeys,
      clock: systemClock,
      source,
      maxRows: 8,
      maxBytes: 65536
    })
    resources.push(() => adapter.close())
    const descriptor = adapter.activate(thread.id),
      firstHead = adapter.store.head(descriptor.id)
    expect(adapter.activate(thread.id)).toEqual(descriptor)
    expect(adapter.store.head(descriptor.id)).toEqual(firstHead)
    const projection = new ThreadDisplayProjection(thread.id),
      initial = allRecords(adapter, descriptor.id)
    let snapshot: unknown
    for (const record of initial) {
      expect(record.envelope.length).toBeLessThanOrEqual(65536)
      const envelope = decodeEnvelope(record.envelope).envelope
      p.aIdentity.verifyAuthor(envelope.author, record.envelope, record.sig, Date.now(), 'history')
      const update = projection.accept(envelope)
      if (update?.kind === 'snapshot') snapshot = update.value
    }
    expect(snapshot).toMatchObject({ thread: { id: thread.id } })
    for (let i = 0; i < 24; i++)
      p.mms.orchestrator.enqueueForThread(thread.id, { content: 'Queued ' + i })
    expect(adapter.ringStats(descriptor.id).rows).toBeLessThanOrEqual(8)
    expect(adapter.ringStats(descriptor.id).bytes).toBeLessThanOrEqual(65536)
    expect(() =>
      adapter.store.read(descriptor.id, firstHead, adapter.store.head(descriptor.id).seq, 1024)
    ).toThrow(expect.objectContaining({ code: 'snapshot_required' }))
    const oldHead = adapter.store.head(descriptor.id)
    adapter.close()
    p.aStore.close()
    p.aDb.close()
    const restartedDb = new NetDatabase({ profileDir: p.aPath }),
      restartedKeys = new FileKeyStore(p.aPath)
    const restartedIdentity = new NetIdentityService({
      database: restartedDb.database,
      keys: restartedKeys,
      clock: systemClock,
      coordinator: restartedDb
    })
    const restartedStore = new SqliteStreamStore(restartedDb)
    resources.push(
      () => restartedDb.close(),
      () => restartedStore.close()
    )
    const reopened = new ThreadStreamAdapter({
      db: restartedDb,
      store: restartedStore,
      generations: restartedStore,
      identity: restartedIdentity,
      keys: restartedKeys,
      clock: systemClock,
      source
    })
    resources.push(() => reopened.close())
    const stable = reopened.activate(thread.id)
    expect(stable.id).toBe(descriptor.id)
    expect(reopened.store.head(stable.id).epoch).toBe(oldHead.epoch + 1)
    expect(reopened.store.snapshotReason(stable.id, oldHead)).toBe('epochChanged')
    expect(p.mms.threads.listAllThreads()).toHaveLength(1)
  })

  it('keeps a stream while a session is subscribed, releases it after, and resumes an old cursor with a fresh snapshot', async () => {
    const p = await setup()
    let live: Awaited<ReturnType<typeof p.connect>> | undefined
    const adapter = new ThreadStreamAdapter({
      db: p.aDb,
      store: p.aStore,
      generations: p.aStore,
      identity: p.aIdentity,
      keys: p.aKeys,
      clock: systemClock,
      source: {
        snapshot: (threadId) => ({ kind: 'idle-test', threadId, at: Date.now() }),
        onThread: () => () => undefined
      },
      // The real check: is the connected peer being served this stream?
      isSubscribed: (stream) => live?.a.serves(stream) ?? false,
      idleMs: 0,
      staleMs: 0,
      sweepMs: 3_600_000
    })
    resources.push(() => adapter.close())
    const descriptor = adapter.activate('idle-thread')
    p.bStore.createStream(descriptor, 1)
    live = await p.connect(adapter.store)
    const caughtUp = () =>
      vi.waitFor(() =>
        expect(p.bStore.cursor(descriptor.id).seq).toBe(adapter.store.head(descriptor.id).seq)
      )
    const subscribe = () =>
      live!.b.subscribe(descriptor.id, {
        onRecord() {},
        onCaughtUp() {},
        onSnapshotInstalled() {},
        onError(code) {
          throw new Error(code)
        }
      })
    let subscription = subscribe()
    await caughtUp()
    await vi.waitFor(() => expect(live!.a.serves(descriptor.id)).toBe(true))
    // A subscribed peer keeps the stream, however long it has been quiet.
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(adapter.releaseIdle()).toBe(0)
    expect(() => adapter.ringStats(descriptor.id)).not.toThrow()

    // Once it leaves, the stream is released.
    const oldCursor = p.bStore.cursor(descriptor.id)
    subscription.close()
    await vi.waitFor(() => expect(live!.a.serves(descriptor.id)).toBe(false))
    expect(adapter.releaseIdle()).toBe(1)
    expect(() => adapter.ringStats(descriptor.id)).toThrow(
      expect.objectContaining({ code: 'stream_unknown' })
    )

    // A subscriber whose cursor is at the old head reopens it and is sent the new snapshot,
    // not told to start over.
    adapter.store.getStream(descriptor.id)
    expect(adapter.store.head(descriptor.id).seq).toBeGreaterThan(oldCursor.seq)
    expect(adapter.store.snapshotReason(descriptor.id, oldCursor)).toBeUndefined()
    subscription = subscribe()
    await caughtUp()
    expect(p.bStore.cursor(descriptor.id).seq).toBeGreaterThan(oldCursor.seq)

    // The same after the stored records were dropped as stale.
    const dropCursor = p.bStore.cursor(descriptor.id)
    subscription.close()
    await vi.waitFor(() => expect(live!.a.serves(descriptor.id)).toBe(false))
    expect(adapter.releaseIdle()).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(adapter.dropStale()).toBe(1)
    adapter.store.getStream(descriptor.id)
    expect(adapter.store.snapshotReason(descriptor.id, dropCursor)).toBeUndefined()
    subscribe()
    await caughtUp()
    expect(p.bStore.cursor(descriptor.id).seq).toBeGreaterThan(dropCursor.seq)
  })

  it('installs a chunked large actual source snapshot over TLS', async () => {
    const p = await setup(),
      thread = p.mms.threads.createThread('Large display')
    const source = new MmsThreadSource(p.mms)
    const adapter = new ThreadStreamAdapter({
      db: p.aDb,
      store: p.aStore,
      generations: p.aStore,
      identity: p.aIdentity,
      keys: p.aKeys,
      clock: systemClock,
      source,
      maxRows: 8,
      maxBytes: 65536
    })
    resources.push(() => adapter.close())
    const descriptor = adapter.activate(thread.id)
    const projection = new ThreadDisplayProjection(thread.id)
    const message = {
      id: 'large-source-message',
      role: 'assistant' as const,
      content: 'z'.repeat(160000),
      timestamp: new Date().toISOString()
    }
    p.mms.threads.mutateThreadData(thread.id, () => ({ messages: [message] }))
    p.mms.orchestrator.getOrCreateSession(thread.id).messages = [message]
    // The change reaches the stream as the app sends it: an event too large for one record makes a fresh snapshot.
    p.mms.orchestrator.emit('thread-messages', { threadId: thread.id, messages: [message] })
    const large = allRecords(adapter, descriptor.id)
    expect(
      large.filter(
        (record) => decodeEnvelope(record.envelope).envelope.type === 'thread.snapshot.chunk'
      ).length
    ).toBeGreaterThan(4)
    let snapshot: unknown
    for (const record of large) {
      expect(record.envelope.length).toBeLessThanOrEqual(65536)
      const update = projection.accept(decodeEnvelope(record.envelope).envelope)
      if (update?.kind === 'snapshot') snapshot = update.value
    }
    expect(snapshot).toMatchObject({ messages: [{ content: message.content }] })
    p.bStore.createStream(descriptor, 1)
    const live = await p.connect(adapter.store)
    // Observe the transfer's actual terminal callbacks instead of waiting on elapsed time.
    await new Promise<void>((resolve, reject) => {
      const stop = live.b.onClosed((error) => reject(error ?? new Error('Snapshot carrier closed')))
      live.b.subscribe(descriptor.id, {
        onRecord() {},
        onCaughtUp() {},
        onSnapshotInstalled() {
          stop()
          resolve()
        },
        onError(code) {
          stop()
          reject(new Error(code))
        }
      })
    })
    expect(p.bStore.cursor(descriptor.id).seq).toBe(adapter.store.head(descriptor.id).seq)
    const receivedReader = p.bStore.openSnapshot(descriptor.id)
    expect(receivedReader.target.epoch).toBe(1)
    receivedReader.close()
    const bad = decodeEnvelope(large[1].envelope).envelope
    expect(() => new ThreadDisplayProjection(thread.id).accept(bad)).toThrow(
      expect.objectContaining({ code: 'bad_request' })
    )
  })

  it('installs a display snapshot larger than the live queue cap used to allow', async () => {
    const p = await setup(),
      thread = p.mms.threads.createThread('Huge display')
    // Like the product wiring, every appended display record is published to the live session.
    let publish: NetSyncSession['publishRecord'] | undefined
    const adapter = new ThreadStreamAdapter({
      db: p.aDb,
      store: p.aStore,
      generations: p.aStore,
      identity: p.aIdentity,
      keys: p.aKeys,
      clock: systemClock,
      source: new MmsThreadSource(p.mms),
      onRecord: (stream, record) => void publish?.(stream, record).catch(() => undefined),
      maxRows: 8,
      maxBytes: 65536
    })
    resources.push(() => adapter.close())
    const descriptor = adapter.activate(thread.id)
    // 8 MiB of content is about 11 MiB across 260 chunk records, all appended before the first send.
    const message = {
      id: 'huge-source-message',
      role: 'assistant' as const,
      content: 'z'.repeat(8 * 1024 * 1024),
      timestamp: new Date().toISOString()
    }
    p.mms.threads.mutateThreadData(thread.id, () => ({ messages: [message] }))
    p.mms.orchestrator.getOrCreateSession(thread.id).messages = [message]
    // The change reaches the stream as the app sends it: the event is too large for one record, so the display gets
    // a fresh snapshot, which truncates the stale history.
    p.mms.orchestrator.emit('thread-messages', { threadId: thread.id, messages: [message] })
    p.bStore.createStream(descriptor, 1)
    const live = await p.connect(adapter.store)
    publish = (stream, record) => live.a.publishRecord(stream, record)
    await new Promise<void>((resolve, reject) => {
      const stop = live.b.onClosed((error) => reject(error ?? new Error('Snapshot carrier closed')))
      live.b.subscribe(descriptor.id, {
        onRecord() {},
        onCaughtUp() {},
        onSnapshotInstalled() {
          stop()
          resolve()
        },
        onError(code) {
          stop()
          reject(new Error(code))
        }
      })
    })
    expect(p.bStore.cursor(descriptor.id).seq).toBe(adapter.store.head(descriptor.id).seq)
  }, 60_000)
})
