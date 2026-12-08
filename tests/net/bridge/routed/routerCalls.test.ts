/**
 * What the router does with a call on its way: refusals that reach the window unchanged, the words for
 * a computer that refused or is older, a lost reply, big replies and queue changes.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { NetError, newId, type NodeId, type RpcId } from '../../../../src/shared/net'
import { RoutedClient, type RoutedClientDeps } from '../../../../src/mms/bridge/routed/RoutedClient'
import { FIRST_SEND_BINDING_CAPABILITY } from '../../../../src/mms/protocol/types'
import { atomicWriteJsonSync } from '../../../../src/mms/data/AtomicFs'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import * as worktreeCheckout from '../../../../src/mms/worktree/worktreeCheckout'
import type { GitStatusSnapshot } from '../../../../src/shared/types'
import { BotEngineError } from '../../../../src/mms/bots/activation/BotEngine'
import { MODEL_UNAVAILABLE_TEXT } from '../../../../src/mms/bots/setupRefusals'
import { cleanupAll, linked } from './routerFixture'
import { pngBuffer } from '../../../support/imageData'

afterAll(cleanupAll)

type SyncSessionLike = Record<string, any>

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)

/** A client whose session is wrapped, so a test can change what the other computer says or drops a reply. */
function clientWith(overrides: (session: SyncSessionLike) => SyncSessionLike): RoutedClient {
  /** The session's methods, bound, so only the ones a test replaces differ. */
  const wrap = (real: SyncSessionLike): SyncSessionLike => {
    const changed = overrides(real)
    return new Proxy(real, {
      get: (target, key) => {
        if (typeof key === 'string' && key in changed) return changed[key]
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
  }
  const wrapped = new WeakMap<object, SyncSessionLike>()
  return new RoutedClient({
    session: (node: NodeId) => {
      const real = t.caller.net.session(node) as unknown as SyncSessionLike
      let proxy = wrapped.get(real)
      if (!proxy) wrapped.set(real, (proxy = wrap(real)))
      return proxy as never
    },
    computer: (node) => t.router.computer(node),
    signal: new AbortController().signal,
    // A wait for the computer listens to the router's own directory, as the router's client does.
    changed: (t.router.client as unknown as { deps: Pick<RoutedClientDeps, 'changed'> }).deps.changed,
    stager: (t.router.client as unknown as { deps: { stager?: never } }).deps.stager
  })
}
const withClient = async <T>(client: RoutedClient, run: () => Promise<T>): Promise<T> => {
  const original = t.router.client
  const inside = t.router.attached as unknown as { options: { client: RoutedClient } }
  ;(t.router as unknown as { client: RoutedClient }).client = client
  inside.options.client = client
  try {
    return await run()
  } finally {
    ;(t.router as unknown as { client: RoutedClient }).client = original
    inside.options.client = original
  }
}

it('reports provisioning from the owner before the checkout exists', async () => {
  const repo = join(t.owner.getProfileHomeDir(), 'routed-provisioning')
  mkdirSync(repo)
  execFileSync('git', ['init', '-qb', 'main'], { cwd: repo })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base'], { cwd: repo })
  const project = t.owner.projects.openProject(repo)
  const thread = t.owner.threads.createThread('Provisioning Git', project.id, repo, { started: true, worktreeEnabled: true })
  const manager = new ThreadWorkspaceManager(t.owner.threads.getThreadDir(thread.id))
  const threadId = t.qualified(thread.id)
  const beforeCheckout = Promise.withResolvers<string>()
  const gate = Promise.withResolvers<void>()
  // A new thread's worktree is registered first (`git worktree add --no-checkout`) and its files written after.
  const registerWorktree = worktreeCheckout.registerWorktree
  const hold = vi.spyOn(worktreeCheckout, 'registerWorktree').mockImplementationOnce(async (options) => {
    beforeCheckout.resolve(options.add[0]!)
    await gate.promise
    return registerWorktree(options)
  })
  const provisioning = manager.provision(thread.id, 'main', repo)
  try {
    const path = await Promise.race([beforeCheckout.promise, provisioning.then(() => { throw new Error('Provisioning did not wait before checkout creation') })])
    expect(existsSync(path)).toBe(false)
    const status = await t.dispatch('workspace.getStatus', { threadId })
    expect(status.metadata).toMatchObject({ lifecycle: 'provisioning' })
    expect(status.execution).toMatchObject({ lifecycle: 'provisioning' })
  } finally {
    gate.resolve()
    try { await provisioning } finally { hold.mockRestore() }
  }
  const ready = await t.dispatch('workspace.getStatus', { threadId })
  expect(ready.execution).toMatchObject({ lifecycle: 'ready', projectPath: (await provisioning).worktreePath })
}, 60_000)

it('retries a held status on the owner and rejects an in-flight read from before a same-path rebuild', async () => {
  const repo = join(t.owner.getProfileHomeDir(), 'routed-git-retry')
  mkdirSync(repo)
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git(repo, 'init', '-qb', 'main')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base')
  const project = t.owner.projects.openProject(repo)
  const projectFolder = t.owner.threads.createThread('Project-folder Git', project.id, repo, { started: true, worktreeEnabled: false })
  const projectWorkspace = await t.dispatch('workspace.getStatus', { threadId: t.qualified(projectFolder.id) })
  expect(projectWorkspace.metadata).toBeUndefined()
  expect(projectWorkspace.execution).toMatchObject({ placement: 'project-folder', projectPath: repo })

  const thread = t.owner.threads.createThread('Routed Git', project.id, repo, { started: true, worktreeEnabled: true })
  const directory = t.owner.threads.getThreadDir(thread.id)
  const workspace = await new ThreadWorkspaceManager(directory).provision(thread.id, 'main', repo)
  const threadId = t.qualified(thread.id)
  const lookedUp = await t.dispatch('workspace.getStatus', { threadId })
  expect(lookedUp.execution).toMatchObject({ projectPath: workspace.worktreePath, generation: workspace.generation ?? 0 })
  const scope = { threadId, workspaceGeneration: lookedUp.execution.generation as number }
  const service = t.owner.gitService as unknown as { readStatus(path: string): Promise<GitStatusSnapshot> }
  const before = await service.readStatus(workspace.worktreePath)

  const held = () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const read = vi.spyOn(service, 'readStatus').mockImplementationOnce(async () => {
      entered()
      await gate
      return before
    })
    const pending = t.dispatch('git.status', scope)
    return {
      started: Promise.race([started, pending.then(() => { throw new Error('The owner did not hold the read') })]),
      pending,
      release,
      async close() {
        release()
        await pending.catch(() => undefined)
        read.mockRestore()
      }
    }
  }

  const first = held()
  try {
    await first.started
    writeFileSync(join(workspace.worktreePath, 'new-file'), 'present on Retry')
    const retried = await t.dispatch('git.status', { ...scope, attempt: 1 })
    expect(retried.status.changes).toContainEqual(expect.objectContaining({ path: 'new-file' }))
  } finally {
    await first.close()
  }

  const second = held()
  try {
    await second.started
    git(workspace.worktreePath, 'checkout', '-qb', 'rebuilt')
    const generation = scope.workspaceGeneration + 1
    atomicWriteJsonSync(join(directory, 'workspace.json'), { ...workspace, generation })
    second.release()
    expect(await t.refused(second.pending)).toMatchObject({ code: 'workspace_changed', details: { threadId } })
    const refreshed = await t.dispatch('workspace.getStatus', { threadId })
    expect(refreshed.execution).toMatchObject({ projectPath: workspace.worktreePath, generation })
    expect((await t.dispatch('git.status', { threadId, workspaceGeneration: generation })).status.branch).toBe('rebuilt')
  } finally {
    await second.close()
  }

  const transmitted: unknown[] = []
  const older = clientWith((real) => ({
    rpc: async (method: string, params: unknown, options: unknown) => {
      if (method === 'routed.git.status') transmitted.push(params)
      const answer = await real.rpc(method, params, options)
      if (method !== 'net.info') return answer
      const info = answer as { routed: Record<string, number> }
      return { ...info, routed: { ...info.routed, 'git.status': 1 } }
    }
  }))
  await withClient(older, async () => {
    expect((await t.dispatch('git.status', { ...scope, attempt: 2 })).status.branch).toBe('rebuilt')
  })
  expect(transmitted).toHaveLength(1)
  expect(JSON.stringify(transmitted[0])).not.toMatch(/workspaceGeneration|attempt/)
}, 60_000)

describe("the person's Archive of a thread on another computer", () => {
  it('is refused with what it would stop there, and Stop and archive (force) archives it there', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    t.owner.orchestrator.setProviderBackgroundWork(thread.id, true)
    const refusal = await t.refused(t.dispatch('threads.archive', { threadId: id, archived: true }))
    expect(refusal).toMatchObject({ code: 'thread_busy', details: { threadId: id, blockers: [{ kind: 'provider', label: 'Background work' }] } })
    expect(refusal.message).toBe('Not archived: background work is still running')
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeUndefined()
    await t.dispatch('threads.archive', { threadId: id, archived: true, force: true })
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeDefined()
  }, 60_000)

  it('reaches an owner from before Stop and archive without force, which such an owner never refuses', async () => {
    const thread = t.thread()
    const transmitted: unknown[] = []
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        if (method === 'routed.threads.archive') transmitted.push(params)
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        return { ...info, routed: { ...info.routed, 'threads.archive': 2 } }
      }
    }))
    await withClient(older, async () => {
      await t.dispatch('threads.archive', { threadId: t.qualified(thread.id), archived: true, force: true })
    })
    expect(transmitted).toHaveLength(1)
    expect(JSON.stringify(transmitted[0])).not.toMatch(/force/)
    expect(t.owner.threads.getThread(thread.id)?.archivedAt).toBeDefined()
  }, 60_000)
})

