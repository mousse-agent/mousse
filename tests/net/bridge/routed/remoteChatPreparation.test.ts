/**
 * A new chat in a project of another computer is made there while its first message is typed (`threads.create` v8,
 * `prepare`), and that computer makes the chat's worktree at once: the Send that follows starts its turn in that
 * worktree, with no checkout after the Send. Over two real daemons linked by Bridge, with a real Git project there and
 * a scripted provider; Git's own trace says which Git commands ran and when.
 *
 * Inputs: a chat made with `prepare`, sent once its worktree is ready (no checkout after Send) or at once (the turn waits
 * for the checkout already under way); a chat made at Send as before (its checkout runs after Send); a newer early chat
 * from the same computer (the older unsent chat's worktree is removed); a chat whose own checkout is not chosen (nothing
 * made early); an owner from before version 8 (refused here, nothing made there).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ThreadWorkspaceManager } from '../../../../src/mms/workspace/ThreadWorkspaceManager'
import { isPreparing } from '../../../../src/mms/workspace/workspacePreparation'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { piAdapter } from '../../../run/phase6Fixture'
import { cleanups, cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
let projectId: string
let trace: string
let previousTrace: string | undefined
const turns: Array<{ threadId: string; cwd?: string; gitLines: number }> = []

/** Git commands started so far, from Git's trace: each with its arguments. */
const gitCommands = (): string[][] =>
  existsSync(trace)
    ? readFileSync(trace, 'utf8').split('\n').flatMap((line) => {
      if (!line.includes('"event":"start"')) return []
      try { return [(JSON.parse(line) as { argv: string[] }).argv] } catch { return [] }
    })
    : []
const checkoutsAfter = (from: number) => gitCommands().slice(from).filter((argv) => argv.includes('worktree') && argv.includes('add')).length

beforeAll(async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'remote-chat-prep-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  trace = join(root, 'git-trace.jsonl')
  previousTrace = process.env.GIT_TRACE2_EVENT
  process.env.GIT_TRACE2_EVENT = trace
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'file.txt'), 'one\n')
  git('add', 'file.txt')
  git('commit', '-q', '-m', 'one')

  t = await linked()
  projectId = t.owner.projects.openProject(repo).id
  const models = t.owner.providerAuth.models
  const provider = models.getProviders().find((entry) => models.getModels(entry.id).some((model) => model.api === 'anthropic-messages'))!
  const model = models.getModels(provider.id).find((entry) => entry.api === 'anthropic-messages')!
  vi.spyOn(t.owner.providerAuth, 'has').mockReturnValue(true)
  vi.spyOn(models, 'getAuth').mockResolvedValue({ apiKey: 'deterministic-fixture-only' } as never)
  t.owner.settings.set({ provider: { llmProvider: provider.id, model: model.id } })
  const pi = piAdapter(() => 'Done')
  const scripted = pi.startTurn.bind(pi)
  pi.startTurn = async (input, sink, control, host) => {
    turns.push({ threadId: input.threadId, cwd: input.cwd, gitLines: gitCommands().length })
    return scripted(input, sink, control, host)
  }
  t.owner.orchestrator.setHarness(testHarness({ adapters: [pi], profileHome: t.owner.getProfileHomeDir() }))
}, 120_000)

afterAll(async () => {
  vi.restoreAllMocks()
  await cleanupAll()
  if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT
  else process.env.GIT_TRACE2_EVENT = previousTrace
})

/** What a window sends to make a new chat in the owner's project, as `threads:create` does. */
const create = (params: Record<string, unknown> = {}) =>
  t.dispatch('threads.create', { name: 'New Chat', projectId: t.qualified(projectId), worktreeEnabled: true, node: t.node, ...params }) as Promise<{ thread: { id: string } }>
