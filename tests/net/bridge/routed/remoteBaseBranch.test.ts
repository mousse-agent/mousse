/**
 * A new worktree thread made from a window on another computer starts from the base branch picked for it, over two real
 * daemons linked by Bridge (`threads.create` v6, `baseBranch`). An owner from before the key is refused in words, so
 * the branch is never dropped without a word.
 *
 * Inputs: a branch other than the folder's (the worktree starts at its tip), no base branch (the folder's HEAD, as
 * before), a branch that is not there (refused there, nothing made), an owner at version 5 (refused here, nothing made).
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanups, cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
let ownerProject: string
let featureSha: string

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim()

beforeAll(async () => {
  t = await linked()
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'remote-base-branch-')))
  cleanups.push(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'file.txt'), 'one\n')
  git(repo, 'add', 'file.txt')
  git(repo, 'commit', '-q', '-m', 'one')
  git(repo, 'checkout', '-q', '-b', 'feat/x')
  writeFileSync(join(repo, 'file.txt'), 'two\n')
  git(repo, 'commit', '-q', '-am', 'two')
  featureSha = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'checkout', '-q', 'main')
  ownerProject = t.owner.projects.openProject(repo).id
}, 120_000)
afterAll(cleanupAll)
afterEach(() => vi.restoreAllMocks())

/** What a window sends to make a new worktree thread in the owner's project, as `threads:create` does. */
const create = (params: Record<string, unknown> = {}) =>
  t.dispatch('threads.create', { name: 'From the window', projectId: t.qualified(ownerProject), worktreeEnabled: true, node: t.node, ...params })
const ownerThread = (qualifiedId: string) => t.owner.threads.listAllThreads().find((thread) => t.qualified(thread.id) === qualifiedId)

describe('a new worktree thread on another computer, from a window', () => {
  it('starts from the base branch picked for it', async () => {
    const { thread } = await create({ baseBranch: 'feat/x' })
    const made = ownerThread(thread.id)
    expect(made?.worktreeStartSha).toBe(featureSha)
    expect(made?.worktreeBaseBranch).toBe('feat/x')
  }, 60_000)

  it('starts from the folder as before when none is picked', async () => {
    const { thread } = await create()
    const made = ownerThread(thread.id)
    expect(made).toBeDefined()
    expect(made?.worktreeStartSha).toBeUndefined()
  }, 60_000)

  it('is refused there, with nothing made, for a branch that computer does not have', async () => {
    const before = t.owner.threads.listAllThreads().length
    const refusal = await t.refused(create({ baseBranch: 'not-there' }))
    expect(refusal.message).toContain('Branch not-there was not found')
    expect(t.owner.threads.listAllThreads()).toHaveLength(before)
  }, 60_000)

  it('is refused here in words, with nothing made, by a computer too old to take it', async () => {
    const client = t.client()
    const realVersions = client.versions.bind(client)
    vi.spyOn(client, 'versions').mockImplementation(async (node, session) => ({ ...await realVersions(node, session), 'threads.create': 5 }))
    const before = t.owner.threads.listAllThreads().length
    const refusal = await t.refused(create({ baseBranch: 'feat/x' }))
    expect(refusal.code).toBe('computer_outdated')
    expect(refusal.message).toMatch(/^Update Mousse on .+ to do this\.$/)
    expect(t.owner.threads.listAllThreads()).toHaveLength(before)
    // Without a base branch, that computer still makes the thread.
    await create()
    expect(t.owner.threads.listAllThreads()).toHaveLength(before + 1)
  }, 60_000)
})