describe('refusals', () => {
  it('reach the window as the ownerâ€™s own error, with its code and details', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const first = await t.dispatch('queue.enqueue', { threadId: id, content: 'one', requestId: 'q1' })
    const second = await t.dispatch('queue.enqueue', { threadId: id, content: 'two', requestId: 'q2' })
    expect(first.item.id).not.toBe(second.item.id)
    const listed = await t.dispatch('queue.list', { threadId: id })
    expect(listed.items.map((row: { id: string }) => row.id)).toEqual([first.item.id, second.item.id])
    // With the revision it read, a reorder goes through; with a stale one it is refused unchanged.
    const reordered = await t.dispatch('queue.reorder', {
      threadId: id,
      orderedIds: [second.item.id, first.item.id],
      expectedRevision: listed.revision
    })
    expect(reordered.items ?? true).toBeTruthy()
    const refusal = await t.refused(
      t.dispatch('queue.reorder', {
        threadId: id,
        orderedIds: [first.item.id, second.item.id],
        expectedRevision: 'stale-revision'
      })
    )
    expect(refusal).toMatchObject({ code: 'revision_mismatch' })
    expect(refusal.details).toMatchObject({ expectedRevision: 'stale-revision' })
    expect(await t.refused(t.dispatch('threads.get', { threadId: t.qualified('nope') }))).toMatchObject({
      code: 'thread_not_found'
    })
  }, 60_000)

  it('refuses a /workflow command from another computer, as the owner does', async () => {
    const thread = t.thread()
    const prepare = vi
      .spyOn(t.owner.platform.workflowChat!, 'prepare')
      .mockResolvedValue({ content: '/review', workflowInvocationId: 'invocation-1' } as never)
    const send = vi.spyOn(t.owner.orchestrator, 'send')
    expect(
      await t.refused(
        t.dispatch('orchestrator.send', {
          threadId: t.qualified(thread.id),
          content: '/review',
          requestId: 'wf-1'
        })
      )
    ).toMatchObject({ code: 'workflow_not_available_remotely' })
    expect(send).not.toHaveBeenCalled()
    prepare.mockRestore()
    send.mockRestore()
  }, 60_000)

  it('carries an answer with "Always" to the owner as a person on this computer', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const asked = vi
      .spyOn(t.owner.questions, 'getRequest')
      .mockReturnValue({ threadId: thread.id } as never)
    vi.spyOn(t.owner.questions, 'getPending').mockReturnValue(undefined as never)
    const settle = vi
      .spyOn(t.owner.questions, 'settle')
      .mockReturnValue({ ok: true } as never)
    const reply = await t.dispatch('orchestrator.answerQuestions', {
      threadId: id,
      requestId: 'ask-1',
      answers: { approval: 'always' }
    })
    expect(reply).toMatchObject({ ok: true })
    expect(settle).toHaveBeenCalledWith(
      'ask-1',
      expect.objectContaining({ approval: 'always' }),
      expect.objectContaining({ kind: 'user', via: 'bridge', node: t.callerNode })
    )
    // A request that belongs to another thread is not this thread's to answer.
    asked.mockReturnValue({ threadId: 'someone-elses' } as never)
    expect(
      await t.refused(
        t.dispatch('orchestrator.answerQuestions', { threadId: id, requestId: 'ask-2', answers: { approval: 'allow' } })
      )
    ).toMatchObject({ code: 'request_not_found' })
    vi.restoreAllMocks()
  }, 60_000)

  it('carries the images of an answer to the owner, a large one staged, each to the question it answers', async () => {
    const thread = t.thread()
    const answered = t.owner.questions.requestAnswers(
      [
        { id: 'screen', prompt: 'Which screen?', options: [{ id: 'home', label: 'Home' }] },
        { id: 'more', prompt: 'Anything else?', options: [{ id: 'no', label: 'No' }] }
      ],
      thread.id
    )
    const requestId = t.owner.questions.listPendingForThread(thread.id)[0]!.requestId
    // Larger than a routed call carries inline, so it goes as a staged value.
    const big = pngBuffer(96 * 1024, 7).toString('base64')
    const reply = await t.dispatch('orchestrator.answerQuestions', {
      threadId: t.qualified(thread.id),
      requestId,
      answers: { screen: 'This one', more: 'no' },
      attachments: { screen: [{ name: 'screen.png', mimeType: 'image/png', data: big }] }
    })
    expect(reply).toMatchObject({ ok: true })
    const answers = await answered
    expect(answers.more).toBe('no')
    const path = /\[Image attached: ([^\]]+)\]/.exec(String(answers.screen))?.[1]
    expect(path?.startsWith(t.owner.threads.getThreadDir(thread.id))).toBe(true)
    expect(readFileSync(path!).equals(Buffer.from(big, 'base64'))).toBe(true)
    const message = t.owner.orchestrator.getMessages(thread.id).find((each) => each.questionAnswers?.length)!
    expect(message.questionAnswers?.map((answer) => answer.images)).toEqual([[0], undefined])
  }, 60_000)

  it('follows a large reply to its end and qualifies what it holds', async () => {
    const thread = t.thread()
    const session = t.owner.orchestrator.getOrCreateSession(thread.id)
    session.messages = [
      { id: 'big', role: 'user', content: 'x'.repeat(200 * 1024), timestamp: new Date().toISOString() },
      { id: 'tail', role: 'user', content: 'end', timestamp: new Date().toISOString() }
    ] as never
    const page = await t.dispatch('thread.messages', { threadId: t.qualified(thread.id), before: 'tail', limit: 10 })
    expect(page.messages.map((row: { id: string }) => row.id)).toEqual(['big'])
    expect(page.messages[0].content).toHaveLength(200 * 1024)
  }, 60_000)

  it('reads a durable answer over a replyâ€™s size, which the owner sends as an artifact', async () => {
    const thread = t.thread()
    // The answer holds the task twice (the task and the list), so it is larger than a reply.
    const description = 'd'.repeat(40 * 1024)
    const created = await t.dispatch('tasks.create', { threadId: t.qualified(thread.id), description })
    expect(JSON.stringify(created)).toContain(description)
  }, 60_000)
})