const ownId = (qualified: string) => t.owner.threads.listAllThreads().find((thread) => t.qualified(thread.id) === qualified)!.id
const workspaceOf = (id: string) => new ThreadWorkspaceManager(t.owner.threads.getThreadDir(id)).load()
/** Waits until the owner's worktree for `id` is made and no preparation of it runs. */
const prepared = (id: string) => vi.waitFor(() => {
  expect(isPreparing(t.owner.threads.getThreadDir(id))).toBe(false)
  expect(workspaceOf(id)).toMatchObject({ lifecycle: 'ready', prepared: expect.anything() })
}, { timeout: 60_000, interval: 100 })
/** Sends the chat's first message from the window and waits for its turn to reach the provider. */
const send = async (qualified: string) => {
  const before = turns.length
  await t.dispatch('orchestrator.send', { threadId: qualified, content: 'hello', requestId: `send-${turns.length}`, source: 'gui' })
  await vi.waitFor(() => expect(turns.length).toBe(before + 1), { timeout: 60_000, interval: 50 })
  return turns[before]!
}

describe('a new chat in another computer\'s project, made while its first message is typed', () => {
  it('has its worktree made there before Send, and the Send starts its turn in it with no checkout', async () => {
    const { thread } = await create({ prepare: true })
    const id = ownId(thread.id)
    await prepared(id)
    const worktree = workspaceOf(id)!.worktreePath
    const atSend = gitCommands().length
    const turn = await send(thread.id)
    expect(turn.cwd).toBe(worktree)
    expect(checkoutsAfter(atSend)).toBe(0)
  }, 120_000)

  it('sent at once, its turn waits for the checkout already under way instead of starting another', async () => {
    const { thread } = await create({ prepare: true })
    const id = ownId(thread.id)
    const turn = await send(thread.id)
    expect(turn.cwd).toBe(workspaceOf(id)!.worktreePath)
    expect(gitCommands().filter((argv) => argv.includes('worktree') && argv.includes('add') && argv.some((arg) => arg.includes(id)))).toHaveLength(1)
  }, 120_000)

  it('a chat made at Send, as before, has its checkout after the Send', async () => {
    const { thread } = await create()
    const id = ownId(thread.id)
    expect(workspaceOf(id)).toBeUndefined()
    const atSend = gitCommands().length
    const turn = await send(thread.id)
    expect(turn.cwd).toBe(workspaceOf(id)!.worktreePath)
    expect(checkoutsAfter(atSend)).toBe(1)
  }, 120_000)

  it('a newer early chat from the same computer replaces the older unsent one\'s worktree', async () => {
    const older = ownId((await create({ prepare: true })).thread.id)
    await prepared(older)
    const olderPath = workspaceOf(older)!.worktreePath
    const newer = ownId((await create({ prepare: true })).thread.id)
    await prepared(newer)
    await vi.waitFor(() => {
      expect(existsSync(olderPath)).toBe(false)
      expect(workspaceOf(older)).toBeUndefined()
    }, { timeout: 60_000, interval: 100 })
    expect(workspaceOf(newer)?.prepared).toBeDefined()
    // Neither chat has a message, so neither is listed as started.
    expect(t.owner.threads.getThread(older)?.startedAt).toBeUndefined()
  }, 120_000)

  it('makes nothing early for a chat whose own worktree is not chosen', async () => {
    const id = ownId((await create({ prepare: true, worktreeEnabled: false })).thread.id)
    await new Promise((done) => setTimeout(done, 300))
    expect(isPreparing(t.owner.threads.getThreadDir(id))).toBe(false)
    expect(workspaceOf(id)).toBeUndefined()
  }, 60_000)

  it('is refused here by a computer too old to take it, with nothing made there; Send then makes the chat as before', async () => {
    const client = t.client()
    const realVersions = client.versions.bind(client)
    const older = vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...await realVersions(node, session), 'threads.create': 7 }))
    const before = t.owner.threads.listAllThreads().length
    await expect(create({ prepare: true })).rejects.toMatchObject({ code: 'computer_outdated' })
    expect(t.owner.threads.listAllThreads()).toHaveLength(before)
    await create()
    expect(t.owner.threads.listAllThreads()).toHaveLength(before + 1)
    older.mockRestore()
  }, 60_000)
})
