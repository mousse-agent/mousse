import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileService } from '../../src/mms/files/FileService'
import type { ChatMode } from '../../src/shared/types'
import * as gitProcess from '../../src/mms/git/runGitProcess'
import { readProcessEntries } from '../../src/mms/git/stoppedGitTree'
import { trustRepositoryPrograms } from '../../src/mms/git/repoPrograms'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease, waitAcquireExecutionLease } from '../../src/mms/queue/ThreadExecutionLease'
import { ThreadRuntimeManager } from '../../src/mms/runtime/ThreadRuntimeManager'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { clearUnindexedCheckoutFiles } from '../../src/mms/workspace/checkoutProcess'
import { ThreadWorkspaceManager } from '../../src/mms/workspace/ThreadWorkspaceManager'
import { ThreadJournal } from '../../src/mms/data/ThreadJournal'
import * as folderMove from '../../src/mms/lifecycle/renameFolder'
import * as verifiedDelete from '../../src/mms/lifecycle/verifiedDelete'
import * as workspaceResolver from '../../src/mms/workspace/WorkspaceResolver'
import { PREPARED_WORKTREE_MAX_AGE_MS, releasePreparedWorkspace, settledPreparation } from '../../src/mms/workspace/workspacePreparation'
import { filesInTheWay } from '../../src/shared/setupFailure'
import { crashChild } from '../support/build'
import * as checkout from '../../src/mms/worktree/worktreeCheckout'
import { defaultThreadWorktreePath } from '../../src/mms/worktree/worktreeLayout'
import { PI, phase6Daemon, piAdapter, waitFor, type Phase6Daemon } from './phase6Fixture'

/** The checkout child as an ES module with its packages from the installation: Git starts through `gitSpawn`, which reads `import.meta.url`. */
const CHECKOUT_CHILD_BUILD = {
  format: 'esm' as const, packages: 'external' as const, banner: {
    js: 'import { createRequire as fixtureRequire } from "node:module"; const require = fixtureRequire(import.meta.url); const __dirname = import.meta.dirname; const __filename = import.meta.filename;'
  }
}

/** For a filter that waits for the test: `endWithTest()` ends it once this process is gone, however the run was stopped. */
const END_WITH_TEST = `const endWithTest = () => { try { process.kill(${process.pid}, 0) } catch { process.exit(1) } }`

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

