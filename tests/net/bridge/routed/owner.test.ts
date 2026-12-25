import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OwnerRoutes,
  refusalOf,
  validateRoutedParams
} from '../../../../src/mms/bridge/routed/OwnerRoutes'
import { SqliteBridgeAudit } from '../../../../src/mms/net/store/audit'
import { systemClock } from '../../../../src/mms/net/clock'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { CommandRejection, RunStoreError } from '../../../../src/mms/run/db/RunStoreError'
import { ROUTED_AGENT_JOIN_KEY, ROUTED_AGENT_JOIN_SINCE, ROUTED_AGENT_KEY, ROUTED_METHODS, isRoutedReply, routedKeysAt, routedNetMethod, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { newId } from '../../../../src/shared/net'
import type { PermissionMode } from '../../../../src/shared/permissionMode'
import { ThreadActionService } from '../../../../src/mms/actions/ThreadActionService'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import { withBuiltInAgents } from '../../../../src/mms/run/testkit/harness'
import { cleanup, fixture, resources } from '../hub/fixture'
import { holdTurn, scriptTurns } from './routerFixture'

afterEach(cleanup)

function repo(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'routed-repo-')))
  resources.push(() => rmSync(path, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: path, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'owner@example.test')
  git('config', 'user.name', 'Owner')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(path, 'a.txt'), 'one\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'first')
  return path
}

/** The computer that runs the threads, with every routed row registered and one other computer connected. */
async function owner(
  options: {
    maxMode?: PermissionMode
  } = {}
) {
  const f = await fixture()
  const { policy } = f
  const audit = new SqliteBridgeAudit(f.targetDb, systemClock)
  if (options.maxMode) policy.set(f.callerNode, { maxPermissionMode: options.maxMode })
  new OwnerRoutes({
    services: f.mms,
    rpc: f.targetRpc,
    policy,
    audit,
    track: (work) => work
  }).register()
  const protocolEvents: Array<{ type: string; data: unknown; threadId?: string }> = []
  const listen = (data: unknown) => protocolEvents.push(data as never)
  f.mms.events.on('protocol:event', listen)
  resources.push(() => f.mms.events.off('protocol:event', listen))
  /** One routed call, as the computer that is not the owner makes it. Durable rows carry an idempotency key. */
  const call = async (
    method: string,
    params: Record<string, unknown>,
    idem?: string
  ): Promise<RoutedReply> => {
    const row = ROUTED_METHODS[method]
    const reply = await f.caller().rpc(routedNetMethod(method), params, {
      id: newId('rpc'),
      ...(row.durable ? { idem: idem ?? `idem-${newId('rpc')}` } : {}),
      deadlineMs: 20_000
    })
    expect(isRoutedReply(reply)).toBe(true)
    return reply as RoutedReply
  }
  const ok = async (method: string, params: Record<string, unknown>) => {
    const reply = await call(method, params)
    if (!reply.ok) throw new Error(`${method} refused: ${reply.error.code}: ${reply.error.message}`)
    return reply.result as Record<string, any>
  }
  const thread = (name = 'A thread', projectId?: string, projectPath?: string) =>
    f.mms.threads.createThread(name, projectId, projectPath, {})
  return { f, policy, audit, call, ok, thread, protocolEvents }
}