describe('steer and Stop', () => {
  it('steer a turn the ownerâ€™s own window started, and stop it, from this computer', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const steer = vi
      .spyOn(t.owner.orchestrator, 'steerThreadOrEnqueueExternal')
      .mockReturnValue({ steered: true, queued: false })
    const stop = vi.spyOn(t.owner.orchestrator, 'stopThread').mockResolvedValue({ ok: true } as never)
    const steered = await t.dispatch('orchestrator.steer', { threadId: id, text: 'go left', clientRequestId: 'steer-1' })
    expect(steered).toMatchObject({ ok: true, steered: true })
    expect(steer).toHaveBeenCalledWith(thread.id, 'go left', expect.objectContaining({ source: 'gui' }))
    const stopped = await t.dispatch('orchestrator.abort', { threadId: id, clientRequestId: 'stop-1' })
    expect(stopped).toEqual({ ok: true })
    expect(stop).toHaveBeenCalledWith(thread.id, 'user', expect.objectContaining({ clientRequestId: 'stop-1' }))
    // The same request id again is the same request: the owner does not stop it twice.
    await t.dispatch('orchestrator.abort', { threadId: id, clientRequestId: 'stop-1' })
    expect(stop).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()
  }, 60_000)
})

describe('Git progress', () => {
  it('goes to the window that started the action, and only that window can cancel it', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const heard = { first: [] as unknown[], second: [] as unknown[] }
    const window = (name: 'first' | 'second') => ({
      ...t.connection(name),
      emitConnectionEvent: (_type: string, data: unknown) => {
        heard[name].push(data)
        return Promise.resolve()
      }
    })
    const first = window('first'),
      second = window('second')
    // The thread has no folder, so the action is refused; the progress route is set up before it is.
    expect(await t.refused(t.dispatch('git.fetch', { threadId: id, operationId: 'op-1' }, first))).toMatchObject({
      code: 'thread_has_no_folder'
    })
    const pushed = t.ownerThreads().pushChannel(t.callerNode, 'git.operation', {
      event: { operationId: 'op-1', phase: 'running' }
    })
    expect(pushed).toBe(true)
    await vi.waitFor(() => expect(heard.first).toHaveLength(1), { timeout: 10_000 })
    expect(heard.first[0]).toMatchObject({ event: { operationId: 'op-1' } })
    expect(heard.second).toEqual([])
    // Another window is told the action is not running; the starting window's cancel reaches the owner.
    await expect(t.dispatch('git.cancelOperation', { threadId: id, operationId: 'op-1' }, second)).resolves.toEqual({
      cancelled: false
    })
    // (The thread has no folder here, so the owner refuses; what matters is that the call reached it.)
    expect(await t.refused(t.dispatch('git.cancelOperation', { threadId: id, operationId: 'op-1' }, first))).toMatchObject({
      code: 'thread_has_no_folder'
    })
  }, 60_000)
})