describe('the first turn in a new worktree', () => {
  let home: string | undefined
  let daemon: Phase6Daemon | undefined
  let unblock: (() => void) | undefined
  let releaseStalled: (() => void) | undefined
  let pty: PtyManager | undefined
  const pending: Promise<unknown>[] = []

  afterEach(async () => {
    unblock?.()
    unblock = undefined
    releaseStalled?.()
    releaseStalled = undefined
    await Promise.allSettled(pending.splice(0))
    await pty?.shutdown()
    pty = undefined
    await daemon?.shutdown()
    daemon = undefined
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    home = undefined
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  }, 90_000)

  function world() {
    const root = home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-prepared-')))
    vi.stubEnv('MOUSSE_HOME', root)
    vi.stubEnv('MOUSSE_CHECKOUTS_PER_DISK', '1')
    const repo = join(root, 'project')
    mkdirSync(repo)
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.email', 'test@example.test')
    git(repo, 'config', 'user.name', 'Test')
    for (const dir of ['keep', 'omit']) {
      mkdirSync(join(repo, dir))
      writeFileSync(join(repo, dir, 'tracked.txt'), dir)
    }
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'base')
    const pi = piAdapter(() => 'Done')
    const d = daemon = phase6Daemon(root, [pi])
    const project = d.projects.openProject(repo)
    pty = new PtyManager()
    const ctx: HandlerContext = {
      mms: {
        threads: d.store, projects: d.projects, orchestrator: d.orch, settings: { get: () => d.settings },
        fileService: new FileService(), ptyManager: pty, threadRuntimes: new ThreadRuntimeManager(),
        lineEditStats: { record: () => undefined },
        // A model here is stored as it is sent.
        providerInstances: { overrideFor: (model: unknown) => model }
      } as HandlerContext['mms'],
      connection: { id: 'window', clientType: 'gui' } as HandlerContext['connection'],
      globalSequence: () => 0
    }
    const thread = (worktreeEnabled = true) => {
      const made = d.store.createThread('New thread', project.id, repo, { worktreeEnabled })
      d.orch.setThreadModelOverride(made.id, PI)
      const directory = d.store.getThreadDir(made.id)
      return { id: made.id, directory, manager: new ThreadWorkspaceManager(directory) }
    }
    const focus = (threadId: string, focused = true) => dispatchMethod(ctx, 'threads.focus', { threadId, focused })
    const toggle = (threadId: string, enabled: boolean, picked = false) => dispatchMethod(ctx, 'threads.setWorktreeEnabled', { threadId, enabled, picked })
    const send = (threadId: string, mode: ChatMode = 'agent', clientRequestId = threadId) => d.orch.send({ content: 'Read the tracked file', mode }, false, { threadId, clientRequestId, awaitMode: 'ack' })
    const call = (method: string, params: Record<string, unknown>) => dispatchMethod(ctx, method, params)
    /** The same window after a restart, on the profile's next service. */
    const callAfterRestart = (next: Phase6Daemon, method: string, params: Record<string, unknown>) =>
      dispatchMethod({ ...ctx, mms: { ...ctx.mms, threads: next.store, projects: next.projects, orchestrator: next.orch } as HandlerContext['mms'] }, method, params)
    return { d, git, repo, thread, pi, focus, toggle, send, call, callAfterRestart }
  }

  /**
   * A trusted smudge filter on every file. Git writes .gitattributes and .gitignore through it first. Its first run for
   * keep/tracked.txt starts a child and both wait until `proceed` exists, so Git holds the worktree's index.lock
   * meanwhile. The child ends only when it is killed. Every other run passes the file through at once. The end of the test lets them go, also when it failed, and
   * they end by themselves once this process is gone. `holdOutput`: also a process that a Stop does not reach, which holds
   * Git's output open until `letGo`, so that the stopped Git is not cleaned up after before.
   */
  function stallingCheckout(w: ReturnType<typeof world>, holdOutput = false) {
    const started = join(home!, 'stalled-checkout-pids')
    const proceed = join(home!, 'release-stalled-checkout')
    const filter = join(home!, 'stalled-checkout.cjs')
    const letGo = join(home!, 'release-output')
    releaseStalled = () => { writeFileSync(proceed, ''); writeFileSync(letGo, '') }
    writeFileSync(filter, [
      'const fs = require("node:fs")',
      'const { spawn } = require("node:child_process")',
      'const [started, proceed, path, parent] = process.argv.slice(2)',
      END_WITH_TEST,
      `const holder = ${JSON.stringify(`${END_WITH_TEST}; setInterval(() => { endWithTest(); if (require("node:fs").existsSync(${JSON.stringify(letGo)})) process.exit() }, 15)`)}`,
      'const wait = (finish) => { const timer = setInterval(() => { endWithTest(); if (fs.existsSync(proceed)) { clearInterval(timer); finish() } }, 15) }',
      'if (parent) {',
      '  process.on("SIGTERM", () => {})',
      '  fs.writeFileSync(started, JSON.stringify([Number(parent), process.pid]))',
      '  wait(() => {})',
      '} else {',
      '  const bytes = fs.readFileSync(0)',
      '  if (path !== "keep/tracked.txt" || fs.existsSync(started)) process.stdout.write(bytes)',
      '  else {',
      ...holdOutput ? ['    spawn(process.execPath, ["-e", holder], { detached: true, stdio: ["ignore", "ignore", "inherit"] }).unref()'] : [],
      '    spawn(process.execPath, [__filename, started, proceed, path, String(process.pid)], { stdio: "ignore" }).unref()',
      '    wait(() => process.stdout.write(bytes))',
      '  }',
      '}'
    ].join('\n'))
    writeFileSync(join(w.repo, '.gitattributes'), '* filter=stall\n')
    w.git(w.repo, 'add', '.gitattributes')
    w.git(w.repo, 'commit', '-qm', 'attributes')
    const quote = (path: string) => '"' + path.replaceAll('\\', '/') + '"'
    w.git(w.repo, 'config', 'filter.stall.smudge', [process.execPath, filter, started, proceed].map(quote).join(' ') + ' %f')
    expect(trustRepositoryPrograms(w.repo)?.filters['filter.stall.smudge']).toBeTruthy()
    let pids: number[] | undefined
    return {
      proceed,
      letGo: () => { writeFileSync(letGo, '') },
      /** Waits for the filter and its child to start. */
      async running() {
        await waitFor(() => {
          try { pids = JSON.parse(readFileSync(started, 'utf8')) as number[]; return true } catch { return false }
        }, 'the checkout filter and its child to start', 30_000)
      },
      /** Git leads the group its filter runs in. */
      async git() {
        return (await readProcessEntries())!.find((entry) => entry.pid === pids![0])!.pgid!
      },
      /** The filter's processes still running. */
      async live() {
        const entries = await readProcessEntries()
        expect(entries).toBeDefined()
        return entries!.filter((entry) => pids!.includes(entry.pid) && !entry.zombie).map((entry) => entry.pid)
      }
    }
  }

  /** Whether the disk slot is free now: a slot user of the same disk starts within a few seconds. */
  async function diskSlotFree(path: string): Promise<boolean> {
    const used = checkout.withCheckoutSlot(path, async () => true)
    pending.push(used)
    return await Promise.race([used, new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 5_000) })])
  }

  /** Whether nothing holds the thread's lease. */
  function leaseFree(directory: string): boolean {
    const lease = tryAcquireExecutionLease(directory, { source: 'test after Stop' })
    if (lease) releaseExecutionLeaseHandle(lease)
    return Boolean(lease)
  }

  it.each(['focus', 'toggle'] as const)('starts on %s and claims the same checkout at Send', async (trigger) => {
    const w = world()
    const draft = w.thread(trigger === 'focus')
    const writing = gate()
    const finish = gate()
    const note = gate()
    unblock = () => { finish.open(); note.open() }
    vi.spyOn(workspaceResolver, 'uncommittedLeftBehindNote').mockImplementation(async () => {
      await note.wait
      return 'The project has pending changes.'
    })
    const populate = checkout.populateWorktree
    vi.spyOn(checkout, 'populateWorktree').mockImplementation(async (input) => {
      writing.open()
      await finish.wait
      await populate(input)
    })
    if (trigger === 'focus') await w.focus(draft.id)
    else await w.toggle(draft.id, true)
    pending.push(settledPreparation(draft.directory))
    await writing.wait
    const prepared = draft.manager.load()!
    expect(prepared.lifecycle).toBe('provisioning')
    expect(prepared.prepared).toBeDefined()

    const sent = await w.send(draft.id)
    expect(sent.runId).toBeTruthy()
    expect(w.pi.turns).toHaveLength(0)
    finish.open()
    await waitFor(() => w.pi.turns.length === 1, 'the first prompt to reach the provider', 50_000)
    expect(w.pi.turns[0]).toMatchObject({ threadId: draft.id, cwd: prepared.worktreePath })
    expect(draft.manager.load()).toMatchObject({ lifecycle: 'ready', worktreePath: prepared.worktreePath, branch: prepared.branch })
    expect(draft.manager.load()?.prepared).toBeUndefined()
    expect(readFileSync(join(prepared.worktreePath, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
  }, 90_000)

  it('keeps an open or busy draft and expires it after the windows and writers let go', async () => {
    const w = world()
    const draft = w.thread()
    await w.focus(draft.id)
    await settledPreparation(draft.directory)
    const prepared = draft.manager.load()!
    const now = Date.now() + PREPARED_WORKTREE_MAX_AGE_MS + 1_000
    await w.d.orch.sweepAbandonedPreparedWorkspaces(now)
    expect(existsSync(prepared.worktreePath)).toBe(true)
    await w.focus(draft.id, false)
    const writer = tryAcquireExecutionLease(draft.directory, { source: 'test writer' })!
    try {
      expect(await releasePreparedWorkspace(draft.directory)).toBe('busy')
      expect(existsSync(prepared.worktreePath)).toBe(true)
    } finally {
      releaseExecutionLeaseHandle(writer)
    }
    await w.d.orch.sweepAbandonedPreparedWorkspaces(now)
    expect(draft.manager.load()).toBeUndefined()
    expect(existsSync(prepared.worktreePath)).toBe(false)
    expect(w.git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + prepared.branch, prepared.retainedRef)).toBe('')
  }, 90_000)

  it('preserves files written into a draft before it is abandoned', async () => {
    const w = world()
    const draft = w.thread()
    await w.focus(draft.id)
    await settledPreparation(draft.directory)
    const prepared = draft.manager.load()!
    const ignored = join(prepared.worktreePath, 'ignored.txt')
    writeFileSync(ignored, 'my data')
    expect(await releasePreparedWorkspace(draft.directory)).toBe('kept')
    expect(readFileSync(ignored, 'utf8')).toBe('my data')
    expect(draft.manager.load()?.prepared).toBeDefined()
  }, 90_000)

  it('retries a legacy failed provision when the path and registration are absent', async () => {
    const w = world()
    const draft = w.thread()
    const interrupted = vi.spyOn(checkout, 'registerWorktree').mockRejectedValueOnce(new Error('worktree add failed'))
    await expect(draft.manager.provision(draft.id, 'main', w.repo)).rejects.toThrow('worktree add failed')
    interrupted.mockRestore()
    const failed = draft.manager.load()!
    expect(failed.lifecycle).toBe('provisioning')
    expect(existsSync(failed.worktreePath)).toBe(false)
    rmSync(join(draft.directory, 'workspace-checkout.json'))
    await w.send(draft.id)
    await waitFor(() => w.pi.turns.length === 1, 'the prompt to reach the retried checkout', 50_000)
    expect(w.pi.turns[0]?.cwd).toBe(draft.manager.load()?.worktreePath)
    expect(readFileSync(join(w.pi.turns[0]!.cwd, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
  }, 90_000)

  it('can send from the project folder after a draft checkout path is occupied', async () => {
    const w = world()
    const draft = w.thread()
    const { repositoryId } = await draft.manager.resolveRepositoryAsync(w.repo)
    const occupied = defaultThreadWorktreePath(home!, repositoryId, draft.id, 'main')
    mkdirSync(join(occupied, '..'), { recursive: true })
    writeFileSync(occupied, 'user file')
    await w.focus(draft.id)
    await settledPreparation(draft.directory)
    await w.toggle(draft.id, false, true)
    await w.send(draft.id)
    await waitFor(() => w.pi.turns.length === 1, 'the prompt to reach the project folder', 50_000)
    expect(w.pi.turns[0]?.cwd).toBe(w.repo)
    expect(readFileSync(occupied, 'utf8')).toBe('user file')
  }, 90_000)

  it('keeps a project file’s editor binding when the checkout is prepared and claimed', async () => {
    const w = world()
    const draft = w.thread()
    const request = { threadId: draft.id, path: 'keep/tracked.txt' }
    const opened = await w.call('files.read', request) as { folder: string; revision: string }
    expect(opened.folder).toBe(w.repo)
    await w.focus(draft.id)
    await settledPreparation(draft.directory)
    const prepared = draft.manager.load()!
    expect(await w.call('files.root', { threadId: draft.id })).toEqual({ root: w.repo })
    const { revision } = await w.call('files.save', { ...request, folder: opened.folder, revision: opened.revision, content: 'before claim' }) as { revision: string }
    expect(readFileSync(join(w.repo, request.path), 'utf8')).toBe('before claim')
    expect(readFileSync(join(prepared.worktreePath, request.path), 'utf8')).toBe('keep')
    await w.send(draft.id)
    await waitFor(() => w.pi.turns.length === 1, 'the prepared worktree to be claimed', 50_000)
    await expect(w.call('files.save', { ...request, folder: opened.folder, revision, content: 'after claim' }))
      .rejects.toMatchObject({ code: 'file_folder_changed' })
    expect(readFileSync(join(prepared.worktreePath, request.path), 'utf8')).toBe('keep')
    expect(readFileSync(join(w.repo, request.path), 'utf8')).toBe('before claim')
  }, 90_000)

  it('shows the worktree’s files while a turn records its end, refuses while the worktree cannot be used, and shows the project’s only when it was emptied', async () => {
    const w = world()
    const draft = w.thread()
    await w.focus(draft.id)
    await settledPreparation(draft.directory)
    await w.send(draft.id)
    await waitFor(() => w.pi.turns.length === 1 && !new ThreadJournal(draft.directory).unsettled().length && leaseFree(draft.directory), 'the turn to end', 50_000)
    const { worktreePath } = draft.manager.load()!
    const shown = () => w.call('files.root', { threadId: draft.id }).then((value) => (value as { root: string }).root, (error: { code: string }) => error.code)
    expect(await shown()).toBe(worktreePath)

    // As at the end of every turn: the record is written under the thread's lease.
    const journal = new ThreadJournal(draft.directory)
    const lease = tryAcquireExecutionLease(draft.directory, { source: 'test' })!
    journal.append({ operationId: 'end', operationType: 'action-checkpoint', state: 'prepared' })
    expect(await shown()).toBe(worktreePath)
    // A crash there leaves it, with nobody finishing it.
    releaseExecutionLeaseHandle(lease)
    expect(await shown()).toBe('workspace_not_ready')
    journal.append({ operationId: 'end', operationType: 'action-checkpoint', state: 'completed' })
    expect(await shown()).toBe(worktreePath)

    // Git cannot read the worktree for a moment.
    const head = w.git(worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'HEAD')
    renameSync(head, head + '.away')
    expect(await shown()).toBe('workspace_not_ready')
    renameSync(head + '.away', head)
    expect(await shown()).toBe(worktreePath)

    // Emptied by someone else, it is stood in for. Removed, it is brought back.
    rmSync(join(worktreePath, '.git'))
    expect(await shown()).toBe(w.repo)
    rmSync(worktreePath, { recursive: true })
    expect(await shown()).toBe(worktreePath)
  }, 90_000)

  it.each([
    { enabled: false, blocked: false },
    { enabled: true, blocked: false },
    { enabled: true, blocked: true }
  ])('uses the latest choice after rename ($enabled, cleanup blocked: $blocked)', async ({ enabled, blocked }) => {
    const w = world()
    const draft = w.thread()
    await w.focus(draft.id)
    await settledPreparation(draft.directory)
    const prepared = draft.manager.load()!
    const deleting = gate()
    const finish = gate()
    let deletingPath: string | undefined
    unblock = finish.open
    const rename = folderMove.renameFolderAsync
    if (blocked) vi.spyOn(verifiedDelete, 'deleteVerifiedAsync').mockResolvedValueOnce({ kept: 'Files are in use', readOnly: true })
    const hold = vi.spyOn(folderMove, 'renameFolderAsync').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (from === prepared.worktreePath) {
        deletingPath = to
        expect(existsSync(to)).toBe(true)
        deleting.open()
        await finish.wait
      }
    })
    const off = w.toggle(draft.id, false, true)
    pending.push(off)
    await deleting.wait
    const sendChoice = w.toggle(draft.id, enabled, true)
    pending.push(sendChoice)
    finish.open()
    await sendChoice
    await off
    hold.mockRestore()
    expect(deletingPath && existsSync(deletingPath)).toBe(blocked)
    expect(draft.manager.load()?.branch).not.toBe(prepared.branch)
    await w.send(draft.id)
    await waitFor(() => w.pi.turns.length === 1, 'the prompt to reach the selected checkout', 50_000)
    expect(w.d.store.getThread(draft.id)?.worktreeEnabled).toBe(enabled)
    const cwd = w.pi.turns[0]?.cwd
    expect(cwd).toBe(enabled ? draft.manager.load()?.worktreePath : w.repo)
    if (enabled) {
      expect(cwd).not.toContain('.deleting-')
      expect(readFileSync(join(cwd!, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
      expect(draft.manager.load()?.branch).not.toBe(prepared.branch)
    }
    if (blocked) expect(readFileSync(join(deletingPath!, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
    else expect(w.git(w.repo, 'worktree', 'list', '--porcelain')).not.toContain(prepared.branch)
  }, 90_000)

  it.each(['disk wait', 'Git invocation'] as const)('ignores a filter added at the %s when writing an untrusted checkout', async (stage) => {
    const w = world()
    const draft = w.thread()
    const global = join(home!, 'gitconfig')
    vi.stubEnv('GIT_CONFIG_GLOBAL', global)
    writeFileSync(global, '')
    writeFileSync(join(w.repo, '.gitattributes'), '*.txt filter=Late\n')
    w.git(w.repo, 'add', '.gitattributes')
    w.git(w.repo, 'commit', '-qm', 'attributes')
    w.git(w.repo, 'config', 'extensions.worktreeConfig', 'true')
    if (stage === 'Git invocation') {
      const patterns = join(home!, 'untrusted-patterns')
      writeFileSync(patterns, 'keep\n')
      w.git(w.repo, 'config', 'mousse.sparseCheckout', patterns)
    }
    const holding = gate()
    const held = gate()
    const addFilter = () => {
      w.git(w.repo, 'config', '--global', 'filter.Late.smudge', 'sed s/keep/FILTER-RAN/')
      w.git(w.repo, 'config', '--global', 'filter.Late.required', 'true')
    }
    if (stage === 'Git invocation') {
      const run = gitProcess.runGitProcess
      vi.spyOn(gitProcess, 'runGitProcess').mockImplementation((args, options) => {
        if (args.includes('checkout') && args.at(-1) === 'HEAD') addFilter()
        return run(args, options)
      })
    }
    unblock = holding.open
    const slot = checkout.withCheckoutSlot(w.repo, async () => { held.open(); await holding.wait })
    pending.push(slot)
    await held.wait
    const made = draft.manager.provision(draft.id, 'main', w.repo, undefined, undefined, undefined, { untrusted: true })
    pending.push(made)
    await waitFor(() => {
      const path = draft.manager.load()?.worktreePath
      return Boolean(path && existsSync(join(path, '.git')))
    }, 'the untrusted worktree to register behind the slot')
    if (stage === 'disk wait') addFilter()
    holding.open()
    const worktree = await made
    expect(readFileSync(join(worktree.worktreePath, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
    if (stage === 'Git invocation') expect(existsSync(join(worktree.worktreePath, 'omit'))).toBe(false)
    expect(w.git(worktree.worktreePath, 'config', '--worktree', '--get', 'filter.Late.smudge')).toBe('')
    expect(w.git(worktree.worktreePath, 'config', '--worktree', '--get', 'filter.Late.required')).toBe('false')
  }, 90_000)

  it.each(['project subdirectory', 'linked source checkout', 'worktree sparse config', 'effective attributes file'])('invalidates a prepared claim after changing the %s', async (change) => {
    const w = world()
    const draft = w.thread()
    const attrs = join(home!, 'attributes')
    writeFileSync(attrs, '# baseline\n')
    w.git(w.repo, 'config', 'core.attributesFile', attrs)
    w.git(w.repo, 'config', 'extensions.worktreeConfig', 'true')
    await w.focus(draft.id)
    await settledPreparation(draft.directory)
    const prepared = draft.manager.load()!
    let project = w.repo
    if (change === 'project subdirectory') project = join(w.repo, 'keep')
    if (change === 'linked source checkout') {
      project = join(home!, 'other-checkout')
      w.git(w.repo, 'worktree', 'add', '--detach', project, 'HEAD')
    }
    if (change === 'worktree sparse config') w.git(prepared.worktreePath, 'sparse-checkout', 'set', 'omit')
    if (change === 'effective attributes file') writeFileSync(attrs, '# different\n')
    const lease = tryAcquireExecutionLease(draft.directory, { source: 'test claim' })!
    try {
      await expect(draft.manager.claimPrepared(project, 'main', lease)).resolves.toBeUndefined()
    } finally {
      releaseExecutionLeaseHandle(lease)
    }
    expect(draft.manager.load()).toBeUndefined()
  }, 90_000)

  it('drains a queued preparation on profile shutdown while another checkout still holds the disk slot', async () => {
    const w = world()
    const draft = w.thread()
    const release = gate()
    const held = gate()
    unblock = release.open
    pending.push(checkout.withCheckoutSlot(w.repo, async () => { held.open(); await release.wait }))
    await held.wait
    await w.focus(draft.id)
    await waitFor(() => {
      const fence = join(draft.directory, 'workspace-checkout.json')
      return existsSync(fence) && Boolean(JSON.parse(readFileSync(fence, 'utf8')).registration)
    }, 'the background worktree to register')
    const stopped = draft.manager.load()!
    await w.d.orch.shutdown(10_000)
    expect(draft.manager.load()?.lifecycle).toBe('provisioning')
    expect(existsSync(join(stopped.worktreePath, 'keep', 'tracked.txt'))).toBe(false)
    release.open()
  }, 90_000)

  it('shares the materialization cap across processes and removes an aborted waiter while the slot is held', async () => {
    const w = world()
    const draft = w.thread()
    await checkout.withCheckoutSlot(w.repo, async () => undefined)
    const program = await crashChild('tests/run/checkoutChild.ts', CHECKOUT_CHILD_BUILD)
    const ready = join(home!, 'slot-ready')
    const proceed = join(home!, 'slot-proceed')
    const child = spawn(process.execPath, [program, 'slot', w.repo, ready, proceed], { env: process.env, windowsHide: true, stdio: 'ignore' })
    const exited = once(child, 'exit')
    pending.push(exited)
    unblock = () => { writeFileSync(proceed, '') }
    await waitFor(() => existsSync(ready) || child.exitCode !== null, 'the other process to hold the checkout slot', 30_000)
    expect(child.exitCode).toBeNull()

    const registered = join(home!, 'waiting-worktree')
    await checkout.registerWorktree({ cwd: w.repo, add: ['--detach', registered, 'HEAD'] })
    const abort = new AbortController()
    const queued = checkout.populateWorktree({ worktreePath: registered, plan: { settings: [] }, signal: abort.signal })
    const stopped = expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    // This existing slot must prevent the real checkout from acquiring a writer, even in a different process.
    await expect(Promise.race([
      queued.then(() => 'wrote'),
      new Promise((resolve) => { setTimeout(() => resolve('waiting'), 100) })
    ])).resolves.toBe('waiting')
    abort.abort()
    await stopped
    expect(existsSync(join(registered, 'keep', 'tracked.txt'))).toBe(false)

    writeFileSync(proceed, '')
    await exited
    const made = await draft.manager.provision(draft.id, 'main', w.repo)
    expect(readFileSync(join(made.worktreePath, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
  }, 90_000)

  it('stops a live checkout and its descendants before the disk slot and thread lease are reused', async () => {
    const w = world()
    const draft = w.thread()
    const stall = stallingCheckout(w)
    const { proceed, live } = stall

    const abort = new AbortController()
    unblock = () => { writeFileSync(proceed, ''); abort.abort() }
    const active = draft.manager.provision(draft.id, 'main', w.repo, abort.signal)
    const stopped = active.then(() => 'completed', (error: Error) => error.name)
    pending.push(stopped)
    await stall.running()
    expect(await live()).toHaveLength(2)
    expect(tryAcquireExecutionLease(draft.directory, { source: 'test while checkout is active' })).toBeNull()

    const waiting = join(home!, 'waiting-after-stop')
    await checkout.registerWorktree({ cwd: w.repo, add: ['--detach', waiting, 'HEAD'] })
    const next = checkout.populateWorktree({
      worktreePath: waiting, plan: { settings: [] },
      beforeCheckout: async () => { expect(await live()).toEqual([]) }
    })
    const nextLease = waitAcquireExecutionLease(draft.directory, { source: 'test after checkout stops', waitMs: 2_000 })
      .then(async (lease) => {
        try { expect(await live()).toEqual([]) } finally { releaseExecutionLeaseHandle(lease) }
      })
    pending.push(next, nextLease)
    abort.abort()
    await Promise.all([expect(stopped).resolves.toBe('AbortError'), next, nextLease])
    expect(readFileSync(join(waiting, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
    expect(existsSync(proceed)).toBe(false)
  }, 35_000)

  it('lets the next Send finish a checkout that Stop ended while Git held the index lock', async () => {
    const w = world()
    const thread = w.thread()
    const stall = stallingCheckout(w)
    unblock = () => { writeFileSync(stall.proceed, '') }
    await w.send(thread.id)
    await stall.running()
    expect(await stall.live()).toHaveLength(2)
    const stopped = thread.manager.load()!
    const lock = join(w.git(stopped.worktreePath, 'rev-parse', '--absolute-git-dir'), 'index.lock')
    expect(existsSync(lock)).toBe(true)
    // Git wrote these before the stalled file. They stay untracked, because Git never wrote the index.
    expect(readFileSync(join(stopped.worktreePath, '.gitattributes'), 'utf8')).toContain('filter=stall')
    expect(readFileSync(join(stopped.worktreePath, '.gitignore'), 'utf8')).toBe('ignored.txt\n')

    await w.d.orch.stopThread(thread.id, 'user')
    await waitFor(() => leaseFree(thread.directory), 'the stopped turn to let go of the thread', 30_000)
    expect(await stall.live()).toEqual([])
    expect(await diskSlotFree(w.repo)).toBe(true)
    expect(existsSync(lock)).toBe(false)
    expect(thread.manager.load()?.lifecycle).toBe('provisioning')
    expect(w.pi.turns).toHaveLength(0)

    await w.send(thread.id, 'agent', 'retry')
    await waitFor(() => w.pi.turns.length === 1, 'the retried prompt to reach the provider', 50_000)
    expect(w.pi.turns[0]).toMatchObject({ threadId: thread.id, cwd: stopped.worktreePath })
    expect(thread.manager.load()).toMatchObject({ lifecycle: 'ready', branch: stopped.branch })
    expect(readFileSync(join(stopped.worktreePath, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
    expect(w.git(stopped.worktreePath, 'status', '--porcelain')).toBe('')
    expect(existsSync(stall.proceed)).toBe(false)
  }, 90_000)

  it('leaves the locks of other commands in a stopped checkout', async () => {
    const w = world()
    const draft = w.thread()
    const stall = stallingCheckout(w)
    const abort = new AbortController()
    unblock = () => { writeFileSync(stall.proceed, ''); abort.abort() }
    const stopped = draft.manager.provision(draft.id, 'main', w.repo, abort.signal).then(() => 'completed', (error: Error) => error.name)
    pending.push(stopped)
    await stall.running()
    const cwd = draft.manager.load()!.worktreePath
    const admin = w.git(cwd, 'rev-parse', '--absolute-git-dir')
    const [index, settings, trying] = [join(admin, 'index.lock'), join(admin, 'config.worktree.lock'), join(home!, 'trying')]
    writeFileSync(settings, 'theirs')
    // Takes the index lock as soon as the stopped Git lets go of it.
    const other = spawn(process.execPath, ['-e', [
      'const fs = require("node:fs")',
      END_WITH_TEST,
      'fs.writeFileSync(process.argv[2], "")',
      'for (let n = 0; ; n++) { if (n % 1000 === 0) endWithTest(); try { fs.writeFileSync(process.argv[1], "theirs", { flag: "wx" }); break } catch {} }'
    ].join('\n'), index, trying], { windowsHide: true, stdio: 'ignore' })
    const ended = once(other, 'exit')
    pending.push(ended)
    await waitFor(() => existsSync(trying), 'the other command to wait for the lock')
    abort.abort()
    expect(await stopped).toBe('AbortError')
    await ended
    expect([index, settings].map((lock) => existsSync(lock) && readFileSync(lock, 'utf8'))).toEqual(['theirs', 'theirs'])
  }, 60_000)

  it.skipIf(process.platform === 'win32').each([
    { lock: 'its own lock', replaced: false }, { lock: 'not a later one', replaced: true }
  ])('cleans up after a Git that had to be killed, also when Mousse ends meanwhile: $lock', async ({ replaced }) => {
    const w = world()
    await checkout.withCheckoutSlot(w.repo, async () => undefined)
    const stall = stallingCheckout(w, true)
    const [directory, stop] = [join(home!, 'killed-thread'), join(home!, 'stop')]
    mkdirSync(directory)
    unblock = () => { writeFileSync(stall.proceed, '') }
    const program = await crashChild('tests/run/checkoutChild.ts', CHECKOUT_CHILD_BUILD)
    const child = spawn(process.execPath, [program, 'provision', 'killed-thread', directory, w.repo, stop], { env: process.env, stdio: 'ignore' })
    const exited = once(child, 'exit')
    pending.push(exited)
    try {
      await stall.running()
      const manager = new ThreadWorkspaceManager(directory)
      const { worktreePath } = manager.load()!
      const admin = w.git(worktreePath, 'rev-parse', '--absolute-git-dir')
      const [lock, settings] = [join(admin, 'index.lock'), join(admin, 'config.worktree.lock')]
      writeFileSync(settings, 'theirs')
      // Git cannot end by itself. Its filter does, which shows that the Stop has reached them.
      const pid = await stall.git()
      process.kill(pid, 'SIGSTOP')
      writeFileSync(stop, '')
      while ((await stall.live()).length > 1) await delay(10)
      child.kill('SIGKILL')
      await exited
      while ((await readProcessEntries())!.some((entry) => entry.pid === pid && !entry.zombie)) await delay(10)
      expect(existsSync(lock)).toBe(true)
      if (replaced) { rmSync(lock); writeFileSync(lock, 'theirs') }
      stall.letGo()

      expect(await diskSlotFree(w.repo)).toBe(true)
      expect(await stall.live()).toEqual([])
      expect(readFileSync(settings, 'utf8')).toBe('theirs')
      expect(existsSync(lock) && readFileSync(lock, 'utf8')).toBe(replaced && 'theirs')
      if (replaced) return
      rmSync(settings)
      const lease = tryAcquireExecutionLease(directory, { source: 'test restart' })!
      try { expect(await manager.resumeInterruptedProvision(w.repo, lease)).toBe(true) } finally { releaseExecutionLeaseHandle(lease) }
      expect(w.git(worktreePath, 'status', '--porcelain')).toBe('')
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
  }, 60_000)

  /** What `work` gives while a checkout is held; 'waits' when it waits for that checkout. The time only bounds a failure. */
  const beforeCheckout = async <T>(work: Promise<T>): Promise<T | 'waits'> => {
    pending.push(work)
    return await Promise.race([work, new Promise<'waits'>((resolve) => { setTimeout(() => resolve('waits'), 3_000) })])
  }

  /** A preparation held once its worktree is registered and before its files are written, until `finish`. */
  function heldCheckout(fails = false) {
    const writing = gate()
    const finish = gate()
    unblock = finish.open
    const populate = checkout.populateWorktree
    vi.spyOn(checkout, 'populateWorktree').mockImplementationOnce(async (input) => {
      writing.open()
      await finish.wait
      input.signal?.throwIfAborted()
      if (fails) throw new Error('The disk went away')
      await populate(input)
    })
    return { writing: writing.wait, finish: finish.open }
  }

  /** `switched`, or the code a checkout choice was refused with. */
  const code = (choice: Promise<unknown>) => choice.then(() => 'switched', (error: { code?: string }) => error.code)

  const worktrees = (w: ReturnType<typeof world>) => w.git(w.repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length - 1

  it('takes the first message while its worktree is made, and Stop gives it back', async () => {
    const w = world()
    const draft = w.thread()
    const stall = stallingCheckout(w)
    unblock = () => { writeFileSync(stall.proceed, '') }
    await w.focus(draft.id)
    await stall.running()
    const prepared = draft.manager.load()!
    // What a window does with a new chat's first message: records the checkout it shows, then sends.
    expect(await beforeCheckout(w.toggle(draft.id, true, true))).toMatchObject({ thread: { worktreeEnabled: true } })
    const first = w.call('orchestrator.send', { threadId: draft.id, content: 'First', clientRequestId: 'first' }).then(() => 'ran', (error: { code?: string }) => error.code)
    pending.push(first)
    await waitFor(() => w.d.orch.getTurnState(draft.id).step?.what === 'worktree', 'the first message to wait for its worktree')
    expect((await w.d.orch.stopThread(draft.id, 'user')).ok).toBe(true)
    // The code a window gives the text back for, as for any message stopped before its turn started.
    expect(await first).toBe('thread_stopped')
    expect(await stall.live()).toEqual([])
    expect(w.pi.turns).toHaveLength(0)

    // The next message finishes the same worktree.
    writeFileSync(stall.proceed, '')
    await w.toggle(draft.id, true, true)
    await w.send(draft.id, 'agent', 'second')
    await waitFor(() => w.pi.turns.length === 1, 'the next message to reach the provider', 50_000)
    expect(w.pi.turns[0]?.cwd).toBe(prepared.worktreePath)
    expect(draft.manager.load()).toMatchObject({ lifecycle: 'ready', branch: prepared.branch })
    expect(w.git(prepared.worktreePath, 'status', '--porcelain')).toBe('')
    expect(worktrees(w)).toBe(1)
  }, 90_000)

  it('keeps two quick messages in order in one worktree, and refuses another checkout meanwhile', async () => {
    const w = world()
    const draft = w.thread()
    const held = heldCheckout()
    await w.focus(draft.id)
    await held.writing
    const prepared = draft.manager.load()!
    expect(await beforeCheckout(w.toggle(draft.id, true, true))).not.toBe('waits')
    for (const content of ['one', 'two']) await w.call('orchestrator.send', { threadId: draft.id, content, clientRequestId: content, await: 'ack' })
    const folder = w.toggle(draft.id, false, true).then(() => 'switched', (error: { code?: string }) => error.code)
    expect(await beforeCheckout(folder)).toBe('worktree_locked')
    // Chosen almost together: whoever chose the worktree has it, only the project folder is refused.
    const together = Promise.allSettled([false, true, false].map((enabled) => w.toggle(draft.id, enabled)))
    expect(await beforeCheckout(together)).toMatchObject([{ status: 'rejected' }, { status: 'fulfilled', value: { thread: { worktreeEnabled: true } } }, { status: 'rejected' }])
    held.finish()
    await waitFor(() => w.pi.turns.length === 2, 'both messages to reach the provider', 50_000)
    expect(w.pi.turns.map((turn) => [turn.prompt.includes('one') && !turn.prompt.includes('two'), turn.cwd])).toEqual([[true, prepared.worktreePath], [false, prepared.worktreePath]])
    expect(w.pi.turns[1]?.prompt).toContain('two')
    expect(worktrees(w)).toBe(1)
  }, 90_000)

  it('refuses the project folder to a switch that waited while a message arrived', async () => {
    const w = world()
    const draft = w.thread()
    const held = heldCheckout()
    await w.focus(draft.id)
    await held.writing
    const prepared = draft.manager.load()!
    const folder = code(w.toggle(draft.id, false, true))
    expect(await beforeCheckout(folder)).toBe('waits')
    // The send has arrived and still reads the thread, so nothing of it is recorded yet.
    const arrived = gate()
    const reading = gate()
    vi.spyOn(w.d.orch, 'ensureSessionLoaded').mockImplementationOnce(async () => { arrived.open(); await reading.wait })
    unblock = () => { held.finish(); reading.open() }
    const sent = w.call('orchestrator.send', { threadId: draft.id, content: 'First', clientRequestId: 'first', await: 'ack' })
    pending.push(sent)
    await arrived.wait
    held.finish()
    expect(await folder).toBe('worktree_locked')
    reading.open()
    await sent
    await waitFor(() => w.pi.turns.length === 1, 'the message to reach the provider', 50_000)
    expect(w.pi.turns[0]?.cwd).toBe(prepared.worktreePath)
  }, 90_000)

  it('switches to the project folder again once a send has failed', async () => {
    const w = world()
    const draft = w.thread()
    await expect(w.call('orchestrator.send', { threadId: draft.id, content: 'First', images: 'none' })).rejects.toThrow()
    vi.spyOn(w.d.orch, 'send').mockRejectedValueOnce(new Error('refused'))
    await expect(w.call('orchestrator.send', { threadId: draft.id, content: 'First' })).rejects.toThrow('refused')
    expect(await code(w.toggle(draft.id, false))).toBe('switched')
  }, 60_000)

  it('refuses the project folder while a stopped chat still holds a message, until it is removed', async () => {
    const w = world()
    const draft = w.thread()
    const held = heldCheckout()
    await w.focus(draft.id)
    await held.writing
    for (const content of ['one', 'two']) await w.call('orchestrator.send', { threadId: draft.id, content, clientRequestId: content, await: 'ack' })
    const stopped = w.d.orch.stopThread(draft.id, 'user')
    held.finish()
    expect((await stopped).ok).toBe(true)
    await waitFor(() => leaseFree(draft.directory), 'the stopped turn to let go of the thread', 30_000)
    const [two] = (await w.call('queue.list', { threadId: draft.id }) as { items: Array<{ id: string; content: string }> }).items
    expect(two?.content).toBe('two')
    expect(await code(w.toggle(draft.id, false, true))).toBe('worktree_locked')
    expect(w.d.store.getThread(draft.id)?.worktreeEnabled).toBe(true)
    await w.call('queue.remove', { threadId: draft.id, itemId: two!.id })
    expect(await code(w.toggle(draft.id, false, true))).toBe('switched')
    await w.send(draft.id, 'agent', 'three')
    await waitFor(() => w.pi.turns.length === 1, 'the next message to reach the provider', 50_000)
    expect(w.pi.turns[0]?.cwd).toBe(w.repo)
  }, 90_000)

  it('refuses the project folder after a restart while a message still waits', async () => {
    const w = world()
    const draft = w.thread()
    const held = heldCheckout()
    await w.focus(draft.id)
    await held.writing
    for (const content of ['one', 'two']) await w.call('orchestrator.send', { threadId: draft.id, content, clientRequestId: content, await: 'ack' })
    const down = w.d.shutdown()
    held.finish()
    await down
    const pi = piAdapter(() => 'Done')
    const next = daemon = phase6Daemon(home!, [pi], { pid: 2, orchestratorBoot: true })
    expect(await code(w.callAfterRestart(next, 'threads.setWorktreeEnabled', { threadId: draft.id, enabled: false, picked: true }))).toBe('worktree_locked')
    next.orch.recoverAndDrainPendingQueues()
    await waitFor(() => pi.turns.length === 2, 'both messages to reach the provider', 50_000)
    expect(new Set(pi.turns.map((turn) => turn.cwd))).toEqual(new Set([draft.manager.load()?.worktreePath]))
  }, 90_000)

  it.each(['the preparation fails', 'Mousse restarts before the message', 'Mousse restarts after the message'] as const)('never runs in the project folder once a worktree is chosen, when %s', async (event) => {
    const w = world()
    // The profile's own default is the project folder, so only the recorded choice says otherwise.
    w.d.settings.runs.newThreadWorktree = false
    const draft = w.thread()
    const held = heldCheckout(event === 'the preparation fails')
    await w.focus(draft.id)
    await held.writing
    expect(await beforeCheckout(w.toggle(draft.id, true, true))).not.toBe('waits')
    let pi = w.pi
    if (event !== 'Mousse restarts before the message') await w.send(draft.id)
    if (event === 'the preparation fails') held.finish()
    else {
      const down = w.d.shutdown()
      held.finish()
      await down
      pi = piAdapter(() => 'Done')
      const next = daemon = phase6Daemon(home!, [pi], { pid: 2, orchestratorBoot: true, runs: { newThreadWorktree: false } })
      expect(next.store.getThread(draft.id)?.worktreeEnabled).toBe(true)
      next.orch.recoverAndDrainPendingQueues()
      if (event === 'Mousse restarts before the message') await next.orch.send({ content: 'Read the tracked file', mode: 'agent' }, false, { threadId: draft.id, clientRequestId: 'later', awaitMode: 'ack' })
    }
    await waitFor(() => pi.turns.length === 1, 'the message to reach the provider', 50_000)
    expect(w.pi.turns.length + (pi === w.pi ? 0 : pi.turns.length)).toBe(1)
    const cwd = pi.turns[0]!.cwd!
    expect(cwd).toBe(draft.manager.load()?.worktreePath)
    expect(cwd).not.toBe(w.repo)
    expect(readFileSync(join(cwd, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
  }, 90_000)

  it.each([
    { send: 'the window sends it', worktree: 'being made as it is typed', bound: true, prepared: true },
    { send: 'the window sends it', worktree: 'made by its own turn', bound: true, prepared: false },
    { send: 'an agent or the CLI sends it', worktree: 'made by its own turn', bound: false, prepared: false }
  ])('a first message runs once after a restart cuts off its worktree: $send, $worktree', async ({ bound, prepared }) => {
    const w = world()
    const draft = w.thread()
    const held = heldCheckout()
    if (prepared) {
      await w.focus(draft.id)
      await held.writing
    }
    const image = { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', mimeType: 'image/png', name: 'plan.png' }
    // A window binds a chat's first message to the model and mode its composer shows.
    await w.call('orchestrator.send', {
      threadId: draft.id, content: 'Read the tracked file', images: [image], clientRequestId: 'first', await: 'ack',
      ...(bound ? { expect: { model: PI, permissionMode: w.d.settings.permissions.defaultMode } } : {})
    })
    await held.writing
    const down = w.d.shutdown()
    held.finish()
    await down
    expect(w.pi.turns).toHaveLength(0)
    const ran: Array<{ model: string; images: unknown }> = []
    const pi = piAdapter((input) => { ran.push({ model: input.model, images: input.images?.map(({ data }) => data) }); return 'Done' })
    const next = daemon = phase6Daemon(home!, [pi], { pid: 2, orchestratorBoot: true })
    next.orch.setThreadModelOverride(draft.id, { ...PI, model: 'gpt-picked-later' })
    next.orch.recoverAndDrainPendingQueues()
    await waitFor(() => pi.turns.length === 1, 'the message to reach the provider', 50_000)
    await waitFor(() => next.engine.listRuns(draft.id).every((run) => run.status === 'completed'), 'its turn to end', 50_000)
    expect(ran).toEqual([{ model: bound ? PI.model : 'gpt-picked-later', images: [image.data] }])
    expect(pi.turns[0]!.cwd).toBe(draft.manager.load()?.worktreePath)
    expect(next.orch.getMessages(draft.id).filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['Read the tracked file'])
  }, 90_000)

  it('waits for the worktree only to switch to the project folder, and not when that is taken back', async () => {
    const w = world()
    const draft = w.thread()
    const held = heldCheckout()
    await w.focus(draft.id)
    await held.writing
    const prepared = draft.manager.load()!
    const folder = w.toggle(draft.id, false)
    pending.push(folder)
    expect(await beforeCheckout(w.toggle(draft.id, true))).toMatchObject({ thread: { worktreeEnabled: true } })
    await folder
    const again = w.toggle(draft.id, false, true)
    expect(await beforeCheckout(again)).toBe('waits')
    held.finish()
    expect(await again).toMatchObject({ thread: { worktreeEnabled: false } })
    expect(existsSync(prepared.worktreePath)).toBe(false)
    await w.send(draft.id)
    await waitFor(() => w.pi.turns.length === 1, 'the message to reach the project folder', 50_000)
    expect(w.pi.turns[0]?.cwd).toBe(w.repo)
    expect(worktrees(w)).toBe(0)
  }, 90_000)

  /** A checkout stopped after Git wrote two links, a file in a folder and nothing of `keep/`, and how to retry it. */
  async function stoppedWithLinks(moreLinks = 0) {
    const w = world()
    // Written after keep/. Links, because no filter runs for them.
    if (moreLinks) {
      const target = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: w.repo, input: 'x', encoding: 'utf8' }).trim()
      const names = Array.from({ length: moreLinks }, (_, index) => `120000 ${target}\tz-links/${String(index).padStart(200, '0')}\n`)
      execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: w.repo, input: names.join('') })
      w.git(w.repo, 'commit', '-qm', 'links')
    }
    symlinkSync('keep/tracked.txt', join(w.repo, 'a-link'))
    symlinkSync('../nowhere', join(w.repo, 'b-dangling'))
    mkdirSync(join(w.repo, 'c-folder'))
    writeFileSync(join(w.repo, 'c-folder', 'file.txt'), 'same\n')
    w.git(w.repo, 'add', 'a-link', 'b-dangling', 'c-folder')
    const stall = stallingCheckout(w)
    unblock = () => { writeFileSync(stall.proceed, '') }
    const directory = join(home!, 'stopped-with-links')
    mkdirSync(directory)
    const manager = new ThreadWorkspaceManager(directory)
    const abort = new AbortController()
    const stopped = manager.provision('stopped-with-links', 'main', w.repo, abort.signal).then(() => 'completed', (error: Error) => error.name)
    pending.push(stopped)
    await stall.running()
    abort.abort()
    expect(await stopped).toBe('AbortError')
    const cwd = manager.load()!.worktreePath
    expect([readlinkSync(join(cwd, 'a-link')), readlinkSync(join(cwd, 'b-dangling')), readFileSync(join(cwd, 'c-folder', 'file.txt'), 'utf8')])
      .toEqual(['keep/tracked.txt', '../nowhere', 'same\n'])
    const resume = async () => {
      const lease = tryAcquireExecutionLease(directory, { source: 'test retry' })!
      try { return await manager.resumeInterruptedProvision(w.repo, lease) } finally { releaseExecutionLeaseHandle(lease) }
    }
    return { w, cwd, manager, resume }
  }

  // Git for Windows writes a link as a plain file unless the person turned links on.
  it.skipIf(process.platform === 'win32')('finishes a stopped checkout that had already written links', async () => {
    // Enough of them that listing the commit takes more than the 1 MiB a Git command's output is limited to by default.
    const { w, cwd, manager, resume } = await stoppedWithLinks(5_000)
    expect(await resume()).toBe(true)
    expect(manager.load()?.lifecycle).toBe('ready')
    expect(w.git(cwd, 'status', '--porcelain')).toBe('')
    expect([readlinkSync(join(cwd, 'a-link')), readlinkSync(join(cwd, 'b-dangling'))]).toEqual(['keep/tracked.txt', '../nowhere'])
  }, 60_000)

  it.skipIf(process.platform === 'win32')('keeps a link someone changed in a stopped checkout, and files behind a folder they linked in', async () => {
    const { cwd, resume } = await stoppedWithLinks()
    rmSync(join(cwd, 'b-dangling'))
    symlinkSync('mine', join(cwd, 'b-dangling'))
    // The file behind it holds exactly the commit's bytes, so only where it is can tell it apart.
    const outside = join(home!, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'file.txt'), 'same\n')
    rmSync(join(cwd, 'c-folder'), { recursive: true, force: true })
    symlinkSync(outside, join(cwd, 'c-folder'))
    await expect(resume()).rejects.toThrow(/b-dangling[\s\S]*c-folder/)
    expect(readlinkSync(join(cwd, 'b-dangling'))).toBe('mine')
    expect(existsSync(join(outside, 'file.txt'))).toBe(true)
  }, 60_000)

  it.skipIf(process.platform === 'win32')('finishes a stopped checkout whose last file Git had only created, and keeps one with other text', async () => {
    const { w, cwd, manager, resume } = await stoppedWithLinks()
    const last = join(cwd, 'c-folder', 'file.txt')
    writeFileSync(last, 'mine\n')
    await expect(resume()).rejects.toThrow(/c-folder/)
    expect(readFileSync(last, 'utf8')).toBe('mine\n')
    // Git creates a file before it writes it, so one that a Stop ended in between is empty.
    writeFileSync(last, '')
    expect(await resume()).toBe(true)
    expect(manager.load()?.lifecycle).toBe('ready')
    expect(readFileSync(last, 'utf8')).toBe('same\n')
    expect(w.git(cwd, 'status', '--porcelain')).toBe('')
  }, 60_000)

  it.skipIf(process.platform === 'win32')('keeps files written while a stopped checkout is read before it is cleared', async () => {
    const { w, cwd } = await stoppedWithLinks()
    const [empty, same] = [join(cwd, 'c-folder', 'file.txt'), join(cwd, '.gitignore')]
    writeFileSync(empty, '')
    await clearUnindexedCheckoutFiles(cwd, w.git(cwd, 'rev-parse', '--absolute-git-dir'), async (args, input) => {
      const output = execFileSync('git', args, { cwd, input, encoding: 'utf8' })
      if (args[0] === 'hash-object') for (const path of [empty, same]) writeFileSync(path, 'mine\n')
      return output
    })
    expect([empty, same].map((path) => existsSync(path) && readFileSync(path, 'utf8'))).toEqual(['mine\n', 'mine\n'])
    expect(existsSync(join(cwd, '.gitattributes'))).toBe(false)
  }, 60_000)

  it('preserves the disk slot after a crash until the surviving Git writer finishes', async () => {
    const w = world()
    await checkout.withCheckoutSlot(w.repo, async () => undefined)
    const draft = { id: 'crash-thread', directory: join(home!, 'crash-thread') }
    mkdirSync(draft.directory)
    const manager = new ThreadWorkspaceManager(draft.directory)
    const started = join(home!, 'filter-started')
    const proceed = join(home!, 'filter-proceed')
    const filter = join(home!, 'checkout-filter.cjs')
    writeFileSync(filter, [
      'const fs = require("node:fs")',
      'const bytes = fs.readFileSync(0)',
      `fs.writeFileSync(${JSON.stringify(started)}, String(process.pid))`,
      END_WITH_TEST,
      `const timer = setInterval(() => { endWithTest(); if (fs.existsSync(${JSON.stringify(proceed)})) { clearInterval(timer); process.stdout.write(bytes) } }, 15)`
    ].join('\n'))
    writeFileSync(join(w.repo, '.gitattributes'), 'keep/tracked.txt filter=slow\n')
    w.git(w.repo, 'add', '.gitattributes')
    w.git(w.repo, 'commit', '-qm', 'attributes')
    const pathForGit = (path: string) => path.replaceAll('\\', '/')
    w.git(w.repo, 'config', 'filter.slow.smudge', `"${pathForGit(process.execPath)}" "${pathForGit(filter)}"`)
    expect(trustRepositoryPrograms(w.repo)?.filters['filter.slow.smudge']).toBeTruthy()
    const program = await crashChild('tests/run/checkoutChild.ts', CHECKOUT_CHILD_BUILD)
    const child = spawn(process.execPath, [program, 'provision', draft.id, draft.directory, w.repo], { env: process.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    const exited = once(child, 'exit')
    const errors: Buffer[] = []
    child.stderr?.on('data', (chunk: Buffer) => { errors.push(chunk) })
    pending.push(exited)
    try {
      await waitFor(() => existsSync(started) || child.exitCode !== null, 'Git to enter its smudge filter', 40_000)
      expect(child.exitCode, Buffer.concat(errors).toString()).toBeNull()
      const workspace = manager.load()!
      const admin = w.git(workspace.worktreePath, 'rev-parse', '--absolute-git-dir')
      const lock = join(admin, 'index.lock')
      expect(existsSync(lock)).toBe(true)
      child.kill('SIGKILL')
      await exited
      expect(() => process.kill(Number(readFileSync(started, 'utf8')), 0)).not.toThrow()
      const waiting = join(home!, 'next-worktree')
      await checkout.registerWorktree({ cwd: w.repo, add: ['--detach', waiting, 'HEAD'] })
      const enteredSlot = gate()
      const next = checkout.populateWorktree({
        worktreePath: waiting, plan: { settings: [] }, beforeCheckout: async () => { enteredSlot.open() }
      })
      pending.push(next)
      const lease = tryAcquireExecutionLease(draft.directory, { source: 'test restart' })!
      try {
        expect(await manager.resumeInterruptedProvision(w.repo, lease)).toBe(false)
        expect(existsSync(lock)).toBe(true)
        await expect(Promise.race([
          enteredSlot.wait.then(() => 'admitted'),
          new Promise((resolve) => { setTimeout(() => resolve('waiting'), 250) })
        ])).resolves.toBe('waiting')
        writeFileSync(proceed, '')
        await next
        expect(readFileSync(join(waiting, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
        expect(existsSync(lock)).toBe(false)

        // Git takes index.lock while waiting for update-index input. This is a later, live writer
        // in the same registration, after the recorded checkout writer has already exited.
        const foreign = spawn('git', ['update-index', '--index-info'], {
          cwd: workspace.worktreePath, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore']
        })
        const foreignExited = once(foreign, 'exit')
        foreign.stdin!.on('error', () => {})
        try {
          await waitFor(() => existsSync(lock), 'the second Git writer to lock the index')
          expect(await manager.resumeInterruptedProvision(w.repo, lease)).toBe(false)
          expect(existsSync(lock)).toBe(true)
        } finally {
          foreign.stdin!.end()
          await foreignExited
        }
        expect(await manager.resumeInterruptedProvision(w.repo, lease)).toBe(true)
      } finally {
        releaseExecutionLeaseHandle(lease)
      }
      expect(manager.load()?.lifecycle).toBe('ready')
      expect(readFileSync(join(workspace.worktreePath, 'keep', 'tracked.txt'), 'utf8')).toBe('keep')
      expect(existsSync(lock)).toBe(false)
    } finally {
      writeFileSync(proceed, '')
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }, 90_000)

  it('names the files in the way each time a message is sent, on the thread only', async () => {
    const w = world()
    const thread = w.thread()
    const stall = stallingCheckout(w)
    unblock = () => { writeFileSync(stall.proceed, '') }
    await w.send(thread.id)
    await stall.running()
    await w.d.orch.stopThread(thread.id, 'user')
    await waitFor(() => leaseFree(thread.directory), 'the stopped turn to let go of the thread', 30_000)
    const cwd = thread.manager.load()!.worktreePath
    writeFileSync(join(cwd, '.gitignore'), 'mine\n')

    const seen = new Set<string>()
    for (const clientRequestId of ['again', 'once more']) {
      const refusal = await w.call('orchestrator.send', { threadId: thread.id, content: 'Read the tracked file', clientRequestId }).then(() => undefined, (error: Error) => error)
      // Known to the window, which leaves the reason to the thread's own notice. The error itself names no file.
      expect(refusal).toMatchObject({ code: 'thread_setup_failed', message: expect.not.stringContaining('.gitignore') })
      const failure = w.d.store.getThread(thread.id)!.setupFailure!
      expect(failure).toMatchObject({ retryable: true, reason: expect.not.stringContaining('.gitignore') })
      expect(filesInTheWay(failure.detail)).toEqual({ names: ['.gitignore'], more: 0 })
      seen.add(failure.at)
    }
    expect(seen.size).toBe(2)
    expect(w.pi.turns).toHaveLength(0)
    expect(readFileSync(join(cwd, '.gitignore'), 'utf8')).toBe('mine\n')
  }, 90_000)
})