describe('the routed methods the owner registers', () => {
  it("takes a person's Steer and a voice chat's message with a send, never with an agent's mark", () => {
    const row = ROUTED_METHODS['orchestrator.send']!
    const send = { threadId: 'thread-1', content: 'Look at this' }
    const agent = { thread: 'sender-thread', run: 'sender-run', title: 'Planner', hops: 1, mode: 'accept_edits', webhookRooted: false }
    expect(() => validateRoutedParams('orchestrator.send', row, { ...send, steer: true, steerRunId: 'run-1', spoken: true })).not.toThrow()
    for (const key of ['steer', 'steerRunId', 'spoken'])
      expect(() => validateRoutedParams('orchestrator.send', row, { ...send, [key]: key === 'steerRunId' ? 'run-1' : true, [ROUTED_AGENT_KEY]: agent }), key)
        .toThrow(expect.objectContaining({ code: 'bad_request' }))
    const queueRow = ROUTED_METHODS['queue.enqueue']!
    expect(() => validateRoutedParams('queue.enqueue', queueRow, { ...send, spoken: true })).not.toThrow()
    expect(() => validateRoutedParams('queue.enqueue', queueRow, { ...send, spoken: true, [ROUTED_AGENT_KEY]: agent }))
      .toThrow(expect.objectContaining({ code: 'bad_request' }))
  })

  it("takes agentJoin only as true and only with an agent's mark, from its own version", () => {
    const row = ROUTED_METHODS['orchestrator.send']!
    const send = { threadId: 'thread-1', content: 'Look at this' }
    const agent = { thread: 'sender-thread', run: 'sender-run', title: 'Planner', hops: 1, mode: 'accept_edits', webhookRooted: false }
    expect(() => validateRoutedParams('orchestrator.send', row, { ...send, [ROUTED_AGENT_KEY]: agent, [ROUTED_AGENT_JOIN_KEY]: true })).not.toThrow()
    for (const wrong of [{ ...send, [ROUTED_AGENT_JOIN_KEY]: true }, { ...send, [ROUTED_AGENT_KEY]: agent, [ROUTED_AGENT_JOIN_KEY]: 'yes' }])
      expect(() => validateRoutedParams('orchestrator.send', row, wrong)).toThrow(expect.objectContaining({ code: 'bad_request' }))
    expect(routedKeysAt(row, ROUTED_AGENT_JOIN_SINCE)).toContain(ROUTED_AGENT_JOIN_KEY)
    expect(routedKeysAt(row, ROUTED_AGENT_JOIN_SINCE - 1)).not.toContain(ROUTED_AGENT_JOIN_KEY)
  })

  it("takes a voice chat's steer from version 4, never with an agent's mark", () => {
    const row = ROUTED_METHODS['orchestrator.steer']!
    const steer = { threadId: 'thread-1', text: 'Shorter, please' }
    const agent = { thread: 'sender-thread', run: 'sender-run', title: 'Planner', hops: 1, mode: 'accept_edits', webhookRooted: false }
    expect(routedKeysAt(row, 4)).toContain('spoken')
    expect(routedKeysAt(row, 3)).not.toContain('spoken')
    expect(() => validateRoutedParams('orchestrator.steer', row, { ...steer, spoken: true })).not.toThrow()
    expect(() => validateRoutedParams('orchestrator.steer', row, { ...steer, spoken: true, [ROUTED_AGENT_KEY]: agent }))
      .toThrow(expect.objectContaining({ code: 'bad_request' }))
  })
})

