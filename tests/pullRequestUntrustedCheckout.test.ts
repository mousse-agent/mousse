import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { git as actionGit } from '../src/mms/actions/git'
import { closeSharedThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import { MousseMainService } from '../src/mms/MousseMainService'
import * as gitProcess from '../src/mms/git/runGitProcess'
import { execRunner, type ExecutableRunner } from '../src/mms/git/ghRunner'
import { GitHubCodeHost, parsePullRequestDetail } from '../src/mms/git/GitHubCodeHost'
import { PullRequestThreadService } from '../src/mms/git/PullRequestThreadService'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import type { PullRequestDetail } from '../src/shared/pullRequests'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'
import { clearGitPolicyLog, gitPolicyLog, userAction } from '../src/mms/git/gitPolicy'
import { installGitRemoveGuard as installShellGitRemoveGuard, type GitRemoveGuard, type WorktreeRemoveCall } from './fixtures/gitRemoveGuard'
import { threadPreservedIndex } from '../src/mms/actions/preservedFiles'
import { listCleanupRecords } from '../src/mms/worktree/verifiedCleanup'
import { projectKeptFilesOwner } from '../src/mms/actions/keptCopies'
import { randomUUID } from 'node:crypto'

/** On Windows Node spawns Git executables directly. Observe the same remove boundary before real Git runs. */
function installGitRemoveGuard(): Pick<GitRemoveGuard, 'removes' | 'assertNoRemoveOfExisting' | 'restore'> {
  if (process.platform !== 'win32') return installShellGitRemoveGuard()
  const calls: WorktreeRemoveCall[] = []
  const run = gitProcess.runGitProcess
  const error = (path: string) => new Error(`git worktree remove ran on a folder that still existed: ${path}`)
  const guard = vi.spyOn(gitProcess, 'runGitProcess').mockImplementation(async (args, options) => {
    if (args.some((arg, i) => arg === 'worktree' && args[i + 1] === 'remove')) {
      const path = args.at(-1)!
      const existed = lstatSync(path, { throwIfNoEntry: false }) !== undefined
      calls.push({ path, existed, args })
      if (existed) throw error(path)
    }
    return run(args, options)
  })
  return {
    removes: () => calls,
    assertNoRemoveOfExisting() {
      const existing = calls.find((call) => call.existed)
      if (existing) throw error(existing.path)
    },
    restore: () => { guard.mockRestore() }
  }
}

/** A config value, or '' when it is not set. */
const configOf = (cwd: string, key: string): string => { try { return git(cwd, 'config', '--get', key) } catch { return '' } }

/** The user's Start thread from pull request. */
const START = userAction('button', 'Start thread from pull request')

/** The user's request a test passes to a GitService change. */
const USER = userAction('button', 'Test action')

const REMOTES = 'origin\thttps://github.com/bob/app.git (fetch)\norigin\thttps://github.com/bob/app.git (push)\nupstream\thttps://github.com/acme/app.git (fetch)\nupstream\thttps://github.com/acme/app.git (push)\n'
const HOOKS = ['pre-commit', 'commit-msg', 'post-commit', 'post-checkout', 'pre-push', 'reference-transaction', 'post-merge']

/**
 * A pull request from a fork that tries every way a commit can make Git run something: a relative hooks path
 * with hook scripts in the commit, filter and process drivers its `.gitattributes` selects (the project has
 * them configured at user level, as Git LFS does), and an `.lfsconfig` pointing at a server of its own.
 * Every script leaves a marker; the server counts requests.
 */
describe('a pull request that tries to run code', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let host: GitHubCodeHost
  let service: PullRequestThreadService
  let projectId: string
  let markers: string
  let server: Server
  let requests: string[]
  let prSha: string
  let previousGlobal: string | undefined
  let author: string
  let authorGit: (...args: string[]) => string

  const marked = () => readdirSync(markers).sort()
  /**
   * The server shares this process, whose event loop Git's synchronous runs block: a request is counted only once they
   * have returned. A moment to let it be counted makes "no request" mean no request.
   */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 400))
  const workspaceOf = (threadId: string) => new ThreadWorkspaceManager(mms.threads.getThreadDir(threadId)).load()!

  const detailOf = (): PullRequestDetail => ({
    ...parsePullRequestDetail(
      { host: 'github.com', nameWithOwner: 'acme/app', number: 7 },
      readFileSync(new URL('./fixtures/github/pr-view.json', import.meta.url), 'utf8'),
      []
    )!,
    state: 'open',
    headRefName: 'fix-thing',
    headSha: prSha,
    headRepository: 'bob/app',
    baseRepository: 'acme/app',
    isCrossRepository: true
  })

  beforeEach(async () => {
    f = gitFoundationFixture()
    markers = join(f.root, 'markers')
    mkdirSync(markers)
    requests = []
    server = createServer((request, response) => {
      requests.push(request.url ?? '')
      response.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const marker = (name: string) => `echo ran > "${join(markers, name).split('\\').join('/')}"`

    const baseBare = join(f.root, 'base.git')
    git(f.root, 'init', '-q', '--bare', baseBare)
    git(f.repo, 'remote', 'add', 'origin', join(f.root, 'fork-does-not-exist.git'))
    git(f.repo, 'remote', 'add', 'upstream', baseBare)
    git(f.repo, 'push', '-q', 'upstream', 'HEAD:refs/heads/main')

    // The contributor's own Git runs with no system or user configuration (Git LFS is installed system-wide on some machines).
    author = join(f.root, 'author')
    const emptyConfig = join(f.root, 'empty.gitconfig')
    writeFileSync(emptyConfig, '')
    authorGit = (...args: string[]) =>
      execFileSync('git', args, { cwd: author, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig } }).trim()
    git(f.root, 'clone', '-q', '--branch', 'main', baseBare, author)
    authorGit('config', 'user.name', 'Contributor')
    authorGit('config', 'user.email', 'contributor@example.test')
    authorGit('config', 'core.autocrlf', 'false')
    authorGit('config', 'core.hooksPath', join(f.root, 'author-no-hooks'))
    mkdirSync(join(author, '.githooks'))
    mkdirSync(join(author, 'tools'))
    for (const hook of HOOKS) writeFileSync(join(author, '.githooks', hook), `#!/bin/sh\n${marker(hook)}\n`)
    writeFileSync(join(author, 'tools', 'smudge.sh'), `${marker('smudge')}\ncat\n`)
    writeFileSync(join(author, 'tools', 'clean.sh'), `${marker('clean')}\ncat\n`)
    writeFileSync(join(author, 'tools', 'process.sh'), `${marker('process')}\n`)
    writeFileSync(join(author, 'tools', 'lfs.sh'), `${marker('lfs')}\nnode -e "const r = require('http').get('http://127.0.0.1:${port}/lfs-smudge', { agent: false }); r.on('error', () => {}); setTimeout(() => process.exit(0), 300)"\ncat\n`)
    writeFileSync(join(author, '.lfsconfig'), `[lfs]\n\turl = http://127.0.0.1:${port}/lfs\n`)
    writeFileSync(join(author, '.gitattributes'), '*.dat filter=evil\n*.bin filter=lfsx\n*.prc filter=proc\n')
    // Named to sort after tools/, so the scripts are in the checkout before the first file that needs them.
    writeFileSync(join(author, 'zdata.dat'), 'dat content\n')
    writeFileSync(join(author, 'zbig.bin'), 'bin content\n')
    writeFileSync(join(author, 'zproc.prc'), 'prc content\n')
    writeFileSync(join(author, 'value.txt'), 'pull request value\n')
    authorGit('add', '-A')
    for (const hook of HOOKS) authorGit('update-index', '--chmod=+x', `.githooks/${hook}`)
    authorGit('commit', '-qm', 'pull request')
    authorGit('push', '-q', 'origin', 'HEAD:refs/pull/7/head')
    prSha = authorGit('rev-parse', 'HEAD')

    // The project's own setup: a repository-relative hooks folder, and filter drivers that run scripts of the checkout
    // (user-level configuration, as Git LFS installs it), put in place after the contributor made the commit.
    const globalConfig = join(f.root, 'global.gitconfig')
    writeFileSync(globalConfig, [
      '[filter "evil"]', '\tsmudge = sh tools/smudge.sh', '\tclean = sh tools/clean.sh', '\trequired = false',
      // Named like Git LFS's driver but not it: the machine's own Git LFS is installed system-wide on some machines.
      '[filter "lfsx"]', '\tsmudge = sh tools/lfs.sh %f', '\tclean = cat', '\trequired = false',
      '[filter "proc"]', '\tprocess = sh tools/process.sh', '\trequired = false',
      ''
    ].join('\n'))
    previousGlobal = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = globalConfig
    git(f.repo, 'config', 'core.hooksPath', '.githooks')

    const runner: ExecutableRunner = async (executable, args, options) =>
      executable === 'git' && args[0] === 'remote' && args[1] === '-v' ? { stdout: REMOTES, stderr: '' } : execRunner(executable, args, options)
    host = new GitHubCodeHost(runner)
    vi.spyOn(host, 'repositoryIdentity').mockResolvedValue({ host: 'github.com', nameWithOwner: 'acme/app' })
    vi.spyOn(host, 'getPullRequestDetail').mockImplementation(async () => detailOf())

    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    projectId = mms.projects.openProject(f.repo).id
    service = new PullRequestThreadService({ codeHost: host, projects: mms.projects, threads: mms.threads, trashThread: async () => ({}), send: async () => {} })
  }, 60_000)

  afterEach(async () => {
    vi.restoreAllMocks()
    await mms?.stop()
    await mms?.threads.flushSearchIndex()
    await closeSharedThreadDbClient()
    server?.closeAllConnections()
    await new Promise<void>((resolve) => server?.close(() => resolve()))
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal
    f?.dispose()
  })

  it('control: an ordinary worktree of the same commit runs the filters and the hooks of the checkout, and reaches the server', async () => {
    // Without Mousse's care the setup does what the pull request wants, so the tests below can tell.
    git(f.repo, 'fetch', '-q', 'upstream', 'refs/pull/7/head:refs/mousse/control')
    const control = join(f.root, 'control-worktree')
    git(f.repo, 'worktree', 'add', '-q', control, 'refs/mousse/control')
    git(control, 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'x')
    expect(marked()).toEqual(expect.arrayContaining(['smudge', 'lfs', 'process', 'post-commit', 'reference-transaction']))
    // The `lfs` marker is the proof that the smudge script, which also calls the server, ran. (The call itself is cut off
    // when that script exits, before this process can answer, so the request count is not asserted here.)
  })

  it("starts the thread without running a filter, a hook or a request to the pull request's server, and keeps the files as committed", async () => {
    const started = await service.startThread({ projectId, reference: '7', allowWorktreeConfig: true }, START)
    const workspace = workspaceOf(started.thread.id)
    expect(workspace).toMatchObject({ lifecycle: 'ready', untrusted: true })

    expect(marked()).toEqual([])
    await settle()
    expect(requests).toEqual([])
    expect(git(workspace.worktreePath, 'rev-parse', 'HEAD')).toBe(prSha)
    expect(f.read(workspace.worktreePath, 'zdata.dat')).toBe('dat content\n')
    expect(f.read(workspace.worktreePath, 'zbig.bin')).toBe('bin content\n')
    expect(f.read(workspace.worktreePath, 'zproc.prc')).toBe('prc content\n')
    // The safety belongs to the worktree: nothing changed for the project's own checkout.
    expect(git(f.repo, 'config', '--local', '--get', 'core.hooksPath')).toBe('.githooks')
    expect(git(workspace.worktreePath, 'config', '--show-scope', '--get', 'core.hooksPath')).toMatch(/^worktree\s+\/dev\/null$/)
    expect(git(workspace.worktreePath, 'config', '--worktree', '--get', 'filter.evil.smudge')).toBe('')
    expect(git(workspace.worktreePath, 'config', '--worktree', '--get', 'filter.proc.process')).toBe('')
    expect(git(workspace.worktreePath, 'config', '--worktree', '--get', 'core.fsmonitor')).toBe('false')
    expect(git(workspace.worktreePath, 'config', '--worktree', '--get', 'submodule.recurse')).toBe('false')
  }, 60_000)

  it('without the user\'s request, the repository config write is refused and the thread is not set up', async () => {
    vi.stubEnv('MOUSSE_GIT_POLICY', 'refuse')
    clearGitPolicyLog()
    await expect(service.startThread({ projectId, reference: '7', allowWorktreeConfig: true }, undefined as never)).rejects.toThrow()
    expect(configOf(f.repo, 'extensions.worktreeConfig')).toBe('')
    expect(gitPolicyLog().map((entry) => entry.command)).toContain('git config --local extensions.worktreeConfig true')
    vi.unstubAllEnvs()
  }, 60_000)

  it("runs no hook or filter in the commands Mousse runs there afterwards: the checkpoint commit, the side card's Commit and Push", async () => {
    const { thread } = await service.startThread({ projectId, reference: '7', allowWorktreeConfig: true }, START)
    const { worktreePath } = workspaceOf(thread.id)
    expect(marked()).toEqual([])

    // The checkpoint commit of a turn, exactly as the action service runs it.
    writeFileSync(join(worktreePath, 'zturn.dat'), 'agent output\n')
    writeFileSync(join(worktreePath, 'zturn.bin'), 'agent binary\n')
    actionGit(worktreePath, ['add', '-A', '--', '.', ':(exclude).mousse/**'])
    actionGit(worktreePath, ['commit', '--no-verify', '-m', 'mousse: checkpoint turn'])
    expect(marked()).toEqual([])
    await settle()
    expect(requests).toEqual([])

    // The side card's Commit (which lets hooks run) and Push (to the pull request's branch).
    writeFileSync(join(worktreePath, 'edit.txt'), 'an edit\n')
    await mms.gitService.commit(worktreePath, USER, 'A commit from the side card', { all: true })
    expect(marked()).toEqual([])
    await mms.gitService.push(worktreePath, USER, { toRemote: 'upstream', toBranch: 'fix-thing' })
    expect(git(join(f.root, 'base.git'), 'rev-parse', 'refs/heads/fix-thing')).toBe(git(worktreePath, 'rev-parse', 'HEAD'))
    // A plain status or diff runs no filter either.
    git(worktreePath, 'status', '--porcelain')
    git(worktreePath, 'diff', 'HEAD~1')
    expect(marked()).toEqual([])
    await settle()
    expect(requests).toEqual([])
  }, 90_000)

  it('a start that fails after its worktree was made deletes it against a proof, runs no driver, and keeps nothing', async () => {
    // A checkout Git converts (CRLF line endings) beside files under the pull request's filter drivers.
    authorGit('rm', '-q', '--cached', '.gitattributes')
    writeFileSync(join(author, '.gitattributes'), '*.dat filter=evil\n*.bin filter=lfsx\n*.prc filter=proc\n*.txt text eol=crlf\n')
    authorGit('add', '-A')
    authorGit('commit', '-qm', 'crlf text')
    authorGit('push', '-q', '--force', 'origin', 'HEAD:refs/pull/7/head')
    prSha = authorGit('rev-parse', 'HEAD')
    const guard = installGitRemoveGuard()
    const trash = vi.fn((threadId: string) => mms.trashThread(threadId))
    let checkout: Buffer | undefined
    let worktreePath = ''
    try {
      const failing = new PullRequestThreadService({
        codeHost: host, projects: mms.projects, threads: mms.threads, trashThread: trash, send: async () => {},
        prepareThread: (thread) => {
          worktreePath = workspaceOf(thread.id).worktreePath
          checkout = readFileSync(join(worktreePath, 'value.txt'))
          throw new Error('model store unavailable')
        }
      })
      const threadsBefore = mms.threads.listAllThreads().length
      await expect(failing.startThread({ projectId, reference: '7', allowWorktreeConfig: true }, START)).rejects.toMatchObject({ code: 'pull_request_workspace_failed' })
      expect(checkout).toEqual(Buffer.from('pull request value\r\n'))
      // No driver ran, for the checkout or for its cleanup.
      expect(marked()).toEqual([])
      await settle()
      expect(requests).toEqual([])
      // Its files were all held by the pull request's commit, so nothing is kept: no copy, no branch, no ref of Mousse's.
      expect(existsSync(worktreePath)).toBe(false)
      expect(mms.threads.listAllThreads()).toHaveLength(threadsBefore)
      expect(trash).not.toHaveBeenCalled()
      expect(git(f.repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(1)
      expect(git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/mousse', 'refs/mousse')).toBe('')
      // Git only unregistered a folder that was already gone.
      guard.assertNoRemoveOfExisting()
      expect(guard.removes().flatMap((call) => call.args)).not.toContain('--force')
      expect(guard.removes().map((call) => call.path)).toContain(worktreePath)
    } finally { guard.restore() }
  }, 90_000)

  /** The real trash, watched: what a failed start sends there is checked end to end, never stubbed. */
  const realTrash = () => vi.fn((threadId: string) => mms.trashThread(threadId))
  /** A service whose start fails right after its worktree was made, once `inWorktree` ran there. */
  const failingAfter = (trash: (threadId: string) => Promise<unknown>, inWorktree: (worktreePath: string, threadId: string) => void, extra: Partial<ConstructorParameters<typeof PullRequestThreadService>[0]> = {}) => new PullRequestThreadService({
    codeHost: host, projects: mms.projects, threads: mms.threads, trashThread: trash, send: async () => {},
    prepareThread: (thread) => { inWorktree(workspaceOf(thread.id).worktreePath, thread.id); throw new Error('model store unavailable') },
    ...extra
  })
  const collectGarbage = () => { git(f.repo, 'reflog', 'expire', '--expire=now', '--all'); git(f.repo, 'gc', '-q', '--prune=now') }
  const stateOf = (threadId: string) => mms.threads.lifecycleStore.get(threadId)?.state
  const restoredBytes = (path: string) => { const restored = join(f.root, `restored-${Date.now()}-${basename(path)}`); writeFileSync(restored, readFileSync(path)); return readFileSync(restored) }
  /**
   * A thread a failed start sent to the trash, with what it kept: it is trashed, and its worktree comes back with it
   * (`kept` byte-compares what must be there); then it is trashed again and deleted permanently, and the same pull request
   * starts again.
   */
  async function trashedKeeping(threadId: string, kept: (worktreePath: string) => void): Promise<void> {
    expect(stateOf(threadId)).toBe('trashed')
    expect((await mms.restoreThread(threadId)).state).toBe('active')
    const manager = new ThreadWorkspaceManager(mms.threads.getThreadDir(threadId))
    const ready = (await manager.verify()).lifecycle === 'ready' ? manager.load()! : await manager.restore(f.repo)
    expect(ready.lifecycle).toBe('ready')
    kept(ready.worktreePath)
    expect((await mms.trashThread(threadId)).state).toBe('trashed')
    const preview = await mms.lifecycle.cleanup.preview(threadId)
    expect((await mms.lifecycle.purge({ taskId: threadId, operationId: randomUUID(), expectedGeneration: preview.generation, previewDigest: preview.digest, discard: true, human: true })).state).toBe('purged')
    expect(marked()).toEqual([])
    await expect(service.startThread({ projectId, reference: '7', allowWorktreeConfig: true }, START)).resolves.toMatchObject({ sent: false })
  }

  it('a commit made in a failed start\'s worktree leaves the worktree as it is, and the real trash takes the thread', async () => {
    const trash = realTrash()
    const unique = Buffer.from('person commit during setup 42d912\r\n')
    let made = '', threadId = '', worktreePath = ''
    const guard = installGitRemoveGuard()
    try {
      await expect(failingAfter(trash, (path, id) => {
        threadId = id; worktreePath = path
        writeFileSync(join(path, 'person.txt'), unique)
        git(path, 'add', 'person.txt')
        git(path, '-c', 'user.name=Person', '-c', 'user.email=person@example.test', 'commit', '-q', '--no-verify', '-m', 'committed before setup failed')
        made = git(path, 'rev-parse', 'HEAD')
      }).startThread({ projectId, reference: '7', allowWorktreeConfig: true }, START)).rejects.toMatchObject({ code: 'pull_request_workspace_failed' })
      expect(trash).toHaveBeenCalledWith(threadId)
      expect(await listCleanupRecords(f.home)).toEqual([])
      collectGarbage()
      expect(execFileSync('git', ['cat-file', 'blob', `${made}:person.txt`], { cwd: f.repo })).toEqual(unique)
      await trashedKeeping(threadId, (path) => {
        expect(git(path, 'rev-parse', 'HEAD')).toBe(made)
        expect(restoredBytes(join(path, 'person.txt'))).toEqual(unique)
      })
      expect(worktreePath).not.toBe('')
      guard.assertNoRemoveOfExisting()
    } finally { guard.restore() }
  }, 180_000)

  it('a failed start whose cleanup stops part way is discarded, and Storage finishes the cleanup its project owns', async () => {
    const trash = realTrash()
    const versions: Buffer[] = []
    let threadId = '', worktreePath = ''
    const guard = installGitRemoveGuard()
    try {
      // A file written into the folder each time its `.git` is about to go: the cleanup keeps it and stops after 3 rounds.
      await expect(failingAfter(trash, (path, id) => { threadId = id; worktreePath = path }, {
        cleanupBeforeRemove: (path) => {
          if (basename(path) !== '.git' || !/^\.deleting-/.test(basename(dirname(path)))) return
          const bytes = Buffer.from(`late write ${versions.length + 1}\r\n`)
          versions.push(bytes)
          writeFileSync(join(dirname(path), `late-${versions.length}.txt`), bytes)
        }
      }).startThread({ projectId, reference: '7', allowWorktreeConfig: true }, START)).rejects.toMatchObject({ code: 'pull_request_workspace_failed' })
      expect(trash).not.toHaveBeenCalled()
      expect(mms.threads.listAllThreads().some((thread) => thread.id === threadId)).toBe(false)
      const [record] = await listCleanupRecords(f.home)
      expect(record?.stopped).toBeDefined()
      expect(record!.owner).toBe(projectKeptFilesOwner(mms.threads.lifecycleStore.profileHome, projectId))
      expect(versions.length).toBeGreaterThanOrEqual(2)
      // Once nothing has changed in it for an hour, Storage finishes it.
      const items = await (mms.storageCleanup as unknown as { stoppedCleanupItems(now: number): Promise<Array<{ label: string; outcome: string }>> }).stoppedCleanupItems(Date.now() + 2 * 60 * 60_000)
      expect(items).toMatchObject([{ label: `threads/${basename(worktreePath)}`, outcome: 'removed' }])
      expect(existsSync(record!.deletingPath)).toBe(false)
      expect(await listCleanupRecords(f.home)).toEqual([])
      expect(git(f.repo, 'worktree', 'list', '--porcelain')).not.toContain(worktreePath)
      collectGarbage()
      // Every version written meanwhile is in a copy the project owns, byte for byte: one the stopped cleanup kept, or
      // the one Storage kept before it finished.
      const owned = git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/mousse/preserved/').split('\n').filter(Boolean)
      expect(owned.every((ref) => threadPreservedIndex(record!.owner).owns(ref))).toBe(true)
      versions.forEach((bytes, at) => {
        const name = `late-${at + 1}.txt`
        const copy = owned.find((ref) => { try { git(f.repo, 'cat-file', '-e', `${ref}:${name}`); return true } catch { return false } })!
        expect(copy).toBeDefined()
        const restored = join(f.root, `restored-${name}`)
        writeFileSync(restored, execFileSync('git', ['cat-file', 'blob', `${copy}:${name}`], { cwd: f.repo }))
        expect(readFileSync(restored)).toEqual(bytes)
      })
      expect(marked()).toEqual([])
      guard.assertNoRemoveOfExisting()
    } finally { guard.restore() }
  }, 180_000)

  it('refuses, and leaves nothing, when a filter driver is configured for the repository itself', async () => {
    git(f.repo, 'config', 'filter.evil.smudge', 'sh tools/smudge.sh')
    const threadsBefore = mms.threads.listAllThreads().length
    await expect(service.startThread({ projectId, reference: '7', allowWorktreeConfig: true }, START)).rejects.toMatchObject({
      code: 'pull_request_workspace_failed',
      message: expect.stringContaining('Safe checkout refuses configured external clean, smudge or process filters.')
    })
    expect(mms.threads.listAllThreads()).toHaveLength(threadsBefore)
    expect(marked()).toEqual([])
    // Refused before the repository's configuration was changed.
    expect(() => git(f.repo, 'config', '--local', '--get', 'extensions.worktreeConfig')).toThrow()
  }, 60_000)
})
