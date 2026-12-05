/**
 * Issue #2202, slice 8: the agent tools `git_status` and `git_diff` with `threadId` naming a thread on another computer
 * read that thread's checkout there, through the same routed Git reads the Git panel uses, over two real daemons linked
 * by Bridge. The caller's agent calls each tool through the app-tool registry over the caller orchestrator's own host,
 * so a call goes through the handler's branch, the reach check, the routed call and the owner's real Git.
 *
 * Inputs listed before the cases:
 * - what is read there: a person's thread in a Git project with a changed file (status, diff, staged diff), a path
 *   outside its checkout;
 * - who asks: an ordinary thread; a private thread; a personal bot is covered by the bot's own tests (same branch);
 * - which thread: a qualified id there; the caller's own (plain), read here as without threadId; another thread here
 *   (plain), refused; a computer that is not one of the user's;
 * - what that computer allows: work access off for this device (the Git panel's own check); that computer offline.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { qualifyId } from '../../../../src/shared/threadRef'
import type { RemoteComputersPort } from '../../../../src/mms/protocol/remoteComputersPort'
import type { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import type { AppToolHost } from '../../../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn, refusalOf } from '../../../run/appToolsFixture'
import { cleanups, cleanupAll, linked } from './routerFixture'

type Loose = Record<string, any>
let t: Awaited<ReturnType<typeof linked>>
let policy: SqliteNodePolicy
/** The caller's own repository, and the owner's (a separate checkout with a changed file). */
let here: string
let there: { path: string; projectId: string }
/** A project of the owner that is a folder below its repository's top (`sub`), with changes inside and outside it. */
let nested: { path: string; projectId: string }
let seq = 0

/** Git for the fixture's own repositories: never one a `GIT_*` variable of the test's shell points at. */
const gitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/i.test(key)) delete env[key]
  return env
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: gitEnv() }).trim()
const folder = (): string => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'remote-git-tools-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return path
}
const repo = (file: string, before: string): string => {
  const path = folder()
  git(path, 'init', '-q')
  writeFileSync(join(path, file), before)
  git(path, 'add', '.')
  git(path, 'commit', '-q', '-m', 'root')
  return path
}

const portOf = (): RemoteComputersPort => (t.caller.orchestrator as unknown as { remoteComputers: RemoteComputersPort }).remoteComputers
const nameOf = (): string => portOf().computers()!.find((entry) => entry.node === t.node)!.name

beforeAll(async () => {
  t = await linked()
  policy = (t.insideOwner.routes as unknown as { options: { policy: SqliteNodePolicy } }).options.policy
  here = repo('here.txt', 'here\n')
  writeFileSync(join(here, 'here.txt'), 'here, changed\n')
  const path = repo('notes.txt', 'one\n')
  writeFileSync(join(path, 'notes.txt'), 'two\n')
  writeFileSync(join(path, 'staged.txt'), 'staged\n')
  git(path, 'add', 'staged.txt')
  const top = repo('top.txt', 'top\n')
  mkdirSync(join(top, 'sub'))
  writeFileSync(join(top, 'sub', 'a.txt'), 'one\n')
  git(top, 'add', '.')
  git(top, 'commit', '-q', '-m', 'sub')
  writeFileSync(join(top, 'top.txt'), 'top, changed\n')
  writeFileSync(join(top, 'sub', 'a.txt'), 'two\n')
  writeFileSync(join(top, 'sub', 'new.txt'), 'brand new\n')
  nested = { path: join(top, 'sub'), projectId: t.owner.projects.openProject(join(top, 'sub')).id }
  there = { path, projectId: t.owner.projects.openProject(path).id }
}, 120_000)
afterAll(cleanupAll)
afterEach(() => {
  vi.restoreAllMocks()
  policy.set(t.callerNode, { work: true })
})

/** A thread on the caller with a live run in Build mode, and its agent's tools. */
async function caller(options: { localOnly?: boolean } = {}) {
  const project = t.caller.projects.openProject(here)
  const thread = t.caller.threads.createThread(`Caller ${++seq}`, project.id, project.path, { permissionMode: 'auto', ...(options.localOnly ? { localOnly: true } : {}) } as never)
  const sent = await t.caller.runEngine.dispatch({ kind: 'send', threadId: thread.id, clientRequestId: `caller-send-${seq}`, source: 'gui' })
  if (sent.status !== 'accepted') throw new Error('caller run not accepted')
  t.caller.runEngine.markStarting(sent.runId)
  t.caller.runEngine.markRunning(sent.runId)
  const host = (t.caller.orchestrator as unknown as { mcpToolHost(): AppToolHost }).mcpToolHost()
  const { registry, turns, request } = appToolRegistry(t.caller.runEngine, host)
  turns.register(appTurn({ threadId: thread.id, runId: sent.runId, projectPath: here, modeFacts: { readOnly: false, agent: true, build: true } }))
  const tool = async (name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; body: Loose; text: string }> => {
    const out = await registry.call(name, args, request({ threadId: thread.id, runId: sent.runId }))
    const refusal = refusalOf(out)
    if (refusal) return { isError: true, body: { ...refusal.details, message: refusal.message }, text: refusal.message }
    let body: Loose = {}
    try {
      body = JSON.parse(out.text)
    } catch {
      // A diff, or a refusal in words.
    }
    return { ...(out.isError ? { isError: true } : {}), body, text: out.text }
  }
  return { thread, tool }
}