describe('reads and refusals', () => {
  it('answers a refusal the way the owner window gets it, completed in the ledger and not uncertain', async () => {
    const { call, ok, thread, f, audit } = await owner({ maxMode: 'accept_edits' })
    const t = thread()
    const queued = await ok('queue.enqueue', { threadId: t.id, content: 'later' })
    expect(queued.item).toMatchObject({ content: 'later', permissionMode: 'accept_edits' })

    // A stale queue revision keeps its code and details.
    const stale = await call('queue.reorder', {
      threadId: t.id,
      orderedIds: [queued.item.id],
      expectedRevision: 'not-the-revision'
    })
    expect(stale).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'revision_mismatch',
        details: expect.objectContaining({ expectedRevision: 'not-the-revision' })
      })
    })

    // The device's limit: a mode above it is refused with the limit named; a stricter mode is set.
    const above = await call('threads.setPermissionMode', { threadId: t.id, mode: 'full' })
    expect(above).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'permission_mode_above_ceiling',
        details: expect.objectContaining({ limit: 'accept_edits', reason: 'device_limit' })
      })
    })
    expect(f.mms.threads.getThread(t.id)!.permissionMode).toBeUndefined()
    expect(
      (await ok('threads.setPermissionMode', { threadId: t.id, mode: 'ask' })).thread
    ).toMatchObject({ permissionMode: 'ask' })

    // The refusal is a completed request: a retry with the same key gets the same refusal and runs nothing again.
    const key = 'mode-retry-1'
    const first = await call('threads.setPermissionMode', { threadId: t.id, mode: 'full' }, key)
    const rows = audit.recent(100, f.callerNode).length
    expect(await call('threads.setPermissionMode', { threadId: t.id, mode: 'full' }, key)).toEqual(
      first
    )
    expect(audit.recent(100, f.callerNode).length).toBe(rows)
    const stored = f.targetDb.database
      .prepare(
        "SELECT state, result FROM net_executions WHERE target='routed.threads.setPermissionMode' AND trigger=?"
      )
      .get(key) as { state: string; result: string }
    expect(stored.state).toBe('completed')
    expect(JSON.parse(stored.result)).toMatchObject({
      ok: false,
      error: { code: 'permission_mode_above_ceiling' }
    })
    // The mode change the person made is on the thread's record with the computer that made it.
    const events = f.mms.runEngine.store.db
      .statement(
        "SELECT payload FROM thread_events WHERE thread_id = ? AND type = 'thread.permission_mode'"
      )
      .all(t.id) as Array<{ payload: string }>
    expect(events.map((row) => JSON.parse(row.payload))).toEqual([
      expect.objectContaining({ to: 'ask', node: f.callerNode })
    ])
  }, 60_000)

  it("refuses a model id with the effort glued on, with the owner's words, and changes nothing", async () => {
    const { call, thread, f } = await owner()
    withBuiltInAgents(f.mms.providerInstances)
    const t = thread()
    const key = 'model-suffix-1'
    const reply = await call('threads.setModel', { threadId: t.id, model: { instanceId: 'claude', model: 'claude-opus-4-8:high' } }, key)
    expect(reply).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'bad_request', message: 'Use the listed model ID and pass its reasoning effort separately.' })
    })
    expect(f.mms.threads.getThread(t.id)!.modelOverride).toBeUndefined()
    const stored = f.targetDb.database
      .prepare("SELECT state FROM net_executions WHERE target='routed.threads.setModel' AND trigger=?")
      .get(key) as { state: string }
    expect(stored.state).toBe('completed')
  }, 60_000)

  it('reports which errors are refusals', () => {
    expect(
      refusalOf(new DomainRpcError('thread_not_found', 'Thread not found', { threadId: 't' }))
    ).toEqual({ code: 'thread_not_found', message: 'Thread not found', details: { threadId: 't' } })
    expect(refusalOf(new CommandRejection('thread_busy', 'busy'))).toMatchObject({
      code: 'thread_busy'
    })
    // A failed write may have changed part of the thread: never a refusal.
    for (const code of ['storage_full', 'storage_corrupt', 'stale_write', 'internal'] as const)
      expect(refusalOf(new RunStoreError(code)), code).toBeUndefined()
    expect(refusalOf(new Error('plain'))).toBeUndefined()
    expect(refusalOf(new TypeError('bug'))).toBeUndefined()
    expect(refusalOf('text')).toBeUndefined()
  })
})

describe('files and the folder of a thread', () => {
  it('reads inside the thread folder, and never falls back to the home folder', async () => {
    const { ok, call, thread, f } = await owner()
    const path = repo()
    const project = f.mms.projects.openProject(path)
    const t = thread('With folder', project.id, path)
    const listed = await ok('files.list', { threadId: t.id })
    expect((listed.entries as Array<{ name: string }>).map((entry) => entry.name)).toContain(
      'a.txt'
    )
    expect(await ok('files.read', { projectId: project.id, path: 'a.txt' })).toMatchObject({
      path: 'a.txt',
      content: expect.stringContaining('one')
    })
    // The panel is told why, as the owner's own window is, and a path that leaves the folder has a code of its own.
    expect(await call('files.read', { threadId: t.id, path: '../outside.txt' })).toMatchObject({
      ok: false,
      error: { code: 'path_outside_folder', message: 'Path is outside the project root' }
    })
    expect(await call('files.read', { threadId: t.id, path: 'missing.txt' })).toMatchObject({
      ok: false,
      error: { code: 'file_unavailable' }
    })

    expect(await call('files.list', { threadId: 'no-such-thread' })).toMatchObject({
      ok: false,
      error: { code: 'thread_not_found' }
    })
    expect(await call('files.list', { projectId: 'no-such-project' })).toMatchObject({
      ok: false,
      error: { code: 'project_not_found' }
    })
    // A thread with no folder lists nothing rather than the home folder.
    const loose = thread('No folder')
    expect(await call('files.list', { threadId: loose.id })).toMatchObject({
      ok: false,
      error: { code: 'thread_has_no_folder' }
    })
  }, 120_000)
})

