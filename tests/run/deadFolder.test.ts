/**
 * A thread whose folder is on a disk that stops answering: every read of it hangs, with no error (macOS holds a drive's
 * files behind an unanswered question this way). A message fails naming the folder and is kept, a fork says the same,
 * Stop works at once, and nothing stays locked once the disk answers again.
 */
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { folderAccess, type FolderAccessDeps } from '../../src/mms/files/folderAccess'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import type { DelegationToolHost } from '../../src/mms/run/mcp/appTools/delegation'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import { withBuiltInAgents } from '../../src/mms/run/testkit/harness'
import { Reconciler } from '../../src/mms/run/Reconciler'
import { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { ListsSource } from '../../src/mms/bridge/live/lists'
import { newId } from '../../src/shared/net'
import { PI, phase6Daemon, waitFor, type Phase6Daemon } from './phase6Fixture'
import { ScriptedPi } from './subagentWorld'

vi.setConfig({ testTimeout: 30_000 })

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

/** Stands in for the 30 s a turn or a fork gives a disk. */
const START_WAIT = 400

let home: string
let savedHome: string | undefined
let daemon: Phase6Daemon | undefined
let answer: () => void

beforeEach(() => {
  savedHome = process.env.MOUSSE_HOME
  home = mkdtempSync(join(tmpdir(), 'dead-folder-'))
  process.env.MOUSSE_HOME = home
  answer = () => undefined
})

afterEach(async () => {
  answer()
  await daemon?.stop().catch(() => undefined)
  daemon = undefined
  folderAccess.reset()
  if (savedHome === undefined) delete process.env.MOUSSE_HOME
  else process.env.MOUSSE_HOME = savedHome
  rmSync(home, { recursive: true, force: true })
})

function world(worktree: boolean) {
  const disk = join(home, 'disk')
  const repo = join(disk, 'app')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' }) }
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git('add', '.')
  git('commit', '-qm', 'one')
  let hung: Promise<void> | undefined
  // Named apart, so this file also runs on a gate that has no limit yet.
  const deps: Partial<FolderAccessDeps> & { startWaitMs: number } = {
    keyOf: (path) => path === disk || path.startsWith(disk + sep) ? disk : '/',
    probe: async () => { await hung },
    stuckAfterMs: 50,
    startWaitMs: START_WAIT
  }
  folderAccess.reset(deps)
  /** What the provider does with a prompt, for the turns that do more than answer. */
  const steps: Record<string, (delegation: DelegationToolHost) => Promise<void>> = {}
  const pi = new ScriptedPi(async (input, delegation) => {
    await steps[input.prompt]?.(delegation!)
    return `reply to ${input.prompt}`
  })
  const instances = withBuiltInAgents()
  const d = daemon = phase6Daemon(home, [pi], { instances })
  const project = d.projects.openProject(repo)
  const thread = d.store.createThread('T', project.id, repo)
  if (!worktree) d.store.setThreadWorktreeEnabled(thread.id, false)
  d.orch.setThreadModelOverride(thread.id, PI)
  const ctx = {
    mms: { orchestrator: d.orch, projects: d.projects, threads: d.store, runEngine: d.engine, settings: { get: () => d.settings }, providerInstances: { overrideFor: (model: unknown) => model } },
    globalSequence: () => 0,
    connection: { id: 'x', binding: { profileId: 'p', epoch: 1 }, clientType: 'cli', capabilities: new Set() }
  } as unknown as HandlerContext
  let requests = 0
  const call = (method: string, params: Record<string, unknown>, from = ctx): Promise<unknown> => dispatchMethod(from, method, params)
  const window = { ...ctx, connection: { ...ctx.connection!, clientType: 'gui' } } as HandlerContext
  return {
    d, pi, steps, project, thread, repo, call, instances,
    /** A message as another computer sends it: the answer says only that it was taken. */
    send: (content: string, more: Record<string, unknown> = {}) => call('orchestrator.send', { threadId: thread.id, content, clientRequestId: `send-${requests += 1}`, await: 'ack', ...more }),
    /** A message as the window in view sends it: it waits for the turn, and one that never started is back in its composer. */
    type: (content: string, more: Record<string, unknown> = {}) => call('orchestrator.send', { threadId: thread.id, content, clientRequestId: `send-${requests += 1}`, ...more }, window).then(() => 'ran', () => 'back'),
    fork: () => call('thread.fork', { sourceThreadId: thread.id, clientRequestId: `fork-${requests += 1}` }),
    /** The disk stops answering, right after it did: the gate still trusts its last answer. */
    die: () => { hung = new Promise((resolve) => { answer = resolve }) },
    back: () => { hung = undefined; answer() },
    runs: () => d.engine.listRuns(thread.id).map((run) => run.status).reverse(),
    prompts: () => pi.turns.map((turn) => turn.prompt),
    failure: () => d.store.getThread(thread.id)?.setupFailure
  }
}

const within = async <T>(ms: number, work: Promise<T>): Promise<T | 'nothing'> =>
  await Promise.race([work, new Promise<'nothing'>((resolve) => { setTimeout(() => resolve('nothing'), ms) })])

/** A message sent while a turn is at work, which fails from the queue once that turn is over: the disk stopped answering. */
async function failsFromQueue(w: ReturnType<typeof world>, content: string): Promise<void> {
  let finish = (): void => undefined
  w.steps['at work'] = async () => {
    await new Promise<void>((resolve) => { finish = resolve })
    w.die()
  }
  await w.send('at work')
  await waitFor(() => w.prompts().length === 1, 'the turn at work')
  await w.send(content)
  finish()
  await waitFor(() => w.runs()[1] === 'failed', 'the queued message')
}

const refusal = (work: Promise<unknown>): Promise<string> => work.then(() => 'made', (error: Error) => error.message)

describe.each([['a worktree', true], ['the project folder', false]])('a disk that stops answering, for a thread in %s', (_, worktree) => {
  it('fails the message naming the folder, keeps it, and Retry sends it once the disk answers', async () => {
    const w = world(worktree)
    await w.d.orch.send('first', false, { threadId: w.thread.id, clientRequestId: 'c1' })
    w.die()
    expect(await within(300, w.send('second'))).not.toBe('nothing')
    expect(w.runs()).toHaveLength(2)
    // Waits behind it, as a message sent while a thread works does.
    await w.send('third')
    await waitFor(() => w.runs()[1] === 'failed', 'the failure')
    expect(w.failure()).toMatchObject({ reason: expect.stringMatching(new RegExp(`^The folder ${w.repo} on .+ isn't answering\\. `)), retryable: true })
    expect(w.failure()).not.toHaveProperty('detail')
    w.back()
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.prompts().length === 3, 'every message')
    expect(w.prompts().join('\n')).toMatch(/second/)
    expect(w.prompts().join('\n')).toMatch(/third/)
    expect(w.failure()).toBeUndefined()
  })

  it('a later message fails at once while the disk stays stuck, and works as soon as it answers', async () => {
    const w = world(worktree)
    w.die()
    expect(await w.type('first')).toBe('back')
    const at = Date.now()
    expect(await w.type('second')).toBe('back')
    expect(Date.now() - at).toBeLessThan(START_WAIT)
    w.back()
    expect(await w.type('third')).toBe('ran')
    expect(w.prompts()).toHaveLength(1)
    expect(w.failure()).toBeUndefined()
  })

  it('Retry sends every message that failed, not only the last', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    await w.send('second')
    await waitFor(() => w.runs()[1] === 'failed', 'the failure')
    w.back()
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.runs()[2] === 'completed', 'the turn')
    expect(w.prompts().at(-1)).toMatch(/first[^]*second/)
  })

  it('a message that waited in the queue is sent once by Retry, not again from the queue', async () => {
    const w = world(worktree)
    let finish = (): void => undefined
    w.steps['at work'] = async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      w.die()
    }
    await w.send('at work')
    await waitFor(() => w.prompts().length === 1, 'the turn at work')
    await w.send('waited')
    finish()
    await waitFor(() => w.runs()[1] === 'failed', 'the queued message')
    expect(w.d.orch.listQueue(w.thread.id)).toEqual([])
    w.back()
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.runs()[2] === 'completed', 'the retry')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(w.prompts().filter((prompt) => prompt.includes('waited'))).toHaveLength(1)
  })

  it.each([
    ['from the command line', 'a new message leaves it kept for Retry', 'new', ['new', 'kept']],
    ['from the queue', 'a new message leaves it kept for Retry', 'new', ['new', 'kept']],
    ['from the queue', 'the same text sent again replaces it', 'kept', ['kept']],
    ['from another computer', 'a new message leaves it kept for Retry', 'new', ['new', 'kept']],
    ['from another computer', 'the same text sent again replaces it', 'kept', ['kept']]
  ])('a message %s that failed: %s', async (from, _name, sent, ran) => {
    const w = world(worktree)
    if (from === 'from the queue') await failsFromQueue(w, 'kept')
    else {
      w.die()
      // The command line waits for the turn, as a window does, and has no composer.
      if (from === 'from the command line') expect(await refusal(w.call('orchestrator.send', { threadId: w.thread.id, content: 'kept' }))).toMatch(/isn't answering/)
      else await w.send('kept')
      await waitFor(() => w.runs()[0] === 'failed', 'the message')
    }
    const before = w.prompts().length
    // One typed in the window fails too, and is back in its composer: only the other one is nowhere else.
    expect(await w.type('typed')).toBe('back')
    w.back()
    expect(await w.type(sent)).toBe('ran')
    expect(w.failure()?.retryable).toBe(ran.length > 1 ? true : undefined)
    if (w.failure()) await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length >= before + ran.length, 'every message')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(w.prompts().slice(before).map((prompt) => prompt.match(/new|typed|kept/g)).flat()).toEqual(ran)
    expect(w.failure()).toBeUndefined()
  })

  it('a Retry that fails too leaves each message as it was: one typed again is sent once', async () => {
    const w = world(worktree)
    await failsFromQueue(w, 'waited')
    expect(await w.type('typed')).toBe('back')
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.runs()[3] === 'failed', 'the Retry')
    w.back()
    expect(await w.type('typed')).toBe('ran')
    expect(w.failure()).toMatchObject({ retryable: true })
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 3, 'every message')
    expect(w.prompts().slice(1).map((prompt) => prompt.match(/typed|waited/g))).toEqual([['typed'], ['waited']])
    expect(w.failure()).toBeUndefined()
  })

  it('a Retry that waits in the queue over a restart and fails leaves each message as it was', async () => {
    const w = world(worktree)
    await failsFromQueue(w, 'waited')
    expect(await w.type('typed')).toBe('back')
    const lease = tryAcquireExecutionLease(w.d.store.getThreadDir(w.thread.id)!, { source: 'git-operation' })!
    w.back()
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.d.orch.listQueue(w.thread.id).length === 1, 'the retry in the queue')
    await w.d.shutdown()
    releaseExecutionLeaseHandle(lease)
    w.die()
    const d = daemon = phase6Daemon(home, [w.pi], { pid: 2, orchestratorBoot: true })
    d.orch.recoverAndDrainPendingQueues()
    const failure = () => d.store.getThread(w.thread.id)?.setupFailure
    await waitFor(() => failure() !== undefined, 'the Retry to fail')
    w.back()
    await d.orch.send('typed', false, { threadId: w.thread.id, clientRequestId: 'again', fromComposer: true })
    expect(failure()).toMatchObject({ retryable: true })
    await d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 3, 'every message')
    expect(w.prompts().slice(1).map((prompt) => prompt.match(/typed|waited/g))).toEqual([['typed'], ['waited']])
  })

  it('what an earlier Retry sent says nothing about the same text sent later', async () => {
    const w = world(worktree)
    w.die()
    expect(await w.type('kept')).toBe('back')
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.runs()[1] === 'failed', 'the Retry')
    w.back()
    expect(await w.type('typed')).toBe('ran')
    w.die()
    await w.send('kept')
    await waitFor(() => w.runs()[3] === 'failed', 'the one from another computer')
    w.back()
    expect(await w.type('new')).toBe('ran')
    expect(w.failure()).toMatchObject({ retryable: true })
  })

  it('a second Retry leaves what the first one, still in the queue, sent', async () => {
    const w = world(worktree)
    await failsFromQueue(w, 'waited')
    expect(await w.type('typed')).toBe('back')
    w.back()
    const dir = w.d.store.getThreadDir(w.thread.id)!
    const lease = tryAcquireExecutionLease(dir, { source: 'git-operation' })!
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.d.orch.listQueue(w.thread.id).length === 1, 'the first Retry in the queue')
    // Another message fails and is retried while the first Retry waits.
    const failure = { reason: 'gone', at: new Date().toISOString(), retryable: true }
    writeFileSync(join(dir, 'setup-retry.json'), JSON.stringify({ messages: [{ content: 'other' }] }))
    w.d.store.setThreadSetupFailure(w.thread.id, failure)
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.d.orch.listQueue(w.thread.id).length === 2, 'both in the queue')
    const first = w.d.orch.listQueue(w.thread.id).find((item) => item.content.includes('waited'))!
    expect(JSON.parse(readFileSync(join(dir, 'setup-retry-sent.json'), 'utf8')).retries).toMatchObject([
      { runId: first.runId, messages: [{ content: 'waited' }, { content: 'typed', returned: true }] },
      { messages: [{ content: 'other' }] }
    ])
    releaseExecutionLeaseHandle(lease)
    await waitFor(() => w.prompts().length === 3, 'both')
    await waitFor(() => !existsSync(join(dir, 'setup-retry-sent.json')), 'nothing left of them')
  })

  it('a Retry whose mode was changed in the queue leaves each message as it was, in that mode, when it fails', async () => {
    const w = world(worktree)
    await failsFromQueue(w, 'waited')
    expect(await w.type('typed')).toBe('back')
    w.back()
    const lease = tryAcquireExecutionLease(w.d.store.getThreadDir(w.thread.id)!, { source: 'git-operation' })!
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.d.orch.listQueue(w.thread.id).length === 1, 'the Retry in the queue')
    const skill = { type: 'skill', skillId: 'write' }
    await w.call('queue.edit', { threadId: w.thread.id, itemId: w.d.orch.listQueue(w.thread.id)[0]!.id, mode: skill })
    w.die()
    releaseExecutionLeaseHandle(lease)
    await waitFor(() => w.failure() !== undefined, 'the Retry to fail')
    w.back()
    expect(await w.type('typed')).toBe('ran')
    const sent = vi.spyOn(w.d.orch, 'send')
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    expect(sent.mock.lastCall?.[0]).toEqual({ content: 'waited', mode: skill })
  })

  it.each(['', ', also when Mousse quits right after'])('a Retry that is stopped before it starts is kept for the next one%s', async (quits) => {
    const w = world(worktree)
    w.die()
    await w.send('kept')
    await waitFor(() => w.runs()[0] === 'failed', 'the message')
    const failure = w.failure()
    folderAccess.reset({ keyOf: (path) => path.startsWith(join(home, 'disk')) ? 'disk' : '/', probe: () => new Promise(() => undefined), stuckAfterMs: 50 })
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.runs().length === 2, 'the Retry')
    expect(w.failure()).toBeUndefined()
    const stopped = w.d.orch.stopThread(w.thread.id, 'user')
    if (quits) {
      await w.d.shutdown()
      const d = daemon = phase6Daemon(home, [w.pi], { pid: 2, orchestratorBoot: true })
      expect(d.store.getThread(w.thread.id)?.setupFailure).toEqual(failure)
      folderAccess.reset()
      await d.orch.retrySetup(w.thread.id, { starter: 'local' })
      await waitFor(() => w.prompts().length === 1, 'the next Retry')
      return
    }
    await stopped
    await waitFor(() => w.runs()[1] === 'cancelled', 'the Stop')
    await waitFor(() => w.failure() !== undefined, 'the notice')
    expect(w.failure()).toEqual(failure)
    folderAccess.reset()
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 1, 'the next Retry')
    expect(w.prompts()[0]).toMatch(/kept/)
    expect(w.failure()).toBeUndefined()
  })

  it('pictures sent without words are told apart', async () => {
    const w = world(worktree)
    const sent = vi.spyOn(w.d.orch, 'send')
    const picture = (name: string) => ({ images: [{ name, mimeType: 'image/png', data: Buffer.concat([PIXEL, Buffer.from(name)]).toString('base64') }] })
    w.die()
    for (const name of ['one', 'two']) await w.send('[Image attachment]', picture(name)).then(() => waitFor(() => w.runs().every((status) => status === 'failed') && !w.d.orch.isActiveTurnRunning(w.thread.id), name))
    w.back()
    expect(await w.type('[Image attachment]', picture('two'))).toBe('ran')
    expect(w.failure()).toMatchObject({ retryable: true })
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 2, 'the retry')
    expect(sent.mock.lastCall?.[0]).toMatchObject({ content: '[Image attachment]', images: [{ name: 'one' }] })
    expect((sent.mock.lastCall?.[0] as { images: unknown[] }).images).toHaveLength(1)
    expect(w.failure()).toBeUndefined()
  })

  it('a kept message is sent in the mode it was written in', async () => {
    const w = world(worktree)
    const sent = vi.spyOn(w.d.orch, 'send')
    const skill = { type: 'skill', skillId: 'write' }
    w.die()
    await w.send('kept', { mode: skill })
    await waitFor(() => w.runs()[0] === 'failed', 'the message')
    expect(await w.type('typed', { mode: 'agent' })).toBe('back')
    w.back()
    expect(await w.type('new', { mode: 'agent' })).toBe('ran')
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    expect(sent.mock.lastCall?.[0]).toEqual({ content: 'kept', mode: skill })
  })

  it('a new message lets the queue go on past one that stays kept for Retry', async () => {
    const w = world(worktree)
    w.die()
    await w.send('kept')
    await w.send('waited')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    w.back()
    expect(await w.type('new')).toBe('ran')
    await waitFor(() => w.prompts().length === 2, 'the one that waited')
    expect(w.failure()).toMatchObject({ retryable: true })
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 3, 'the retry')
    expect(w.prompts().map((prompt) => prompt.match(/new|waited|kept/g)).flat()).toEqual(['new', 'waited', 'kept'])
    expect(w.failure()).toBeUndefined()
  })

  it.each(['Retry', 'a new message'])('%s frees the queue when the kept file cannot be read', async (how) => {
    const w = world(worktree)
    w.die()
    await w.send('kept')
    await w.send('waited')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    writeFileSync(join(w.d.store.getThreadDir(w.thread.id)!, 'setup-retry.json'), '{"mess')
    w.back()
    if (how === 'Retry') expect(await refusal(w.d.orch.retrySetup(w.thread.id, { starter: 'local' }))).toMatch(/could not be read/)
    else expect(await w.type('new')).toBe('ran')
    await waitFor(() => w.prompts().some((prompt) => prompt.includes('waited')), 'the one that waited')
    expect(w.failure()).toBeUndefined()
  })

  it('a message a phone adds to the queue waits behind the one kept for Retry', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await w.send('waited')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    w.back()
    await w.d.orch.enqueueAndDrain(w.thread.id, 'from the phone', { starter: 'local', source: 'remote' })
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(w.prompts()).toEqual([])
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 3, 'every message')
    expect(w.prompts().map((prompt) => /first|waited|from the phone/.exec(prompt)?.[0])).toEqual(['first', 'waited', 'from the phone'])
  })

  it('Send now runs a waiting message past the one kept for Retry', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await w.send('waited')
    await w.send('sent now')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    w.back()
    const item = w.d.orch.listQueue(w.thread.id).find((entry) => entry.content === 'sent now')!
    expect(w.d.orch.promoteQueueItem(w.thread.id, item.id)).toEqual({ ok: true })
    await waitFor(() => w.prompts().length === 1 && !w.d.orch.isActiveTurnRunning(w.thread.id), 'the message sent now')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    // The first message is still kept, and the rest waits behind it.
    expect(w.prompts().map((prompt) => /waited|sent now/.exec(prompt)?.[0])).toEqual(['sent now'])
    expect(w.failure()).toMatchObject({ retryable: true })
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 3, 'every message')
    expect(w.prompts().slice(1).map((prompt) => /first|waited/.exec(prompt)?.[0])).toEqual(['first', 'waited'])
    expect(w.failure()).toBeUndefined()
  })

  it('a Stop ends a Send now: that message waits behind one kept for Retry later', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await w.send('sent now')
    const item = w.d.orch.listQueue(w.thread.id).find((entry) => entry.content === 'sent now')!
    expect(w.d.orch.promoteQueueItem(w.thread.id, item.id)).toEqual({ ok: true })
    await w.d.orch.stopThread(w.thread.id, 'user')
    await waitFor(() => !w.d.orch.isActiveTurnRunning(w.thread.id), 'the stop')
    expect(w.d.orch.listQueue(w.thread.id)).toMatchObject([{ content: 'sent now', heldAfterStop: true }])
    await w.send('kept')
    await waitFor(() => w.failure() !== undefined, 'the failure')
    w.back()
    // A turn that is no message of the person lifts the Stop's hold.
    w.d.engine.inbox.append({ starter: 'local', threadId: w.thread.id, kind: 'reconcile_notice', payload: { text: 'the subagent is done' } })
    new Reconciler({ store: w.d.engine.store, outbox: w.d.engine.outbox, tools: w.d.engine.tools, capabilitiesFor: (id) => w.d.orch.capabilitiesForThread(id) }).runOnce()
    await waitFor(() => w.runs().at(-1) === 'completed', 'the wake')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(w.prompts().filter((prompt) => prompt.includes('sent now'))).toEqual([])
    expect(w.failure()).toMatchObject({ retryable: true })
    await w.d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 3, 'both messages')
    expect(w.prompts().slice(1).map((prompt) => /kept|sent now/.exec(prompt)?.[0])).toEqual(['kept', 'sent now'])
  })

  it('a restart leaves the queue behind the message kept for Retry, which still goes first', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await w.send('waited')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    await w.d.shutdown()
    w.back()
    const d = daemon = phase6Daemon(home, [w.pi], { pid: 2, orchestratorBoot: true })
    d.orch.recoverAndDrainPendingQueues()
    await new Promise((resolve) => { setTimeout(resolve, 600) })
    expect(w.prompts()).toEqual([])
    expect(d.store.getThread(w.thread.id)?.setupFailure).toMatchObject({ retryable: true })
    await d.orch.retrySetup(w.thread.id, { starter: 'local' })
    await waitFor(() => w.prompts().length === 2, 'both messages')
    expect(w.prompts().map((prompt) => /first|waited/.exec(prompt)?.[0])).toEqual(['first', 'waited'])
  })

  it('a finished subagent wakes the thread and leaves the message kept for Retry', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    w.back()
    w.d.engine.inbox.append({ starter: 'local', threadId: w.thread.id, kind: 'reconcile_notice', payload: { text: 'the subagent is done' } })
    new Reconciler({ store: w.d.engine.store, outbox: w.d.engine.outbox, tools: w.d.engine.tools, capabilitiesFor: (id) => w.d.orch.capabilitiesForThread(id) }).runOnce()
    await waitFor(() => w.runs()[1] === 'completed', 'the wake')
    expect(w.failure()).toMatchObject({ retryable: true })
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.prompts().at(-1)?.includes('first') === true, 'the retry')
    expect(w.failure()).toBeUndefined()
  })

  it('a wake that fails too is not mixed into the message kept for Retry, and its notice still arrives', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    const failure = w.failure()
    w.d.engine.inbox.append({ starter: 'local', threadId: w.thread.id, kind: 'reconcile_notice', payload: { text: 'the subagent is done' } })
    const reconciler = new Reconciler({ store: w.d.engine.store, outbox: w.d.engine.outbox, tools: w.d.engine.tools, capabilitiesFor: (id) => w.d.orch.capabilitiesForThread(id) })
    reconciler.runOnce()
    await waitFor(() => w.runs()[1] === 'failed', 'the wake')
    expect(w.failure()).toEqual(failure)
    w.back()
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.runs()[2] === 'completed', 'the retry')
    await waitFor(() => { reconciler.runOnce(); return w.d.engine.inbox.listForThread(w.thread.id).every((row) => row.status === 'acknowledged') }, 'the notice')
    expect(w.prompts().join('\n').split('the subagent is done')).toHaveLength(2)
  })

  it.each([
    ['arrives once with the next message', true, false],
    ['arrives once with the next message, also when that one came before Mousse gave up', false, false],
    ["stays out of a subagent's next task", true, true]
  ])('a note that failed while the folder was away %s', async (_, givenUp, subagent) => {
    const w = world(worktree)
    if (subagent) vi.spyOn(w.d.orch as unknown as { isSubagentThread: (id: string) => boolean }, 'isSubagentThread').mockReturnValue(true)
    w.die()
    const { engine } = w.d
    engine.inbox.append({ starter: 'local', threadId: w.thread.id, kind: 'reconcile_notice', payload: { text: 'the tests passed' } })
    // Each pass is a minute later, past the wait between two attempts.
    let minutes = 0
    const reconciler = new Reconciler({ store: engine.store, outbox: engine.outbox, tools: engine.tools, capabilitiesFor: (id) => w.d.orch.capabilitiesForThread(id), now: () => new Date(Date.now() + 60_000 * minutes).toISOString() })
    const rows = () => engine.inbox.listForThread(w.thread.id)
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      minutes += 1
      reconciler.runOnce()
      await waitFor(() => w.runs().length === attempt && w.runs().at(-1) === 'failed', `attempt ${attempt}`)
    }
    minutes += 1
    if (givenUp) {
      reconciler.runOnce()
      expect(rows()).toMatchObject([{ status: 'delivered', payload: { deliveryFailed: true } }])
      const said = 'A note to this thread could not be delivered after 4 attempts.'
      expect(w.d.orch.getMessages(w.thread.id).map((message) => message.content)).toContain(subagent ? said : `${said} It is delivered once this thread's folder can be used again and a message runs here.`)
    }
    w.back()
    await w.send('first')
    if (subagent) {
      await waitFor(() => w.runs().at(-1) === 'completed', 'the message')
      reconciler.runOnce()
      expect(rows()).toMatchObject([{ status: 'delivered', payload: { deliveryFailed: true } }])
      return
    }
    await waitFor(() => { reconciler.runOnce(); return rows().every((row) => row.status === 'acknowledged') }, 'the note')
    expect(w.prompts().join('\n').split('the tests passed')).toHaveLength(2)
  })

  it('a Retry that is refused keeps the message for the next one', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    const failure = w.failure()
    w.back()
    w.instances.setEntry('pi:openai', { driver: 'pi', enabled: false })
    expect(await refusal(w.call('orchestrator.retrySetup', { threadId: w.thread.id }))).toMatch(/disabled|turned off/i)
    expect(w.failure()).toEqual(failure)
    w.instances.setEntry('pi:openai', { driver: 'pi', enabled: true })
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.prompts().length === 1, 'the retry')
    expect(w.prompts()[0]).toMatch(/first/)
  })

  it('a Retry on a busy thread runs ahead of what waits in the queue', async () => {
    const w = world(worktree)
    w.die()
    await w.send('first')
    await w.send('waited')
    await waitFor(() => w.runs()[0] === 'failed', 'the failure')
    w.back()
    const lease = tryAcquireExecutionLease(w.d.store.getThreadDir(w.thread.id)!, { source: 'git-operation' })!
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.d.orch.listQueue(w.thread.id).length === 2, 'the retry in the queue')
    releaseExecutionLeaseHandle(lease)
    await waitFor(() => w.prompts().length === 2, 'both messages')
    expect(w.prompts().map((prompt) => /first|waited/.exec(prompt)?.[0])).toEqual(['first', 'waited'])
  })

  it('Stop ends the message at once, with no failure to retry', async () => {
    const w = world(worktree)
    folderAccess.reset({ keyOf: (path) => path.startsWith(join(home, 'disk')) ? 'disk' : '/', probe: () => new Promise(() => undefined), stuckAfterMs: 50 })
    // Sent as the window in view does, which waits for the turn's answer.
    const sent = w.call('orchestrator.send', { threadId: w.thread.id, content: 'first', clientRequestId: 'watched' }).then(() => undefined, (error: unknown) => error)
    await waitFor(() => w.runs().length === 1, 'the message')
    const at = Date.now()
    await w.call('orchestrator.abort', { threadId: w.thread.id })
    expect(await sent).toMatchObject({ code: 'thread_stopped' })
    await waitFor(() => w.runs()[0] === 'cancelled', 'the Stop')
    expect(Date.now() - at).toBeLessThan(1_000)
    expect(w.failure()).toBeUndefined()
  })
})

