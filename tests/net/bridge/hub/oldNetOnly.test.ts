/**
 * What only the older networking has of a computer's requests to another (`BridgeHub`): a dispatch that carries its Git
 * bundle, which opens an artifact stream there first, and a device's capabilities on the user's signed list. This file
 * goes with it.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { NetError, newId, type NodeDelegation, type Roster } from '../../../../src/shared/net'
import { canonicalJson } from '../../../../src/mms/net/sync/codec'
import { executeBridgeHubLocal } from '../../../../src/mms/bridge/hub'
import { validateHubParams } from '../../../../src/mms/bridge/hub/validation'
import { cleanup } from './fixture'
import { oldNetFixture } from './oldNetFixture'
import type { BridgeDispatchInput } from '../../../../src/shared/bridge'
afterEach(cleanup)
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
const input: BridgeDispatchInput = {
  repoId: `repo_${'a'.repeat(64)}`,
  baseCommit: 'a'.repeat(40),
  agent: 'fixture',
  prompt: 'Portable request',
  limits: { maxTurns: 1, maxToolCalls: 2, maxElapsedMs: 1000 }
}

it('journals bundle identifiers before disk/network, uploads an actual Git bundle, and verifies the signed exact dispatch result', async () => {
  const f = await oldNetFixture()
  const repo = join(f.callerPath, 'repository')
  mkdirSync(repo)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Hub Fixture')
  git('config', 'user.email', 'hub-fixture@example.invalid')
  writeFileSync(join(repo, 'file.txt'), 'Bundle content\n')
  git('add', 'file.txt')
  git('commit', '-m', 'Bundle fixture')
  const commit = git('rev-parse', 'HEAD'),
    bundleFile = join(f.callerPath, 'input.bundle')
  git('bundle', 'create', bundleFile, 'HEAD')
  const bytes = readFileSync(bundleFile),
    request = { ...input, baseCommit: commit },
    id = newId('rpc'),
    alias = newId('rpc')
  let effects = 0
  f.targetRpc.register({
    method: 'bridge.dispatch',
    capability: 'write',
    mutating: true,
    uploadEnabled: true,
    validate: (value) => validateHubParams('bridge.dispatch', value),
    handle: async (value, context) => {
      const params = value as BridgeDispatchInput,
        received = f.targetArtifacts.input(params.inputBundle!, context, 'bridge.dispatch')
      expect(Buffer.from(received)).toEqual(bytes)
      const verifyRepo = join(f.targetPath, 'bundle-target')
      mkdirSync(verifyRepo, { recursive: true })
      execFileSync('git', ['-C', verifyRepo, 'init'], { stdio: 'ignore' })
      const receivedPath = join(verifyRepo, 'received.bundle')
      writeFileSync(receivedPath, received)
      execFileSync('git', ['-C', verifyRepo, 'bundle', 'verify', receivedPath], { stdio: 'ignore' })
      effects++
      const publication = f.targetArtifacts.preparePublication(
          bytes,
          'application/x-git-bundle',
          context,
          'bridge.dispatch'
        ),
        dispatch = newId('dispatch'),
        self = f.targetIdentity.self()!,
        root = f.targetKeys.rootKey()!,
        roster = f.targetIdentity.verifySigned<Roster>(f.targetIdentity.roster()!, root),
        delegation = roster.nodes
          .map((row) => f.targetIdentity.verifySigned<NodeDelegation>(row, root))
          .find((row) => row.subject === self.node)!
      context.onTerminalCommit!(() => publication.commit())
      return f.targetIdentity.signAsNode({
        v: 1,
        kind: 'bridge.dispatch.result.v1',
        dispatch,
        execution: context.execution,
        rpc: context.id,
        requestHash: digest(params),
        author: { user: self.user, node: self.node, keyEpoch: delegation.keyEpoch },
        issuedAt: Date.now(),
        repoId: params.repoId,
        baseCommit: params.baseCommit,
        headCommit: commit,
        branch: `mousse/agent/${dispatch}`,
        ref: `refs/mousse/dispatch/${dispatch}`,
        bundleHash: createHash('sha256').update(bytes).digest('hex'),
        artifact: publication.ref,
        agent: { definitionId: 'fixture', revision: '1', profileId: 'fixture' },
        threadId: 'verified-thread',
        errors: []
      })
    }
  })
  const first = await f.connect()
  const hub = f.hub()
  expect(
    hub.prepareDispatchWithBundle(f.targetNode, request, bytes, { id, idem: 'dispatch-bundle' })
  ).toBe(id)
  expect(
    hub.prepareDispatchWithBundle(f.targetNode, request, bytes, {
      id: alias,
      idem: 'dispatch-bundle'
    })
  ).toBe(alias)
  expect(hub.canonicalRequest(alias, 'bridge.dispatch', f.targetNode)).toBe(id)
  expect(f.targetStore.listStreams({ kind: 'node.artifact' })).toHaveLength(0)
  expect(effects).toBe(0)
  expect(() =>
    hub.prepareDispatchWithBundle(f.targetNode, { ...request, prompt: 'different' }, bytes, {
      id: newId('rpc'),
      idem: 'dispatch-bundle'
    })
  ).toThrow(expect.objectContaining({ code: 'conflict' }))
  const dispatch = f.targetRpc.dispatch.bind(f.targetRpc)
  let drop = true
  f.targetRpc.dispatch = async (...args) => {
    const result = await dispatch(...args)
    if (args[0] === 'bridge.dispatch' && drop) {
      drop = false
      first.transport.cut()
    }
    return result
  }
  await expect(hub.resumeDispatchWithBundle(alias)).rejects.toBeDefined()
  expect(effects).toBe(1)
  expect(hub.status(id).state).toBe('unknown')
  await f.restartCaller()
  expect(await f.hub().resumeDispatchWithBundle(alias)).toMatchObject({
    kind: 'bridge.dispatch.result.v1',
    rpc: id,
    baseCommit: commit,
    headCommit: commit
  })
  expect(effects).toBe(1)
  expect(await f.hub().query(alias)).toMatchObject({ rpc: id })
  expect(effects).toBe(1)
  const plan = JSON.parse(
    String(
      f.callerDb().database.prepare('SELECT record FROM net_bridge_hub_inputs WHERE id=?').get(id)!
        .record
    )
  )
  expect(plan).toMatchObject({
    phase: 'published',
    event: expect.stringMatching(/^evt_/),
    open: expect.stringMatching(/^rpc_/)
  })
  expect(f.targetStore.getById(plan.descriptor.id, plan.event)).toBeDefined()
})

it('keeps a dispatch input cancelled when the cancel comes while its bundle is being published', async () => {
  const f = await oldNetFixture()
  let effects = 0
  f.targetRpc.register({
    method: 'bridge.dispatch',
    capability: 'write',
    mutating: true,
    uploadEnabled: true,
    validate: (value) => validateHubParams('bridge.dispatch', value),
    handle: async () => {
      effects++
      throw new Error('a cancelled dispatch must not run')
    }
  })
  const { caller } = await f.connect()
  let release!: () => void,
    reached!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve)),
    appending = new Promise<void>((resolve) => (reached = resolve))
  const append = caller.append.bind(caller)
  caller.append = async (...args: Parameters<typeof caller.append>) => {
    reached()
    await gate
    return append(...args)
  }
  const hub = f.hub(),
    id = hub.prepareDispatchWithBundle(f.targetNode, input, Buffer.from('bundle bytes'), {
      idem: 'cancel-while-publishing'
    })
  const resumed = hub.resumeDispatchWithBundle(id)
  await appending
  await hub.cancel(id)
  release()
  await expect(resumed).rejects.toMatchObject({ code: 'cancelled' })
  const plan = JSON.parse(
    String(
      f.callerDb().database.prepare('SELECT record FROM net_bridge_hub_inputs WHERE id=?').get(id)!
        .record
    )
  )
  expect(plan.phase).toBe('cancelled')
  await expect(hub.resumeDispatchWithBundle(id)).rejects.toMatchObject({ code: 'cancelled' })
  expect(effects).toBe(0)
})

it('holds a request to the capabilities signed for the device, and gives no held result once it is revoked', async () => {
  const f = await oldNetFixture(['read'])
  await f.connect()
  await expect(
    executeBridgeHubLocal(f.hub(), 'bridge.hub.send', {
      ref: { nodeId: f.targetNode, entityId: 'thread' },
      content: 'deny',
      options: { id: newId('rpc') }
    })
  ).rejects.toMatchObject({ code: 'forbidden' })
  const id = f.hub().prepare(f.targetNode, 'projects.list', {})
  await f.hub().submit(id)
  f.targetIdentity.revoke(f.callerNode)
  f.callerIdentity().acceptRoster(f.targetIdentity.roster()!, f.targetKeys.rootKey()!)
  await expect(f.hub().query(id)).rejects.toMatchObject({ code: 'revoked' })
})

it('puts a list longer than one reply back together from its pages, and refuses one whose pages do not come', async () => {
  const f = await oldNetFixture()
  await f.connect()
  for (let i = 0; i < 140; i++) f.mms.threads.createThread(`Thread ${i} ${'x'.repeat(480)}`)
  const threads = () => executeBridgeHubLocal(f.hub(), 'bridge.hub.threads', { target: f.targetNode }) as Promise<{ threads: unknown[] }>
  expect((await threads()).threads).toHaveLength(140)
  const request = f.targetRpc.request.bind(f.targetRpc)
  f.targetRpc.request = (header, ...rest) => request(header.method === 'reply.page' ? { ...header, params: { ...(header.params as object), id: 'gone' } } : header, ...rest)
  await expect(threads()).rejects.toMatchObject({ code: 'snapshot_required' })
})

it('sends a read again beside its first try still running there, and keeps neither its answer nor its refusal', async () => {
  const f = await oldNetFixture()
  await f.connect()
  f.mms.threads.createThread('First')
  const id = newId('rpc'),
    sent: Array<{ id: string; idem?: string }> = []
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const request = f.targetRpc.request.bind(f.targetRpc)
  f.targetRpc.request = async (header, ...rest) => {
    sent.push({ id: header.id, idem: header.idem })
    if (sent.length === 1) await held
    if (sent.length === 3) throw new NetError('forbidden')
    return request(header, ...rest)
  }
  f.hub().prepare(f.targetNode, 'threads.list', {}, { id, idem: 'list', deadlineMs: 300 })
  await expect(f.hub().submit(id)).rejects.toMatchObject({ code: 'deadline_exceeded' })
  const first = { threads: [{ name: 'First' }] }
  expect(await f.hub().submit(id)).toMatchObject(first)
  expect(f.caller().state()).toBe('open')
  await expect(f.hub().submit(id)).rejects.toMatchObject({ code: 'forbidden' })
  expect(f.hub().status(id)).toMatchObject({ state: 'failed', error: 'forbidden' })
  expect(await f.hub().submit(id)).toMatchObject(first)
  expect(f.hub().status(id)).not.toHaveProperty('error')
  expect(new Set(sent.map((each) => each.id)).size).toBe(4)
  expect(sent.map((each) => each.idem)).toEqual(['list', undefined, undefined, undefined])
  const row = f.callerDb().database.prepare('SELECT record FROM net_bridge_hub_requests WHERE id=?').get(id) as { record: string }
  expect(JSON.parse(row.record)).toMatchObject({ state: 'completed' })
  expect(row.record).not.toContain('First')
  release()
})