describe('a routed call runs as a person on another computer', () => {
  it('gives a queued message the limit of its device, and a steer that must wait too', async () => {
    const { ok, thread, f } = await owner({ maxMode: 'ask' })
    const t = thread()
    const turn = holdTurn(f.mms, 'Done.')
    void ok('orchestrator.send', { threadId: t.id, content: 'work' })
    await turn.entered
    const queued = await ok('queue.enqueue', { threadId: t.id, content: 'wait' })
    expect(queued.item.permissionMode).toBe('ask')
    expect(
      f.mms.orchestrator.listQueue(t.id).find((item) => item.id === queued.item.id)
    ).toMatchObject({ permissionMode: 'ask' })
    const steer = vi
      .spyOn(f.mms.orchestrator, 'steerThreadOrEnqueue')
      .mockReturnValue({ steered: false, queued: true })
    await ok('orchestrator.steer', { threadId: t.id, text: 'also this' })
    expect(steer).toHaveBeenCalledWith(
      t.id,
      'also this',
      expect.objectContaining({ source: 'gui', permissionMode: 'ask' })
    )
    vi.restoreAllMocks()
    turn.release()
  }, 60_000)

  it("keeps the sender's id on a message it queues, and hands the message's pictures over one at a time, never in an answer", async () => {
    const { ok, thread, f } = await owner({ maxMode: 'ask' })
    const t = thread()
    const turn = holdTurn(f.mms, 'Done.')
    void ok('orchestrator.send', { threadId: t.id, content: 'work' })
    await turn.entered
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const queued = await ok('queue.enqueue', { threadId: t.id, content: 'Unable to enable', images: [{ name: 'shot.png', mimeType: 'image/png', data }], requestId: 'send-1' })
    const waiting = { id: queued.item.id, clientRequestId: 'send-1', images: [{ name: 'shot.png', mimeType: 'image/png' }] }
    expect(queued.item).toMatchObject(waiting)
    const listed = await ok('queue.list', { threadId: t.id })
    expect(listed.items).toMatchObject([waiting])
    expect(JSON.stringify([queued, listed])).not.toContain(data)
    expect(await ok('thread.messageImage', { threadId: t.id, queueItemId: queued.item.id, index: 0 })).toMatchObject({ name: 'shot.png', mimeType: 'image/png', data })
    turn.release()
  }, 60_000)

  it('runs a message a phone adds to the queue of an idle thread, first after a Stop, and then what the Stop held', async () => {
    const { ok, thread, f } = await owner({ maxMode: 'full' })
    const t = thread()
    const ran: string[] = []
    const first = Promise.withResolvers<void>()
    scriptTurns(f.mms, async ({ prompt, signal }) => {
      ran.push(prompt)
      if (prompt === 'first') {
        signal.addEventListener('abort', () => first.resolve(), { once: true })
        await first.promise
      }
      return 'Done.'
    })
    const idle = () => vi.waitFor(() => expect(f.mms.orchestrator.isActiveTurnRunning(t.id)).toBe(false), { timeout: 10_000 })
    void ok('orchestrator.send', { threadId: t.id, content: 'first' }).catch(() => undefined)
    await vi.waitFor(() => expect(ran).toEqual(['first']), { timeout: 10_000 })
    await ok('queue.enqueue', { threadId: t.id, content: 'held' })
    await ok('orchestrator.abort', { threadId: t.id })
    await idle()
    expect(f.mms.orchestrator.listQueue(t.id)).toMatchObject([{ content: 'held', heldAfterStop: true }])

    // The phone app adds to the queue whenever something waits there, also when nothing runs.
    await ok('queue.enqueue', { threadId: t.id, content: 'new' })
    await vi.waitFor(() => expect(ran).toEqual(['first', 'new', 'held']), { timeout: 10_000 })
    await idle()
    expect(f.mms.orchestrator.listQueue(t.id)).toEqual([])
  }, 60_000)

  it('brings an archived thread back when a message is added to its queue, and runs it', async () => {
    const { ok, thread, f } = await owner({ maxMode: 'full' })
    const t = thread()
    const ran: string[] = []
    scriptTurns(f.mms, async ({ prompt }) => { ran.push(prompt); return 'Done.' })
    await f.mms.orchestrator.archiveThread(t.id, true)
    await ok('queue.enqueue', { threadId: t.id, content: 'back to it' })
    await vi.waitFor(() => expect(ran).toEqual(['back to it']), { timeout: 10_000 })
    expect(f.mms.threads.getThread(t.id)!.archivedAt).toBeUndefined()
  }, 60_000)

  it.each([
    ['a subagent on another computer', 'runs_on_other_computer', { runsOn: { node: 'n_far', computerName: 'Laptop' } }],
    ['a helper its runtime runs', 'runtime_owned', {
      native: { runtime: 'claude', instanceId: 'claude', sessionEpoch: 'e1', agentId: 'toolu_1', sendTo: 'helper-a', hostRunId: 'run-1', state: 'running' }
    }]
  ] as const)('queues nothing on the thread that stands in for %s: no turn of it runs here', async (_what, code, marks) => {
    const { call, thread, f } = await owner({ maxMode: 'full' })
    const parent = thread('Lead')
    const relationship = 'native' in marks ? 'native' as const : 'subagent' as const
    const t = f.mms.threads.createThread('Stand-in', undefined, undefined, { ...marks, lineage: { parentThreadId: parent.id, rootThreadId: parent.id, relationship } })
    const ran: string[] = []
    scriptTurns(f.mms, async ({ prompt }) => { ran.push(prompt); return 'Done.' })
    expect(await call('queue.enqueue', { threadId: t.id, content: 'run here' })).toMatchObject({ ok: false, error: { code } })
    expect(f.mms.orchestrator.listQueue(t.id)).toEqual([])
    expect(ran).toEqual([])
  }, 60_000)

  it('is refused the things only a window of this computer may do', async () => {
    const { call, f } = await owner()
    // Nothing for a local window is reachable: not routed, so not registered.
    for (const method of ['files.root'])
      await expect(
        f
          .caller()
          .rpc(
            routedNetMethod(method),
            {},
            { id: newId('rpc'), idem: `x-${method}`, deadlineMs: 5000 }
          )
      ).rejects.toMatchObject({ code: 'forbidden' })
    expect(await call('threads.list', {})).toMatchObject({ ok: true })
  }, 60_000)
})