describe.each([['a worktree', true], ['the project folder', false]])('a project folder that is gone, for a thread that has worked in %s (#2849)', (_, worktree) => {
  it.each([['sent directly', false], ['waiting in the queue', true]])('says so for a message %s and keeps it for Retry, which sends it once', async (_name, queued) => {
    const w = world(worktree)
    let finish = (): void => undefined
    w.steps['at work'] = async () => {
      if (!queued) return
      await new Promise<void>((resolve) => { finish = resolve })
      renameSync(w.repo, `${w.repo}-away`)
    }
    await w.send('at work')
    await waitFor(() => w.prompts().length === 1, 'the turn at work')
    if (!queued) {
      await waitFor(() => w.runs()[0] === 'completed', 'the first turn')
      renameSync(w.repo, `${w.repo}-away`)
    }
    await w.send('next')
    finish()
    await waitFor(() => w.runs()[1] === 'failed', 'the failure')
    expect(w.failure()).toMatchObject({ reason: expect.stringContaining("This project's folder can't be found"), retryable: true })
    expect(w.d.orch.listQueue(w.thread.id)).toEqual([])
    renameSync(`${w.repo}-away`, w.repo)
    await w.call('orchestrator.retrySetup', { threadId: w.thread.id })
    await waitFor(() => w.runs()[2] === 'completed', 'the retry')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(w.prompts().filter((prompt) => prompt.includes('next'))).toHaveLength(1)
    expect(w.failure()).toBeUndefined()
  })
})