describe('what a computer refused, in words', () => {
  it('says why: the ownerâ€™s switch, a block, and the grant', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    await t.owner.net.request('bridge.workOnThreads', { enabled: false })
    const off = await t.refused(t.dispatch('threads.get', { threadId: id }))
    expect(off).toMatchObject({ code: 'computer_forbidden', details: { reason: 'setting_off' } })
    expect(off.message).toMatch(/^Works on threads is off on /)
    await t.owner.net.request('bridge.workOnThreads', { enabled: true })

    await t.owner.net.request('bridge.policy', { node: t.callerNode, blocked: true })
    const blocked = await t.refused(t.dispatch('threads.get', { threadId: id }))
    expect(blocked).toMatchObject({ code: 'computer_forbidden', details: { reason: 'blocked' } })
    expect(blocked.message).toMatch(/refused this device\.$/)
    await t.owner.net.request('bridge.policy', { node: t.callerNode, blocked: false })
    await expect(t.dispatch('threads.get', { threadId: id })).resolves.toBeDefined()

    // Disconnected on the owner, the caller keeps its session with it (the keeper) and its calls are refused.
    await t.owner.net.request('bridge.disconnect', { node: t.callerNode })
    const disconnected = await t.refused(t.dispatch('threads.get', { threadId: id }))
    expect(disconnected).toMatchObject({ code: 'computer_forbidden', details: { reason: 'not_connected' } })
    expect(disconnected.message).toMatch(/hasn't connected this computer\.$/)
    await t.owner.net.request('bridge.connect', { node: t.callerNode })
    await expect(t.dispatch('threads.get', { threadId: id })).resolves.toBeDefined()
  }, 60_000)

  it('says to update only for the action an older computer lacks', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        const { 'threads.pin': _pin, ...rest } = info.routed
        // This computer knows rows at version 1 only, and has no pin.
        return { ...info, routed: { ...rest, 'orchestrator.send': 1 } }
      }
    }))
    await withClient(older, async () => {
      const refusal = await t.refused(t.dispatch('threads.pin', { threadId: id, pinned: true }))
      expect(refusal).toMatchObject({ code: 'computer_outdated', details: { method: 'threads.pin' } })
      expect(refusal.message).toMatch(/^Update Mousse on .* to do this\.$/)
      // Everything else it has keeps working.
      await expect(t.dispatch('threads.rename', { threadId: id, name: 'Still works' })).resolves.toBeDefined()
      // A key only a newer version knows is the one action that says so: a large message needs staging.
      const small = vi.spyOn(t.owner.orchestrator, 'send').mockResolvedValue({ accepted: true } as never)
      await t.dispatch('orchestrator.send', { threadId: id, content: 'short', requestId: 'old-1' })
      const needsStaging = await t.refused(
        t.dispatch('orchestrator.send', { threadId: id, content: 'y'.repeat(100 * 1024), requestId: 'old-2' })
      )
      expect(needsStaging).toMatchObject({ code: 'computer_outdated' })
      small.mockRestore()
    })
  }, 60_000)

  it('says to update a computer that takes files but not videos, before any of a video is uploaded', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const asked: string[] = []
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        asked.push(method)
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        // The versions that took `files` before videos.
        return { ...info, routed: { ...info.routed, 'orchestrator.send': 11, 'queue.enqueue': 4 } }
      },
      putStaged: async (...args: unknown[]) => {
        asked.push('putStaged')
        return real.putStaged(...args)
      }
    }))
    const send = vi.spyOn(t.owner.orchestrator, 'send').mockResolvedValue({ accepted: true } as never)
    try {
      await withClient(older, async () => {
        // Large enough to be uploaded before the call.
        const mp4 = Buffer.concat([Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex'), Buffer.alloc(200 * 1024, 1)])
        const video = { name: 'screen.mp4', data: mp4.toString('base64') }
        for (const [method, params] of [
          ['orchestrator.send', { threadId: id, content: 'the bug', files: [video], requestId: 'video-1' }],
          ['queue.enqueue', { threadId: id, content: 'the bug', files: [video] }]
        ] as const) {
          asked.length = 0
          const refusal = await t.refused(t.dispatch(method, params))
          expect(refusal, method).toMatchObject({ code: 'computer_outdated', details: { method, key: 'files' } })
          expect(refusal.message).toMatch(/^Update Mousse on .* to send it files\.$/)
          expect(asked.filter((name) => name !== 'net.info'), method).toEqual([])
        }
        expect(send).not.toHaveBeenCalled()
        // A window asks before it sends: files, not videos.
        await expect(t.dispatch('computers.threadFiles', { node: t.node })).resolves.toEqual({ files: true, videos: false })
        // A document still goes to that computer.
        const notes = { name: 'notes.md', data: Buffer.from('# Notes\n').toString('base64') }
        await expect(t.dispatch('orchestrator.send', { threadId: id, content: 'notes', files: [notes], requestId: 'doc-1' })).resolves.toBeDefined()
        expect(send).toHaveBeenCalledTimes(1)
      })
      // A computer from before files: a window's message with a document is refused naming the files, not "this".
      const beforeFiles = clientWith((real) => ({
        rpc: async (method: string, params: unknown, options: unknown) => {
          const answer = await real.rpc(method, params, options)
          if (method !== 'net.info') return answer
          const info = answer as { routed: Record<string, number> }
          return { ...info, routed: { ...info.routed, 'orchestrator.send': 10, 'queue.enqueue': 3 } }
        }
      }))
      await withClient(beforeFiles, async () => {
        await expect(t.dispatch('computers.threadFiles', { node: t.node })).resolves.toEqual({ files: false, videos: false })
        const notes = { name: 'notes.md', data: Buffer.from('# Notes\n').toString('base64') }
        const refusal = await t.refused(t.dispatch('orchestrator.send', { threadId: id, content: 'notes', files: [notes], requestId: 'doc-2' }))
        expect(refusal).toMatchObject({ code: 'computer_outdated', details: { method: 'orchestrator.send', key: 'files' } })
        expect(refusal.message).toMatch(/^Update Mousse on .* to send it files\.$/)
        expect(send).toHaveBeenCalledTimes(1)
      })
      // A computer at this version takes both.
      await expect(t.dispatch('computers.threadFiles', { node: t.node })).resolves.toEqual({ files: true, videos: true })
    } finally {
      send.mockRestore()
    }
  }, 60_000)

  it('refuses a chosen commit to a computer that would commit everything instead', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        // A computer from before the selection: version 1 of both rows.
        return { ...info, routed: { ...info.routed, 'git.commit': 1, 'git.suggestCommitMessage': 1 } }
      }
    }))
    await withClient(older, async () => {
      const selection = { mode: 'chosen', token: 'token-1' }
      for (const [method, params] of [['git.commit', { threadId: id, message: 'Chosen', selection }], ['git.suggestCommitMessage', { threadId: id, selection }]] as const) {
        expect(await t.refused(t.dispatch(method, params)), method).toMatchObject({ code: 'computer_outdated', details: { method } })
      }
      // Without the field the call still reaches the owner (which refuses it here: the thread has no folder).
      expect(await t.refused(t.dispatch('git.commit', { threadId: id, message: 'Everything' }))).toMatchObject({ code: 'thread_has_no_folder' })
    })
  }, 60_000)
})