describe('the profile barrier and the audit', () => {
  it('records an Undo as done here only once it was confirmed, not when it answers what it would change', async () => {
    const { ok, thread, audit, f } = await owner()
    const path = repo()
    const t = thread('With a turn', f.mms.projects.openProject(path).id, path)
    const directory = f.mms.threads.getThreadDir(t.id)
    const workspacePath = (await new ThreadWorkspaceManager(directory).provision(t.id, 'main', path)).worktreePath
    await new ThreadActionService(directory).runCheckpointedAction(
      { threadId: t.id, turnId: 'turn', conversationBranchId: 'main', workspacePath, presentationMessageStart: 0, presentationMessageEnd: 1 },
      () => writeFileSync(join(workspacePath, 'a.txt'), 'agent\n')
    )
    const undone = () => audit.recent(100, f.callerNode).filter((row) => row.method === 'actions.undoLatest').length
    const review = await ok('actions.undoLatest', { threadId: t.id })
    expect([review.files, undone()]).toEqual([[{ path: 'a.txt', change: 'changed' }], 0])
    await ok('actions.undoLatest', { threadId: t.id, reviewedDiffSha: review.diffSha })
    expect(undone()).toBe(1)
  }, 60_000)

  it('holds the profile request barrier while a call runs, and is refused once the profile drains', async () => {
    const { ok, call, thread, f } = await owner()
    const t = thread()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    vi.spyOn(f.mms.orchestrator, 'getContextUsage').mockImplementation(async () => {
      await held
      return { used: 1, limit: 2 } as never
    })
    const running = ok('orchestrator.contextUsage', { threadId: t.id })
    await vi.waitFor(() =>
      expect(f.mms.getOwnedActivity()['rpc:orchestrator.contextUsage']).toBe(1)
    )
    release()
    expect(await running).toMatchObject({ used: 1 })
    await vi.waitFor(() =>
      expect(f.mms.getOwnedActivity()['rpc:orchestrator.contextUsage'] ?? 0).toBe(0)
    )
    vi.restoreAllMocks()

    f.mms.beginShutdown()
    const draining = await call('threads.get', { threadId: t.id })
    expect(draining).toMatchObject({ ok: false, error: { code: 'profile_draining' } })
  }, 60_000)
})