describe('a turn whose disk does not answer ends as any failed turn does', () => {
  it('the thread stops working for every window and computer, says why, and keeps what waits in its queue', async () => {
    const w = world(true)
    const runtimes = new ThreadRuntimeManager()
    runtimes.attach({ threadStore: w.d.store, orchestrator: w.d.orch, ptyManager: new PtyManager(), questions: w.d.questions })
    // What a window here tells the person from: a thread that stops working without a Stop notifies them.
    let told: string[] = []
    runtimes.on('activity', (event: { threadId: string; state: string }) => { if (event.threadId === w.thread.id) told.push(event.state) })
    // The row and status the person's other computers and phone read.
    const listed = () => {
      const lists = new ListsSource({ projects: w.d.projects, threads: w.d.store, orchestrator: w.d.orch, threadRuntimes: runtimes, questions: w.d.questions, events: new EventEmitter() } as never)
      const stop = lists.watch({ change: () => undefined, notice: () => undefined, restart: () => undefined } as never)
      const row = lists.full(newId('node')).threads.find((each) => each.id === w.thread.id)
      stop()
      return { status: row?.status, marks: row?.marks, failure: row?.setupFailure }
    }
    w.steps.breaks = async () => { throw new Error('The provider broke') }
    await w.send('breaks')
    await waitFor(() => w.runs()[0] === 'failed', 'the ordinary failure')
    const ordinary = told
    expect(ordinary.at(0)).toBe('processing')
    expect(ordinary.at(-1)).toBe('idle')
    expect(listed()).toMatchObject({ status: { state: 'failed' }, marks: undefined })

    told = []
    w.die()
    await w.send('first')
    await w.send('waits 1')
    await w.send('waits 2')
    await waitFor(() => w.runs()[1] === 'failed', 'the message')
    expect([told.at(0), told.at(-1)]).toEqual(['processing', 'idle'])
    expect(listed()).toMatchObject({
      status: { state: 'failed', error: expect.stringMatching(/isn't answering\. .+ then try again\.$/) },
      marks: undefined,
      failure: { retryable: true }
    })
    // One limit for all: the next ones are not tried in turn, and stay to be sent, edited or removed.
    await new Promise((resolve) => { setTimeout(resolve, START_WAIT * 2) })
    expect(w.runs()).toEqual(['failed', 'failed', 'queued', 'queued'])
    expect(w.d.orch.listQueue(w.thread.id).map((item) => item.content)).toEqual(['waits 1', 'waits 2'])
    // A window here and on another computer is told again for a message that fails at once.
    told = []
    await w.send('again')
    await waitFor(() => w.runs().filter((status) => status === 'failed').length === 3, 'the next message')
    expect([told.at(0), told.at(-1)]).toEqual(['processing', 'idle'])
  })

  it('an agent that sent the message with notify is told that it failed and why', async () => {
    const w = world(true)
    const sender = w.d.store.createThread('Sender')
    w.d.orch.setThreadModelOverride(sender.id, PI)
    await w.d.orch.send('ask it', false, { threadId: sender.id, clientRequestId: 'ask' })
    w.die()
    await w.send('first')
    const target = w.d.engine.listRuns(w.thread.id)[0]!
    // What `thread_send` with `notify` makes for the message it sent.
    const notices = (w.d.orch as unknown as { settleNotices: { watch(input: Record<string, unknown>): unknown } }).settleNotices
    notices.watch({ messageKey: 'send-1', watcherThreadId: sender.id, watcherRunId: w.d.engine.listRuns(sender.id)[0]!.runId, targetThreadId: w.thread.id, runId: target.runId })
    await waitFor(() => w.pi.turns.filter((turn) => turn.threadId === sender.id).length === 2, 'the notice')
    expect(w.pi.turns.at(-1)!.prompt).toMatch(/failed[^]*isn't answering/)
  })

  it("a subagent's parent is told that it failed and why", async () => {
    const w = world(false)
    let child = ''
    w.steps['delegate it'] = async (delegation) => {
      w.die()
      child = String((await delegation.delegateTask({ prompt: 'Look at it', title: 'Look', workspace: 'shared', role: 'research' } as never, { toolCallId: 'look' }) as { childRunId: string }).childRunId)
      await waitFor(() => w.d.engine.getRun(child)?.status === 'failed', 'the subagent')
      w.back()
    }
    await w.d.orch.send('delegate it', false, { threadId: w.thread.id, clientRequestId: 'c1' })
    // The notice that wakes the parent, as for any subagent that failed (the profile's reconciler starts its turn).
    const [notice] = w.d.engine.inbox.listForThread(w.thread.id)
    expect(notice).toMatchObject({ kind: 'child_result', payload: { childRunId: child, result: { runStatus: 'failed', error: expect.stringMatching(/isn't answering/) } } })
  })
})

describe('a fork of a thread whose disk stops answering', () => {
  it('says so, and the thread takes messages and a Stop meanwhile', async () => {
    const w = world(true)
    await w.d.orch.send('first', false, { threadId: w.thread.id, clientRequestId: 'c1' })
    const threads = w.d.store.listAllThreads().length
    w.die()
    const forked = refusal(w.fork())
    // The fork waits for the disk without the thread's lock.
    expect(await within(START_WAIT / 2, w.d.orch.send('second', false, { threadId: w.thread.id, clientRequestId: 'c2', awaitMode: 'ack' }))).not.toBe('nothing')
    expect(await within(START_WAIT / 2, w.call('orchestrator.abort', { threadId: w.thread.id }))).not.toBe('nothing')
    expect(await within(START_WAIT * 5, forked)).toMatch(/^The folder .+ on .+ isn't answering\. /)
    expect(w.d.store.listAllThreads()).toHaveLength(threads)
    w.back()
    expect(await refusal(w.fork())).toBe('made')
  })

  it('of a thread in the project folder reads nothing there, so it is made', async () => {
    const w = world(false)
    await w.d.orch.send('first', false, { threadId: w.thread.id, clientRequestId: 'c1' })
    w.die()
    expect(await within(2_000, refusal(w.fork()))).toBe('made')
  })
})