describe('a file a remote thread wrote outside its folder', () => {
  const wrote = (threadId: string, path: string) =>
    t.owner.orchestrator.replaceConversationState(threadId, [{
      id: `w:${path}`, role: 'system', kind: 'tool_call', content: '', timestamp: '2026-11-29T00:00:00.000Z',
      toolCall: { title: 'Write', summary: 'Write', details: [], status: 'complete', toolName: 'Write', input: { file_path: path, content: 'x' } }
    }], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })

  it("opens from a window here, read on the thread's computer", async () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'routed-turn-file-')))
    try {
      const file = join(elsewhere, 'notes.md')
      writeFileSync(file, 'notes\n')
      const thread = t.thread()
      wrote(thread.id, file)
      await expect(t.dispatch('review.turnFile', { threadId: t.qualified(thread.id), path: file })).resolves.toEqual({ kind: 'plain', path: file })
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  }, 60_000)

  it('says to update a computer from before it, and asks that computer nothing', async () => {
    const thread = t.thread()
    const sent: string[] = []
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        sent.push(method)
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const { 'review.turnFile': _turnFile, ...routed } = (answer as { routed: Record<string, number> }).routed
        return { ...(answer as object), routed }
      }
    }))
    await withClient(older, async () => {
      for (const attempt of [1, 2]) {
        const refusal = await t.refused(t.dispatch('review.turnFile', { threadId: t.qualified(thread.id), path: '/notes.md' }))
        expect(refusal, `attempt ${attempt}`).toMatchObject({ code: 'computer_outdated', details: { method: 'review.turnFile' } })
      }
    })
    expect(sent.filter((method) => method !== 'net.info')).toEqual([])
  }, 60_000)
})

describe("a GitHub pull request a remote thread's message links", () => {
  const says = (threadId: string, text: string) =>
    t.owner.orchestrator.replaceConversationState(threadId, [
      { id: 'm1', role: 'assistant', content: text, timestamp: '2026-12-05T00:00:00.000Z' }
    ], { version: 2, fidelity: 'native', activeStartIndex: 0, messages: [] })
  const identity = { host: 'github.com', nameWithOwner: 'acme/private', number: 7 }

  it("is read on the thread's computer, with its GitHub login, and only one the thread links", async () => {
    const thread = t.thread()
    says(thread.id, 'Opened [the pull request](https://github.com/acme/private/pull/7).')
    const ownerRead = vi.spyOn(t.owner.gitService.codeHost, 'getPullRequestDetailByIdentity')
      .mockResolvedValue({ identity, number: 7, title: 'Private change' } as never)
    const callerRead = vi.spyOn(t.caller.gitService.codeHost, 'getPullRequestDetailByIdentity')
    try {
      const answer = await t.dispatch('pullRequests.view', { threadId: t.qualified(thread.id), ...identity })
      expect(answer.detail).toMatchObject({ number: 7, title: 'Private change' })
      expect(ownerRead).toHaveBeenCalledWith(identity, expect.anything())

      const refusal = await t.refused(t.dispatch('pullRequests.view', { threadId: t.qualified(thread.id), ...identity, number: 8 }))
      expect(refusal).toMatchObject({ code: 'pull_request_not_linked' })
      expect(ownerRead).toHaveBeenCalledTimes(1)
      expect(callerRead).not.toHaveBeenCalled()
    } finally {
      ownerRead.mockRestore()
      callerRead.mockRestore()
    }
  }, 60_000)
})

describe('a picture a remote reply shows in HTML', () => {
  const older = (version: number) => clientWith((real) => ({
    rpc: async (method: string, params: unknown, options: unknown) => {
      const answer = await real.rpc(method, params, options)
      if (method !== 'net.info') return answer
      const info = answer as { routed: Record<string, number> }
      return { ...info, routed: { ...info.routed, 'thread.replyImage': version } }
    }
  }))

  it('says to update a computer from before HTML pictures, only when that computer says the reply does not show it', async () => {
    // A thread whose reply that computer does not find the picture in, as one from before HTML pictures answers one.
    const thread = t.thread()
    const ask = () => t.refused(t.dispatch('thread.replyImage', { threadId: t.qualified(thread.id), messageId: 'a-1', src: '/shots/page.png' }))
    await withClient(older(1), async () => {
      expect(await ask()).toMatchObject({ code: 'computer_outdated', details: { method: 'thread.replyImage' } })
    })
    // A computer that reads HTML pictures and still finds none: the reply does not show it.
    await withClient(older(2), async () => {
      expect(await ask()).toMatchObject({ code: 'image_not_found' })
    })
  }, 60_000)
})

describe('the Auto permission mode', () => {
  it('is set on a computer that knows it, and reaches an older one as Auto-accept edits', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const stored = () => t.owner.threads.getThread(thread.id)!.permissionMode
    // The owner lets this device use Auto at most.
    await t.owner.net.request('bridge.policy', { node: t.callerNode, maxPermissionMode: 'auto' })
    try {
      await t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'auto' })
      expect(stored()).toBe('auto')
      await t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'ask' })
      const older = clientWith((real) => ({
        rpc: async (method: string, params: unknown, options: unknown) => {
          const answer = await real.rpc(method, params, options)
          if (method !== 'net.info') return answer
          const info = answer as { routed: Record<string, number> }
          // A computer from before Auto: version 1 of the row.
          return { ...info, routed: { ...info.routed, 'threads.setPermissionMode': 1 } }
        }
      }))
      await withClient(older, async () => {
        await t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'auto' })
        expect(stored()).toBe('accept_edits')
        // The other modes go as they are.
        await t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'ask' })
        expect(stored()).toBe('ask')
      })
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, maxPermissionMode: 'accept_edits' })
    }
  }, 60_000)
})

describe('a conditional settings change (ifRevision)', () => {
  it('applies on the current revision across computers, refuses a stale one, and is never sent to an older computer', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const stored = () => t.owner.threads.getThread(thread.id)!
    const revision = stored().settingsRevision ?? 0
    const applied = await t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'ask', ifRevision: revision }) as { thread: { settingsRevision?: number } }
    expect(stored().permissionMode).toBe('ask')
    expect(applied.thread.settingsRevision).toBe(revision + 1)
    await expect(t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'accept_edits', ifRevision: revision })).rejects.toMatchObject({ code: 'thread_settings_changed' })
    expect(stored().permissionMode).toBe('ask')
    // A computer from before ifRevision (version 2 of the row): the call is refused here, not sent without it.
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        return { ...info, routed: { ...info.routed, 'threads.setPermissionMode': 2, 'threads.setModel': 1 } }
      }
    }))
    await withClient(older, async () => {
      const before = stored().settingsRevision
      await expect(t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'accept_edits', ifRevision: before })).rejects.toMatchObject({ code: 'computer_outdated' })
      expect(stored().permissionMode).toBe('ask')
      expect(stored().settingsRevision).toBe(before)
    })
  }, 60_000)
})