/** A thread a person on the owner started in its Git project. */
const personThread = () => t.owner.threads.createThread(`Person ${++seq}`, there.projectId, there.path, { started: true } as never)

describe('git_status and git_diff on a thread of another computer (#2202)', () => {
  it('read its checkout there: the changed files, a file\'s diff and its staged diff', async () => {
    const { tool } = await caller()
    const id = t.qualified(personThread().id)

    const status = await tool('git_status', { threadId: id })
    expect(status.isError, status.text).toBeUndefined()
    expect(status.body).toMatchObject({ threadId: id, computer: nameOf(), isRepo: true })
    expect(status.body.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'notes.txt', staged: false }),
      expect.objectContaining({ path: 'staged.txt', staged: true })
    ]))
    // Nothing of this computer's own checkout.
    expect(status.text).not.toContain('here.txt')

    const diff = await tool('git_diff', { threadId: id, path: 'notes.txt' })
    expect(diff.isError, diff.text).toBeUndefined()
    expect(diff.text).toContain('-one')
    expect(diff.text).toContain('+two')
    const staged = await tool('git_diff', { threadId: id, path: 'staged.txt', staged: true })
    expect(staged.text).toContain('+staged')
  }, 120_000)

  it('in a project below its repository\'s top: paths are the folder\'s, as git_diff takes them, and nothing outside it', async () => {
    const { tool } = await caller()
    const id = t.qualified(t.owner.threads.createThread(`Nested ${++seq}`, nested.projectId, nested.path, { started: true } as never).id)
    const status = await tool('git_status', { threadId: id })
    expect(status.isError, status.text).toBeUndefined()
    expect(status.body.changes.map((change: Loose) => change.path).sort()).toEqual(['a.txt', 'new.txt'])
    // The path as listed is the file's: no second sub/ in front of it.
    expect((await tool('git_diff', { threadId: id, path: 'a.txt' })).text).toContain('+two')
    expect((await tool('git_diff', { threadId: id, path: 'new.txt' })).text).toContain('+brand new')
    // A name is a file name, never a pathspec: `:(top)` does not reach the change above the folder.
    for (const path of [':(top)top.txt', ':(top)', '*'])
      expect((await tool('git_diff', { threadId: id, path })).text, path).not.toContain('top, changed')
  }, 120_000)

  it('without threadId, or with the caller\'s own, reads this computer\'s project as before; another thread here is refused', async () => {
    const { thread, tool } = await caller()
    const calls = vi.spyOn(portOf(), 'call')
    for (const args of [{}, { threadId: thread.id }]) {
      const status = await tool('git_status', args)
      expect(status.isError, status.text).toBeUndefined()
      expect(status.body.changes).toEqual([expect.objectContaining({ path: 'here.txt', staged: false })])
    }
    const other = t.caller.threads.createThread(`Other ${++seq}`)
    expect(await tool('git_status', { threadId: other.id })).toMatchObject({ isError: true, text: expect.stringContaining('another computer') })
    expect(calls).not.toHaveBeenCalled()
  }, 120_000)

  it('a path outside the checkout there is refused by that computer', async () => {
    const { tool } = await caller()
    const out = await tool('git_diff', { threadId: t.qualified(personThread().id), path: '../outside.txt' })
    expect(out.isError).toBe(true)
    expect(out.text).not.toContain('+')
  }, 120_000)

  it('a private caller and a computer that is not one of the user\'s are refused, and nothing is asked', async () => {
    const id = t.qualified(personThread().id)
    const calls = vi.spyOn(portOf(), 'call')
    const secret = await caller({ localOnly: true })
    expect((await secret.tool('git_status', { threadId: id })).body).toMatchObject({ code: 'private_thread' })
    const { tool } = await caller()
    expect((await tool('git_diff', { threadId: qualifyId('nod_99999999999999999999999999', 'thread-x'), path: 'a.txt' })).body).toMatchObject({ code: 'unknown_computer' })
    expect(calls).not.toHaveBeenCalled()
  }, 120_000)

  it('follows that computer\'s access for this device, as its Git panel does, and names it offline', async () => {
    const { tool } = await caller()
    const id = t.qualified(personThread().id)
    policy.set(t.callerNode, { work: false })
    const denied = await tool('git_status', { threadId: id })
    expect(denied).toMatchObject({ isError: true, body: { code: 'computer_not_shared', computer: nameOf() } })
    expect(denied.text).not.toContain('notes.txt')
    policy.set(t.callerNode, { work: true })

    const status = t.statusIs('offline')
    try {
      expect((await tool('git_status', { threadId: id })).body).toMatchObject({ code: 'computer_offline', computer: nameOf() })
    } finally {
      status.restore()
    }
  }, 120_000)
})
