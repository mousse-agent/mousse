import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ThreadJournal } from '../src/mms/data/ThreadJournal'
import { MousseMainService } from '../src/mms/MousseMainService'
import type { HarnessGateway } from '../src/mms/harness/gateway'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { threadPushes } from '../src/mms/git/threadPushes'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import { parseEnvelope } from '../src/mms/protocol/validators'
import type { GitOperationEvent, GitStatusSnapshot } from '../src/shared/types'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'

type Status = { status: GitStatusSnapshot }

it('accepts the Git connection event only for the type the daemon sends', () => {
  const event = { kind: 'connection_event', type: 'git.operation', profileId: 'p', profileEpoch: 1, data: { event: { phase: 'started' } } }
  expect(parseEnvelope(event)).toMatchObject({ kind: 'connection_event', type: 'git.operation' })
  expect(parseEnvelope({ ...event, type: 'git.other' })).toBeNull()
})

describe('Git mutations through the daemon', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let endpoint: string
  let ownerToken: string
  let client: LocalMmsClient
  const extraClients: LocalMmsClient[] = []

  beforeEach(async () => {
    f = gitFoundationFixture()
    git(f.repo, 'config', 'core.hooksPath', join(f.root, 'no-hooks'))
    git(f.repo, 'config', 'commit.gpgsign', 'false')
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
    client = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' })
    await client.connect()
  }, 30_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const extra of extraClients.splice(0)) await extra.close()
    await client?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  /** Hooks live outside the repository; the script runs from the folder Git runs the hook in. */
  function installHook(script: string, name = 'pre-commit'): string {
    const dir = join(f.root, 'hooks')
    mkdirSync(dir, { recursive: true })
    const body = join(dir, `${name}.cjs`)
    writeFileSync(body, script)
    writeFileSync(join(dir, name), `#!/bin/sh\nexec node "${body.replace(/\\/g, '/')}"\n`, { mode: 0o755 })
    git(f.repo, 'config', 'core.hooksPath', dir)
    return join(dir, name)
  }
  const rejectingHook = "console.error('hook says no'); process.exit(1)"
  /** A hook that records the staged paths it saw and changes nothing. */
  const recordingHook = (log: string) => `const { execFileSync } = require('node:child_process'); require('node:fs').writeFileSync(${JSON.stringify(log)}, execFileSync('git', ['diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim().split('\\n').sort().join(','))`

  const write = (dir: string, name: string, text = `${name}\n`) => writeFileSync(join(dir, name), text)
  const staged = (dir: string) => git(dir, 'diff', '--cached', '--name-only').split('\n').filter(Boolean).sort()
  const porcelain = (dir: string) => git(dir, 'status', '--porcelain=v1', '-uall').split('\n').filter(Boolean).sort()
  const branchOf = (dir: string) => git(dir, 'branch', '--show-current')

  async function projectScope() {
    const project = mms.projects.openProject(f.repo)
    return { projectId: project.id }
  }

  async function threadScope(title = 'Git thread') {
    const project = mms.projects.openProject(f.repo)
    const thread = mms.threads.createThread(title, project.id)
    const directory = mms.threads.getThreadDir(thread.id)
    const path = (await new WorkspaceResolver(directory, thread.id, f.repo).resolve('agent')).workspacePath!
    return { threadId: thread.id, directory, path }
  }

  /** A bare remote the project's branch tracks. */
  function withRemote(): string {
    const origin = join(f.root, 'origin.git')
    git(f.root, 'init', '--bare', '-q', origin)
    git(f.repo, 'remote', 'add', 'origin', origin)
    git(f.repo, 'push', '-q', '-u', 'origin', branchOf(f.repo))
    return origin
  }

  describe('paths and branch names', () => {
    /** A project in a subfolder of the repository, with a same-named untracked file inside and outside it. */
    async function subfolderProject() {
      const sub = join(f.repo, 'sub')
      mkdirSync(sub)
      write(sub, 'keep.txt'); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'sub base')
      const project = mms.projects.openProject(sub)
      write(f.repo, 'victim.txt', 'outside\n'); write(sub, 'victim.txt', 'inside\n')
      return { sub, scope: { projectId: project.id } }
    }

    it('names files the way status does and never reaches a namesake outside a subfolder project', async () => {
      const { sub, scope } = await subfolderProject()
      const status = await client.request<Status>('git.status', scope)
      expect(status.status.changes.map((change) => change.path).sort()).toEqual(['sub/victim.txt', 'victim.txt'])
      // The bare name is the file at the top of the repository, which is outside this project.
      for (const method of ['git.discard', 'git.stage', 'git.unstage']) {
        await expect(client.request(method, { ...scope, paths: ['victim.txt'] }), method).rejects.toMatchObject({ code: 'git_path_outside' })
        await expect(client.request(method, { ...scope, paths: [join(f.repo, 'victim.txt')] }), method).rejects.toMatchObject({ code: 'git_path_outside' })
        await expect(client.request(method, { ...scope, paths: ['sub'] }), method).rejects.toMatchObject({ code: 'git_path_outside' })
      }
      expect(readFileSync(join(f.repo, 'victim.txt'), 'utf8')).toBe('outside\n')
      expect(readFileSync(join(sub, 'victim.txt'), 'utf8')).toBe('inside\n')
      expect(staged(f.repo)).toEqual([])

      await client.request('git.stage', { ...scope, paths: ['sub/victim.txt'] })
      expect(staged(f.repo)).toEqual(['sub/victim.txt'])
      await client.request('git.unstage', { ...scope, paths: ['sub/victim.txt'] })
      expect(staged(f.repo)).toEqual([])
      await client.request('git.discard', { ...scope, paths: ['sub/victim.txt'] })
      expect(existsSync(join(sub, 'victim.txt'))).toBe(false)
      expect(readFileSync(join(f.repo, 'victim.txt'), 'utf8')).toBe('outside\n')

      // An absolute path to a file inside the project is converted to the same name.
      write(sub, 'second.txt')
      await client.request('git.discard', { ...scope, paths: [join(sub, 'second.txt')] })
      expect(existsSync(join(sub, 'second.txt'))).toBe(false)
      expect(readFileSync(join(f.repo, 'victim.txt'), 'utf8')).toBe('outside\n')
    })

    it('deletes and renames only a branch named exactly, so a changed case cannot reach the current or a managed branch', async () => {
      const scope = await projectScope()
      const current = branchOf(f.repo)
      const shouted = current.toUpperCase()
      await expect(client.request('git.deleteBranch', { ...scope, name: shouted, force: true })).rejects.toMatchObject({ code: 'git_ref_not_found' })
      await expect(client.request('git.deleteBranch', { ...scope, name: current })).rejects.toMatchObject({ code: 'git_branch_current' })
      expect(branchOf(f.repo)).toBe(current)
      expect(git(f.repo, 'rev-parse', 'HEAD')).toBe(f.baseSha)

      git(f.repo, 'branch', 'mousse/thread/ghost')
      for (const name of ['Mousse/thread/ghost', 'MOUSSE/THREAD/GHOST', 'mousse/thread/ghost']) {
        await expect(client.request('git.deleteBranch', { ...scope, name, force: true }), name).rejects.toMatchObject({ code: 'git_branch_protected' })
        await expect(client.request('git.renameBranch', { ...scope, name, newName: 'taken' }), name).rejects.toMatchObject({ code: 'git_branch_protected' })
      }
      await expect(client.request('git.createBranch', { ...scope, name: 'Mousse/new', checkout: false })).rejects.toMatchObject({ code: 'git_branch_protected' })
      expect(git(f.repo, 'branch', '--list', 'mousse/thread/ghost')).toContain('ghost')

      git(f.repo, 'branch', 'topic')
      await expect(client.request('git.renameBranch', { ...scope, name: 'TOPIC', newName: 'moved' })).rejects.toMatchObject({ code: 'git_ref_not_found' })
      await expect(client.request('git.deleteBranch', { ...scope, name: 'Topic' })).rejects.toMatchObject({ code: 'git_ref_not_found' })
      expect(git(f.repo, 'branch', '--list', 'topic')).toContain('topic')
      await client.request('git.deleteBranch', { ...scope, name: 'topic' })
      expect(git(f.repo, 'branch', '--list', 'topic')).toBe('')
    })
  })

  describe('a thread worktree', () => {
    it('gives up a merge a terminal started, back to the recorded head', async () => {
      const t = await threadScope()
      git(f.repo, 'checkout', '-q', '-b', 'side'); write(f.repo, 'value.txt', 'side\n'); git(f.repo, 'commit', '-qam', 'side change'); git(f.repo, 'checkout', '-q', '-')
      write(t.path, 'value.txt', 'thread\n')
      await client.request('git.commit', { threadId: t.threadId, message: 'thread change' })
      const head = git(t.path, 'rev-parse', 'HEAD')
      expect(() => git(t.path, 'merge', 'side')).toThrow()
      const waiting = await client.request<Status>('git.status', { threadId: t.threadId })
      expect(waiting.status.inProgress).toBe('merge')
      const result = await client.request<Status>('git.abortInProgress', { threadId: t.threadId, kind: 'merge' })
      expect(result.status.inProgress ?? null).toBeNull()
      expect(git(t.path, 'rev-parse', 'HEAD')).toBe(head)
      expect(porcelain(t.path)).toEqual([])
    })

    it('refuses stage and unstage because the next checkpoint would sweep the index anyway', async () => {
      const t = await threadScope()
      write(t.path, 'a.txt')
      await expect(client.request('git.stage', { threadId: t.threadId, paths: ['a.txt'] })).rejects.toMatchObject({ code: 'thread_worktree_checkpointed' })
      await expect(client.request('git.unstage', { threadId: t.threadId, all: true })).rejects.toMatchObject({ code: 'thread_worktree_checkpointed' })
      expect(staged(t.path)).toEqual([])
    })

    describe('recovery after a rejected commit', () => {
      async function rejectedCommit() {
        const t = await threadScope()
        const hook = installHook(rejectingHook)
        write(t.path, 'a.txt'); write(t.path, 'b.txt'); git(t.path, 'add', 'a.txt')
        return { t, hook, before: git(t.path, 'rev-parse', 'HEAD') }
      }
      async function expectFinishedFailed({ t, hook, before }: Awaited<ReturnType<typeof rejectedCommit>>) {
        const actions = new ThreadActionService(t.directory)
        await new ThreadActionService(t.directory).recoverPending(t.path)
        const action = actions.list().at(-1)!
        expect(action).toMatchObject({ state: 'failed', commits: [] })
        expect(action.endSha).toBe(action.startSha)
        expect(new ThreadJournal(t.directory).latestByOperation().get(action.id)?.state).toBe('completed')
        expect(git(t.path, 'rev-parse', 'HEAD')).toBe(before)
        expect(staged(t.path)).toEqual(['a.txt'])
        expect(porcelain(t.path)).toEqual(['?? b.txt', 'A  a.txt'].sort())
        rmSync(hook)
        await client.request('git.commit', { threadId: t.threadId, message: 'retry' })
        expect(porcelain(t.path)).toEqual([])
      }

      /** A commit that lands and then reports a failure, as a crash or a failing post-commit step would. */
      function commitThenFail(only?: string) {
        vi.spyOn(mms.gitService, 'commit').mockImplementationOnce(async (cwd: string) => {
          git(cwd, 'add', only ?? '-A'); git(cwd, 'commit', '-qm', 'landed')
          throw new Error('stopped after the commit landed')
        })
      }

      it('records a commit that landed before the failure as a failed action that lists the commit, with nothing left to recover', async () => {
        const t = await threadScope()
        write(t.path, 'a.txt')
        const before = git(t.path, 'rev-parse', 'HEAD')
        commitThenFail()
        await expect(client.request('git.commit', { threadId: t.threadId, message: 'x' })).rejects.toThrow()
        const landed = git(t.path, 'rev-parse', 'HEAD')
        expect(landed).not.toBe(before)
        const action = new ThreadActionService(t.directory).list().at(-1)!
        expect(action).toMatchObject({ state: 'failed', commits: [landed], git: { headBefore: before, headAfter: landed } })
        expect(new ThreadJournal(t.directory).latestByOperation().get(action.id)?.state).toBe('completed')
        await new ThreadActionService(t.directory).recoverPending(t.path)
        expect(git(t.path, 'log', '--format=%s', `${before}..HEAD`).split('\n')).toEqual(['landed'])
        expect(new ThreadWorkspaceManager(t.directory).load()!.headSha).toBe(landed)
      })
    })
  })

  describe('suggesting a commit message', () => {
    type Suggestion = { message: string; truncated: boolean }
    /** The gateway's one request with no tools (`oneShot`), which the title model runs on. */
    const oneShotOf = () => vi.spyOn((mms.orchestrator as unknown as { harness: Pick<HarnessGateway, 'oneShot'> }).harness, 'oneShot')
    /** A chosen title model whose answer is canned; returns the spy on the model call. */
    function withTitleModel(answer = 'Add the files.') {
      mms.settings.set({ title: { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-big' } })
      return oneShotOf().mockResolvedValue({ text: answer })
    }
    const promptOf = (ask: ReturnType<typeof withTitleModel>, call = 0) => ask.mock.calls[call]![0].prompt

    it('in a project folder sends the staged changes only and leaves the repository as it was', async () => {
      const scope = await projectScope()
      const ask = withTitleModel('Add the staged file.\n\nIt is new.')
      write(f.repo, 'staged.txt', 'STAGED CONTENT\n'); git(f.repo, 'add', 'staged.txt')
      write(f.repo, 'value.txt', 'UNSTAGED EDIT\n'); write(f.repo, 'untracked.txt', 'UNTRACKED CONTENT\n')
      const before = { head: git(f.repo, 'rev-parse', 'HEAD'), state: porcelain(f.repo) }

      const result = await client.request<Suggestion>('git.suggestCommitMessage', { ...scope, expectedBranch: branchOf(f.repo) })
      expect(result).toEqual({ message: 'Add the staged file\n\nIt is new.', truncated: false })
      expect(promptOf(ask)).toContain('STAGED CONTENT')
      expect(promptOf(ask)).not.toMatch(/UNSTAGED EDIT|UNTRACKED CONTENT|untracked\.txt/)
      expect(ask.mock.calls[0]![0].sessionKey).not.toMatch(/^commit-message:t/)
      expect({ head: git(f.repo, 'rev-parse', 'HEAD'), state: porcelain(f.repo) }).toEqual(before)

      // With nothing staged the commit stages everything, so that is what is described; new files by name only.
      git(f.repo, 'reset', '-q')
      await client.request('git.suggestCommitMessage', scope)
      expect(promptOf(ask, 1)).toMatch(/UNSTAGED EDIT/)
      expect(promptOf(ask, 1)).toContain('- untracked.txt')
      expect(promptOf(ask, 1)).not.toContain('UNTRACKED CONTENT')
    })
  })

  it('tells what Push sent of the thread it was pressed in, when that works in the pushed folder', async () => {
    const scope = await projectScope()
    withRemote()
    const [here, elsewhere] = [mms.threads.createThread('here', scope.projectId).id, mms.threads.createThread('elsewhere').id]
    const made = vi.spyOn(threadPushes, 'made').mockResolvedValue()
    const push = async (from: object) => {
      write(f.repo, 'sent.txt', JSON.stringify([from, made.mock.calls.length])); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'sent')
      made.mockClear()
      await client.request('git.push', { ...scope, ...from })
      return made.mock.calls.map(([threadId, , pushed]) => [threadId, pushed])
    }
    const sent = await push({ originThreadId: here })
    expect(sent).toEqual([[here, { remote: 'origin', branch: branchOf(f.repo), commit: git(f.repo, 'rev-parse', 'HEAD') }]])
    expect(await push({})).toEqual([])
    expect(await push({ originThreadId: elsewhere })).toEqual([])
    // Nothing new to send.
    await client.request('git.push', { ...scope, originThreadId: here })
    expect(made).not.toHaveBeenCalled()
  }, 30_000)

  describe('long Git actions', () => {
    describe('live output and cancel', () => {
      const blocksUntil = (sentinel: string) => `const t = setInterval(() => { if (require('node:fs').existsSync(${JSON.stringify(sentinel)})) { clearInterval(t); process.exit(0) } }, 25)`
      const hangs = (pidFile: string) => `const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, process.pid + ',' + child.pid); setInterval(() => {}, 1000)`
      const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
      const allDead = (pidFile: string) => vi.waitFor(() => expect(readFileSync(pidFile, 'utf8').split(',').map(Number).some(alive)).toBe(false), { timeout: 10_000, interval: 100 })
      /** Connection events need the profile binding every desktop window makes. */
      let me: LocalMmsClient
      const bound = async (): Promise<LocalMmsClient> => {
        const bound = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui', requestedCapabilities: ['profiles-v1'] })
        extraClients.push(bound)
        await bound.connect()
        await bound.request('profiles.bind', { profile: mms.getInstallationHost()!.getDefaultProfileId() })
        return bound
      }
      beforeEach(async () => { me = await bound() })
      /** What a client hears on its own connection about Git actions. */
      function listen(who: LocalMmsClient): GitOperationEvent[] {
        const heard: GitOperationEvent[] = []
        who.onConnectionEvent((event) => { if (event.type === 'git.operation') heard.push((event.data as { event: GitOperationEvent }).event) })
        return heard
      }
      async function bystander(): Promise<{ client: LocalMmsClient; heard: unknown[] }> {
        const other = await bound()
        const heard: unknown[] = []
        other.onConnectionEvent((event) => heard.push(event))
        other.onEvent((event) => { if (event.type.startsWith('git')) heard.push(event) })
        await other.subscribe(0)
        return { client: other, heard }
      }
      const wait = (ready: () => boolean) => vi.waitFor(() => expect(ready()).toBe(true), { timeout: 15_000, interval: 25 })

      it('cancels a push during its hook for the client that started it only, and stops everything the hook started', async () => {
        const scope = await projectScope(); const origin = withRemote()
        const pidFile = join(f.root, 'pids')
        installHook(hangs(pidFile), 'pre-push')
        const remoteHead = git(origin, 'rev-parse', branchOf(f.repo))
        const other = await bystander()
        const mine = listen(me)
        write(f.repo, 'cancel.txt'); git(f.repo, 'add', '.'); git(f.repo, 'commit', '-qm', 'cancel me')
        const pushing = me.request('git.push', { ...scope, operationId: 'daemon-push-2' }).then(() => null, (error: unknown) => error)
        // The hook has started its grandchild (its pids are written), not only been reported: a cancel before that stops nothing to check.
        await wait(() => mine.some((event) => event.phase === 'hook') && existsSync(pidFile))
        await expect(other.client.request('git.cancelOperation', { operationId: 'daemon-push-2' })).resolves.toEqual({ cancelled: false })
        await expect(me.request('git.cancelOperation', { operationId: 'unknown' })).resolves.toEqual({ cancelled: false })
        await expect(me.request('git.cancelOperation', {})).rejects.toMatchObject({ code: 'invalid_params' })
        await expect(me.request('git.cancelOperation', { operationId: 'daemon-push-2' })).resolves.toEqual({ cancelled: true })
        expect(await pushing).toMatchObject({ code: 'git_cancelled' })
        await wait(() => mine.at(-1)?.phase === 'cancelled')
        expect(git(origin, 'rev-parse', branchOf(f.repo))).toBe(remoteHead)
        await allDead(pidFile)
        expect(other.heard).toEqual([])
        // The folder is free again, and a push without an operation ID sends no events.
        rmSync(join(f.root, 'hooks', 'pre-push'))
        const eventCount = mine.length
        await me.request('git.push', scope)
        expect(git(origin, 'rev-parse', branchOf(f.repo))).toBe(git(f.repo, 'rev-parse', 'HEAD'))
        expect(mine).toHaveLength(eventCount)
      }, 60_000)
    })
  })
})