describe('a send bound to what was shown (expect)', () => {
  it('is refused across computers when the mode changed, and never sent to an older computer', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    await t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'ask' })
    const revision = t.owner.threads.getThread(thread.id)!.settingsRevision
    await t.dispatch('threads.setPermissionMode', { threadId: id, mode: 'accept_edits' })
    // The owner's daemon compares and refuses before any turn: Ask was shown, the thread now runs in Auto-accept edits.
    await expect(t.dispatch('orchestrator.send', { threadId: id, content: 'hi', expect: { permissionMode: 'ask', settingsRevision: revision } })).rejects.toMatchObject({ code: 'thread_settings_changed' })
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        return { ...info, routed: { ...info.routed, 'orchestrator.send': 4 } }
      }
    }))
    await withClient(older, async () => {
      await expect(t.dispatch('orchestrator.send', { threadId: id, content: 'hi', expect: { permissionMode: 'accept_edits' } })).rejects.toMatchObject({ code: 'computer_outdated' })
    })
  }, 60_000)
})

describe("a chat's first message, sent from a window on this computer", () => {
  it("is held to the owner's rule, an older window is told to update, and an older owner is sent it without the mark", async () => {
    const thread = t.owner.threads.createThread('First', undefined, undefined, { started: true, firstSendPending: true })
    const id = t.qualified(thread.id)
    const window = { ...t.connection('window-1'), capabilities: new Set([FIRST_SEND_BINDING_CAPABILITY]) }
    expect(await t.refused(t.dispatch('orchestrator.send', { threadId: id, content: 'hi' }, window))).toMatchObject({ code: 'first_send_unbound', message: expect.stringContaining('Send it again') })
    expect(await t.refused(t.dispatch('orchestrator.send', { threadId: id, content: 'hi' }))).toMatchObject({ code: 'first_send_unbound', message: 'Update Mousse to send the first message in this chat.' })
    // A window cannot set the mark itself.
    expect(await t.refused(t.dispatch('orchestrator.send', { threadId: id, content: 'hi', window: 'binds' }))).toMatchObject({ message: 'Update Mousse to send the first message in this chat.' })
    // An owner from before the mark takes the send without it, instead of refusing the call as outdated.
    const sent: unknown[] = []
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        if (method === 'routed.orchestrator.send') {
          sent.push(params)
          throw new NetError('forbidden', 'Stopped by the test.')
        }
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        return { ...info, routed: { ...info.routed, 'orchestrator.send': 5 } }
      }
    }))
    await withClient(older, async () => {
      const refusal = await t.refused(t.dispatch('orchestrator.send', { threadId: id, content: 'hi' }, window))
      expect(refusal.code).not.toBe('computer_outdated')
    })
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent[0])).not.toContain('"window"')
    expect(t.owner.threads.getThread(thread.id)?.firstSendPending).toBe(true)
  }, 60_000)
})

describe("the answer to a held chain of agent messages, from a window on this computer", () => {
  it("is marked a person's by this computer's router, whatever the window says; the owner refuses a routed one without the mark", async () => {
    const id = t.qualified(t.thread().id)
    const params = { threadId: id, chainId: 'chain:none', holdId: 'hold:none', answer: 'stop' }
    // Marked: it reaches the owner's chains, which do not know this one.
    expect((await t.refused(t.dispatch('threads.chainHold', params))).code).not.toBe('forbidden')
    expect((await t.refused(t.dispatch('threads.chainHold', { ...params, window: 'nobody' }))).code).not.toBe('forbidden')
    // A routed call that comes without it (a device's own call, not a window's through its router) is no person's.
    const unmark = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(unmark)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key, item]) => !(key === 'window' && item === 'person')).map(([key, item]) => [key, unmark(item)]))
          : value
    const unmarked = clientWith((real) => ({
      rpc: async (method: string, given: unknown, options: unknown) => real.rpc(method, method === 'routed.threads.chainHold' ? unmark(given) : given, options)
    }))
    await withClient(unmarked, async () => {
      expect(await t.refused(t.dispatch('threads.chainHold', params))).toMatchObject({ code: 'forbidden' })
    })
  }, 60_000)
})

