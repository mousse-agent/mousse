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
import { openSecureChannel } from '../../../../src/mms/net/link/secureChannel'
import { fingerprint } from '../../../../src/mms/net/link/selfSignedCert'
import { systemClock } from '../../../../src/mms/net/clock'
import { BRIDGE_REMOTE_METHODS, RemoteApi, MmsRemoteBackend } from '../../../../src/mms/bridge/remote'
import { newId, type NodeDelegation, type Roster } from '../../../../src/shared/net'
import { REFUSES_STREAMS } from '../../streamAuthority'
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
    return { a, b, transport }
  }
  return { ...p, connect }
}
describe('P3 real MMS remote Bridge', () => {
  it('never exposes a thread\'s permission mode: a remote client cannot loosen it', () => {
    const exposed = Object.keys(BRIDGE_REMOTE_METHODS)
    expect(exposed).not.toContain('threads.setPermissionMode')
    expect(exposed.filter((method) => /permission/i.test(method))).toEqual([])
  })

  it('never exposes Send now: a phone steers only its own runs', () => {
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
      'files.save',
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
  it('prepares a thread for a caller that may send to it, without a request key, a message or a ledger row', async () => {
    const p = await setup(),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Voice'),
      prepared = vi.spyOn(p.mms.orchestrator, 'prepareThread').mockImplementation(() => undefined)
    const prepare = (params: unknown) => b.rpc('thread.prepare', params, { id: newId('rpc'), deadlineMs: 2000 })
    // Each call counts: the second starts the five minutes again.
    expect(await prepare({ threadId: thread.id })).toEqual({ ok: true })
    expect(await prepare({ threadId: thread.id })).toEqual({ ok: true })
    expect(prepared.mock.calls).toEqual([[thread.id], [thread.id]])
    expect(p.aDb.database.prepare('SELECT count(*) AS n FROM net_executions WHERE target=?').get('thread.prepare')!.n).toBe(0)
    expect(p.mms.orchestrator.getMessagesForPersistence(thread.id)).toEqual([])
    await expect(prepare({ threadId: thread.id, content: 'hi' })).rejects.toMatchObject({ code: 'bad_request' })
    await expect(prepare({ threadId: 'elsewhere' })).rejects.toMatchObject({ code: 'stream_unknown' })
    expect(prepared).toHaveBeenCalledTimes(2)
  })
  it('refuses to prepare a thread for a caller that may only read', async () => {
    const p = await setup(['read']),
      { b } = await p.connect(),
      thread = p.mms.threads.createThread('Voice'),
      prepared = vi.spyOn(p.mms.orchestrator, 'prepareThread').mockImplementation(() => undefined)
    await expect(b.rpc('thread.prepare', { threadId: thread.id }, { id: newId('rpc'), deadlineMs: 2000 })).rejects.toMatchObject({ code: 'forbidden' })
    expect(prepared).not.toHaveBeenCalled()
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
    expect(await first.b.rpc('threads.create', { name: 'Kept' }, { id, idem: 'kept', deadlineMs: 2000 })).toMatchObject({ thread: { name: 'Kept' } })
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
    p.mms.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: p.mms.getProfileHomeDir() }))
    // The turn runs on the profile's default model, a pi instance over a scripted adapter.
    p.mms.settings.set({ provider: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'fixture' } })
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
    await p.mms.orchestrator.enqueueAndDrain(thread.id, { content: 'Desktop prompt', mode: 'agent' }, { starter: 'local', source: 'gui' })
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
})