describe('a call that takes too long', () => {
  it('is sent once: a slow read on a connected computer is not a lost link', async () => {
    const thread = t.thread()
    let sent = 0
    const slow = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        if (method !== 'routed.files.grep') return real.rpc(method, params, options)
        sent += 1
        throw new NetError('deadline_exceeded')
      }
    }))
    const refusal = await withClient(slow, () =>
      t.refused(t.dispatch('files.grep', { threadId: t.qualified(thread.id), query: 'x' }))
    )
    expect(refusal).toMatchObject({ code: 'deadline_exceeded' })
    expect(sent).toBe(1)
  }, 60_000)

  it('is left as "may have happened" for a write, asked for its result once, and never sent twice', async () => {
    const thread = t.thread()
    let sent = 0
    const slow = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        if (method !== 'routed.threads.rename') return real.rpc(method, params, options)
        sent += 1
        throw new NetError('deadline_exceeded')
      }
    }))
    const refusal = await withClient(slow, () =>
      t.refused(t.dispatch('threads.rename', { threadId: t.qualified(thread.id), name: 'Slow' }))
    )
    expect(refusal).toMatchObject({ code: 'outcome_uncertain' })
    expect(sent).toBe(1)
  }, 60_000)

  it('keeps a file access refusal on a legacy pairing, including after a timeout', async () => {
    const bots = t.owner.personalBots!
    const start = vi.spyOn(bots, 'enqueueChat').mockResolvedValueOnce(undefined as never)
    const { bot } = await bots.service.create({
      look: { colour: 'blue', accessory: 'none' }, name: 'Files', description: 'Fixture', clientRequestId: 'legacy-folder-approval'
    })
    start.mockRestore()
    t.owner.botDeviceAccess.set(bot.id, { mode: 'chosen', nodes: [t.callerNode] })
    await t.owner.net.request('bridge.policy', { node: t.callerNode, bots: 'full' })
    const method = 'bots.fileAccess.set'
    const params = { botId: bot.id, window: 'person', change: { remove: 'wholeComputer' }, expectedRevision: 1 }
    const session = t.caller.net.session(t.node)
    const id = newId('rpc')
    const refusal = { code: 'conflict', details: { reason: 'stale' } }
    try {
      await expect(session.rpc(method, params, { id, idem: id, deadlineMs: 15_000 })).rejects.toMatchObject(refusal)
      await expect(session.rpcResult(id, { deadlineMs: 15_000 })).rejects.toMatchObject(refusal)

      const send = vi.fn(async (name: string, given: unknown, options: { id: RpcId }) => {
        // The owner settled the refusal, but the caller's first wait for the reply ran out.
        await expect(session.rpc(name, given, { ...options, idem: options.id, deadlineMs: 15_000 })).rejects.toMatchObject(refusal)
        throw new NetError('deadline_exceeded')
      })
      const slow = clientWith(() => ({ rpc: send }))
      await expect(slow.callBot(t.node, method, params, { write: true })).rejects.toMatchObject(refusal)
      expect(send).toHaveBeenCalledTimes(1)
      expect(bots.service.fileAccessGet(bot.id).setting.revision).toBe(0)
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, bots: 'use' })
    }
  }, 60_000)

  // #2746: a create the bot's computer refused for its model before it made anything is certain, on its first answer,
  // its kept result, a late reply and through the router; anything else thrown there stays an unknown outcome.
  it('keeps a bot create refused for its model a certain refusal, also when asked again, and leaves any other failure unknown', async () => {
    const bots = t.owner.personalBots!
    await t.owner.net.request('bridge.policy', { node: t.callerNode, bots: 'full' })
    const gone = { instanceId: 'gone', model: 'gone' }
    const params = (clientRequestId: string) => ({ look: { colour: 'teal', accessory: 'cap' }, description: 'Fixture', clientRequestId, slots: { talk: gone, light: gone, medium: gone, hard: gone } })
    const session = t.caller.net.session(t.node)
    const refusal = { code: 'conflict', details: { reason: 'model_unavailable' } }
    const made = () => bots.service.list().bots.length
    const before = made()
    try {
      // The first answer, then the same request's kept result.
      const id = newId('rpc')
      await expect(session.rpc('bots.create', params('refused-first'), { id, idem: id, deadlineMs: 15_000 })).rejects.toMatchObject(refusal)
      await expect(session.rpcResult(id, { deadlineMs: 15_000 })).rejects.toMatchObject(refusal)
      // A reply that came after the caller's wait ran out: the result asked for is the kept refusal.
      const send = vi.fn(async (name: string, given: unknown, options: { id: RpcId }) => {
        await expect(session.rpc(name, given, { ...options, idem: options.id, deadlineMs: 15_000 })).rejects.toMatchObject(refusal)
        throw new NetError('deadline_exceeded')
      })
      await expect(clientWith(() => ({ rpc: send })).callBot(t.node, 'bots.create', params('refused-late'), { write: true })).rejects.toMatchObject(refusal)
      expect(send).toHaveBeenCalledTimes(1)
      // As a window asks, through the router: the window's own code and words, the same for a repeat of its request.
      for (let ask = 0; ask < 2; ask += 1)
        expect(await t.refused(t.dispatch('bots.create', { ...params('refused-window'), node: t.node }))).toMatchObject({ code: 'model_unavailable', message: MODEL_UNAVAILABLE_TEXT })
      expect(made()).toBe(before)
      // Anything else thrown once the call is taken, even a plain engine error with the same code, stays unknown.
      const failing = vi.spyOn(bots.service, 'create').mockRejectedValueOnce(new BotEngineError('model_unavailable', MODEL_UNAVAILABLE_TEXT))
      try {
        const other = newId('rpc')
        await expect(session.rpc('bots.create', params('failed-later'), { id: other, idem: other, deadlineMs: 15_000 })).rejects.toMatchObject({ code: 'outcome_uncertain' })
        await expect(session.rpcResult(other, { deadlineMs: 15_000 })).rejects.toMatchObject({ code: 'outcome_uncertain' })
        expect(failing).toHaveBeenCalledTimes(1)
      } finally {
        failing.mockRestore()
      }
    } finally {
      await t.owner.net.request('bridge.policy', { node: t.callerNode, bots: 'use' })
    }
  }, 60_000)

  it('gives its big-read slot back when its window goes, so stuck reads do not block the next', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    let reads = 0
    const stuck = clientWith((real) => ({
      rpc: (method: string, params: unknown, options: { signal?: AbortSignal }) => {
        if (method !== 'routed.files.read') return real.rpc(method, params, options)
        reads += 1
        if (reads > 2) return Promise.resolve({ ok: true, result: { content: 'later' } })
        // The first two never answer; they end only when their call is cancelled.
        return new Promise((_resolve, reject) =>
          options.signal?.addEventListener('abort', () => reject(new NetError('cancelled')), { once: true })
        )
      }
    }))
    await withClient(stuck, async () => {
      const windows = [new AbortController(), new AbortController(), new AbortController()]
      const call = (n: number) =>
        t.dispatch(
          'files.read',
          { threadId: id, path: 'a.txt' },
          { ...t.connection(`slot-${n}`), lifetime: windows[n].signal }
        )
      const first = t.refused(call(0)),
        second = t.refused(call(1))
      await vi.waitFor(() => expect(reads).toBe(2), { timeout: 10_000 })
      // The third waits for a slot; it is not sent while the two are stuck.
      const third = call(2)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(reads).toBe(2)
      windows[0].abort()
      windows[1].abort()
      expect((await first).code).toBe('cancelled')
      expect((await second).code).toBe('cancelled')
      await expect(third).resolves.toMatchObject({ content: 'later' })
      expect(reads).toBe(3)
    })
  }, 60_000)

  it('stops waiting for a slot when its own window goes', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const stuck = clientWith((real) => ({
      rpc: (method: string, params: unknown, options: { signal?: AbortSignal }) =>
        method === 'routed.files.read'
          ? new Promise((_resolve, reject) =>
              options.signal?.addEventListener('abort', () => reject(new NetError('cancelled')), { once: true })
            )
          : real.rpc(method, params, options)
    }))
    await withClient(stuck, async () => {
      const windows = [new AbortController(), new AbortController(), new AbortController()]
      const calls = windows.map((window, n) =>
        t.refused(
          t.dispatch('files.read', { threadId: id, path: 'a.txt' }, { ...t.connection(`wait-${n}`), lifetime: window.signal })
        )
      )
      await new Promise((resolve) => setTimeout(resolve, 300))
      windows[2].abort()
      // It gave up waiting for one of this computer's own slots for that computer: busy, not an unanswered call.
      expect((await calls[2]).code).toBe('rate_limited')
      windows[0].abort()
      windows[1].abort()
      await Promise.all(calls.slice(0, 2))
    })
  }, 60_000)
})

describe('a reply that is lost', () => {
  it('is found again with the same request id: exactly one item, not two', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    let dropped = false
    const lossy = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        const answer = await real.rpc(method, params, options)
        if (method === 'routed.queue.enqueue' && !dropped) {
          // The owner did the work; the link goes before the reply is read.
          dropped = true
          ;(real as unknown as { close(code: string): void }).close('peer_offline')
          throw new NetError('peer_offline')
        }
        return answer
      }
    }))
    const result = await withClient(lossy, () =>
      t.dispatch('queue.enqueue', { threadId: id, content: 'once only', requestId: 'lost-1' })
    )
    expect(dropped).toBe(true)
    expect(t.owner.orchestrator.listQueue(thread.id).filter((row) => row.content === 'once only')).toHaveLength(1)
    expect(result.item).toMatchObject({ content: 'once only' })
  }, 120_000)
})

describe('a large image sent with a message', () => {
  const image = { name: 'shot.png', mimeType: 'image/png', data: pngBuffer(150 * 1024, 9).toString('base64') }

  it('goes up a part at a time; a part refused on the way or whose reply is lost is sent again, and the message goes through', async () => {
    const thread = t.thread()
    const send = vi.spyOn(t.owner.orchestrator, 'send').mockResolvedValue({ accepted: true } as never)
    const methods: string[] = []
    let refused = false
    let dropped = false
    const lossy = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        methods.push(method)
        const offset = (params as { offset?: number }).offset ?? 0
        if (method === 'routed.stage.part' && offset === 0 && !refused) {
          // Refused before it reached the owner; the link stays up.
          refused = true
          throw new NetError('peer_offline')
        }
        const answer = await real.rpc(method, params, options)
        if (method === 'routed.stage.part' && offset > 0 && !dropped) {
          // The owner took the part; the link goes before its reply is read.
          dropped = true
          ;(real as unknown as { close(code: string): void }).close('peer_offline')
          throw new NetError('peer_offline')
        }
        return answer
      }
    }))
    await withClient(lossy, () =>
      t.dispatch('orchestrator.send', { threadId: t.qualified(thread.id), content: 'look', images: [image], requestId: 'img-parts' })
    )
    expect(refused && dropped).toBe(true)
    expect(methods).not.toContain('bridge.artifacts.open')
    expect(send).toHaveBeenCalledTimes(1)
    expect((send.mock.calls[0][0] as { images: unknown[] }).images).toEqual([image])
    send.mockRestore()
  }, 120_000)

  it('goes up whole to a computer from before parts, and once more when the link drops on the way', async () => {
    const thread = t.thread()
    const send = vi.spyOn(t.owner.orchestrator, 'send').mockResolvedValue({ accepted: true } as never)
    let opened = 0
    const older = clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        const answer = await real.rpc(method, params, options)
        if (method === 'net.info') {
          const info = answer as { routed: Record<string, number> }
          const { 'stage.open': _open, 'stage.part': _parts, ...routed } = info.routed
          return { ...info, routed }
        }
        if (method === 'bridge.artifacts.open' && ++opened === 1) {
          ;(real as unknown as { close(code: string): void }).close('peer_offline')
          throw new NetError('peer_offline')
        }
        return answer
      }
    }))
    await withClient(older, () =>
      t.dispatch('orchestrator.send', { threadId: t.qualified(thread.id), content: 'look', images: [image], requestId: 'img-whole' })
    )
    expect(opened).toBe(2)
    expect((send.mock.calls[0][0] as { images: unknown[] }).images).toEqual([image])
    send.mockRestore()
  }, 120_000)
})


describe("a person's Steer that goes with the message", () => {
  /** A client that sees the owner's `orchestrator.send` at `version`, and the routed sends it makes, in order. */
  const reporting = (version: number, sends: Array<Record<string, unknown>>) =>
    clientWith((real) => ({
      rpc: async (method: string, params: unknown, options: unknown) => {
        if (method === 'routed.orchestrator.send') sends.push(params as Record<string, unknown>)
        const answer = await real.rpc(method, params, options)
        if (method !== 'net.info') return answer
        const info = answer as { routed: Record<string, number> }
        return { ...info, routed: { ...info.routed, 'orchestrator.send': version } }
      }
    }))
  const queuedReply = (threadId: string, content: string) =>
    ({ accepted: true, queued: true, queueItem: { id: `item-${content}`, threadId, content, state: 'pending', intent: 'normal', enqueuedAt: new Date().toISOString(), order: 0 } })

  it('reaches an owner that takes it with the message, and a run of another thread is refused there', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const send = vi.spyOn(t.owner.orchestrator, 'send').mockResolvedValue({ accepted: true, steerApplied: true } as never)
    try {
      await t.dispatch('orchestrator.send', { threadId: id, content: 'Look at this', requestId: 'steer-new-1', steer: true, spoken: true })
      expect(send).toHaveBeenCalledOnce()
      expect(send.mock.calls[0]![0]).toMatchObject({ spoken: true })
      expect(send.mock.calls[0]![2]).toMatchObject({ steer: true })
      // A run id the thread does not own never reaches the send.
      expect(await t.refused(t.dispatch('orchestrator.send', { threadId: id, content: 'Elsewhere', requestId: 'steer-new-2', steer: true, steerRunId: 'run:thread:other:ordinal:1' }))).toBeDefined()
      expect(send).toHaveBeenCalledOnce()
    } finally {
      send.mockRestore()
    }
  }, 60_000)

  it.each([
    ['sent now', () => ({ ok: true }), { steerApplied: true }],
    ['refused', () => ({ ok: false }), { steerRefused: expect.any(String) }]
  ] as const)('goes to an older owner as the message, then Send now: %s, and says which', async (_label, promote, outcome) => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const sends: Array<Record<string, unknown>> = []
    const send = vi.spyOn(t.owner.orchestrator, 'send').mockResolvedValue(queuedReply(thread.id, 'Look') as never)
    const now = vi.spyOn(t.owner.orchestrator, 'promoteQueueItem').mockImplementation(promote as never)
    try {
      await withClient(reporting(12, sends), async () => {
        const answer = await t.dispatch('orchestrator.send', { threadId: id, content: 'Look', requestId: `steer-old-${_label}`, steer: true, spoken: true })
        expect(answer).toMatchObject({ queued: true, queueItem: { id: 'item-Look' }, ...outcome })
      })
      expect(JSON.stringify(sends[0])).not.toMatch(/"steer"|"spoken"/)
      expect(send.mock.calls[0]![2]).not.toHaveProperty('steer')
      expect(now).toHaveBeenCalledWith(thread.id, 'item-Look', expect.anything())
    } finally {
      send.mockRestore()
      now.mockRestore()
    }
  }, 60_000)

  it('keeps its place among the thread\'s sends to an older owner', async () => {
    const thread = t.thread()
    const id = t.qualified(thread.id)
    const sends: Array<Record<string, unknown>> = []
    const order: string[] = []
    const send = vi.spyOn(t.owner.orchestrator, 'send').mockImplementation(async (input: unknown) => {
      const content = typeof input === 'string' ? input : (input as { content: string }).content
      order.push(content)
      return { accepted: true } as never
    })
    try {
      await withClient(reporting(12, sends), async () => {
        await Promise.all([
          t.dispatch('orchestrator.send', { threadId: id, content: 'First, with Steer', requestId: 'order-1', steer: true }),
          t.dispatch('orchestrator.send', { threadId: id, content: 'Second', requestId: 'order-2' })
        ])
      })
      expect(order).toEqual(['First, with Steer', 'Second'])
    } finally {
      send.mockRestore()
    }
  }, 60_000)
})
