import { existsSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { RepositoryIdentityError } from '../src/mms/git/RepositoryIdentity'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import type { FilesChangedEvent } from '../src/shared/types'
import type { PromptHistory, RestoreReview } from '../src/shared/promptHistory'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'
import { testHarness } from '../src/mms/run/testkit/harness'
import { piAdapter } from './run/phase6Fixture'
import { PI_TEST_CAPABILITIES } from './support/piStub'

/** A message sent while the thread's worktree has the user's own edits, through the daemon protocol. */
describe('sending in a dirty thread workspace', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let client: LocalMmsClient
  beforeEach(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    client = new LocalMmsClient({ homeDir: f.home, endpoint: await server.start(), ownerToken, clientType: 'gui' })
    await client.connect()
    vi.spyOn(mms.orchestrator, 'capabilitiesForThread').mockReturnValue(PI_TEST_CAPABILITIES as never)
  }, 30_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    await client?.close()
    await server?.stop()
    await mms?.stop()
    f?.dispose()
  })

  function threadWithAgent(replies: Array<(cwd: string) => string>) {
    const provider = mms.providerAuth.models.getProviders().find((item) => mms.providerAuth.models.getModels(item.id).length > 0)!
    mms.settings.set({ provider: { instanceId: `pi:${provider.id}`, llmProvider: provider.id, model: mms.providerAuth.models.getModels(provider.id)[0].id } })
    mms.orchestrator.setHarness(testHarness({ adapters: [piAdapter((input) => {
      const next = replies.shift()
      if (!next) throw new Error('Provider fixture exhausted')
      return next(input.cwd!)
    })], profileHome: mms.getProfileHomeDir() }))
    const thread = mms.threads.createThread('Dirty start', mms.projects.openProject(f.repo).id, undefined, { started: true })
    return { thread, directory: mms.threads.getThreadDir(thread.id) }
  }

  it('tells windows once the turn has settled, and the prompts’ history then offers Undo', async () => {
    const { thread } = threadWithAgent([(cwd) => { writeFileSync(join(cwd, 'value.txt'), 'the turn\n'); writeFileSync(join(cwd, 'new.txt'), 'new\n'); return 'Done.' }])
    const reads: Array<Promise<{ undoTarget?: unknown }>> = []
    client.onEvent((event) => { if (event.type === 'actions.updated') reads.push(client.request('actions.list', { threadId: thread.id, view: 'prompts' })) })
    await client.request('events.subscribe', {})
    await client.request('orchestrator.send', { threadId: thread.id, content: 'One turn.', mode: 'agent' })
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0))
    expect((await reads.at(-1)!).undoTarget).toBeDefined()
  }, 45_000)

  /** `actions.undoLatest`: what it would change, or with that review's digest, the Undo. */
  const ask = async (threadId: string, reviewedDiffSha?: string) => {
    // As the window does: the answer names the revision of the history the question was asked about.
    if (!reviewedDiffSha) askedAt = (await client.request<PromptHistory>('actions.list', { threadId, view: 'prompts' })).undoTarget!.journalGeneration
    return client.request<RestoreReview>('actions.undoLatest', { threadId, reviewedDiffSha, expectedJournalGeneration: askedAt })
  }
  let askedAt = 0
  const undoRuns = (threadId: string) => mms.runEngine.listRuns(threadId).filter((run) => run.source === 'undo').map((run) => run.status)
  const LINES = 'one\ntwo\nthree\nfour\nfive\n'

  it('Undo lists the file it writes when the person renamed the one the turn changed, and asks again when that changes before the confirm', async () => {
    const { thread, directory } = threadWithAgent([
      (cwd) => { writeFileSync(join(cwd, 'old.txt'), LINES); return 'First.' },
      (cwd) => { writeFileSync(join(cwd, 'old.txt'), LINES.replace('three', 'agent')); return 'Second.' }
    ])
    await client.request('orchestrator.send', { threadId: thread.id, content: 'First turn.', mode: 'agent' })
    await client.request('orchestrator.send', { threadId: thread.id, content: 'Second turn.', mode: 'agent' })
    const worktree = new ThreadWorkspaceManager(directory).load()!.worktreePath
    renameSync(join(worktree, 'old.txt'), join(worktree, 'new.txt'))
    const first = await ask(thread.id)
    expect(first.files).toEqual([{ path: 'new.txt', change: 'changed' }])
    // A save of another file changes nothing about the plan; one of a file it writes does, and is not written over.
    writeFileSync(join(worktree, 'notes.md'), 'mine\n')
    expect((await ask(thread.id)).diffSha).toBe(first.diffSha)
    writeFileSync(join(worktree, 'new.txt'), LINES.replace('three', 'agent').replace('one', 'mine'))
    const second = await ask(thread.id, first.diffSha)
    expect(second).toMatchObject({ requiresReview: true, files: [{ path: 'new.txt', change: 'changed' }] })
    expect(second.diffSha).not.toBe(first.diffSha)
    expect(readFileSync(join(worktree, 'new.txt'), 'utf8')).toBe(LINES.replace('three', 'agent').replace('one', 'mine'))
    await ask(thread.id, second.diffSha)
    expect(readFileSync(join(worktree, 'new.txt'), 'utf8')).toBe(LINES.replace('one', 'mine'))
    expect(existsSync(join(worktree, 'old.txt'))).toBe(false)
  }, 45_000)

  it('Undo lists a file whose line endings alone the turn changed, and runs at once when no file would change', async () => {
    git(f.repo, 'config', 'core.autocrlf', 'input')
    const { thread, directory } = threadWithAgent([
      (cwd) => { writeFileSync(join(cwd, 'value.txt'), 'line\r\n'); return 'First.' },
      (cwd) => { writeFileSync(join(cwd, 'value.txt'), 'line\n'); return 'Second.' }
    ])
    await client.request('orchestrator.send', { threadId: thread.id, content: 'First turn.', mode: 'agent' })
    await client.request('orchestrator.send', { threadId: thread.id, content: 'Second turn.', mode: 'agent' })
    const file = join(new ThreadWorkspaceManager(directory).load()!.worktreePath, 'value.txt')
    expect((await ask(thread.id)).files).toEqual([{ path: 'value.txt', change: 'changed' }])
    // The person put it back already: nothing is left to ask about.
    writeFileSync(file, 'line\r\n')
    expect(await ask(thread.id)).toMatchObject({ action: { state: 'completed' } })
    expect(readFileSync(file, 'utf8')).toBe('line\r\n')
    expect(undoRuns(thread.id)).toEqual(['completed'])
  }, 45_000)

  /** Two turns, and an answer to the question about the first sent after the second, as the CLI sends it: with the history as it is now. */
  const confirmLate = async (threadId: string, second: () => void) => {
    await client.request('orchestrator.send', { threadId, content: 'First turn.', mode: 'agent' })
    const { diffSha } = await ask(threadId)
    second()
    await client.request('orchestrator.send', { threadId, content: 'Second turn.', mode: 'agent' })
    return client.request<RestoreReview>('actions.undoLatest', { threadId, reviewedDiffSha: diffSha })
  }

  it('an answer about one turn never undoes a newer one that recorded no files', async () => {
    const { thread, directory } = threadWithAgent([(cwd) => { writeFileSync(join(cwd, 'new.txt'), 'new\n'); return 'First.' }, () => 'Second.'])
    const late = confirmLate(thread.id, () => {
      writeFileSync(join(new ThreadWorkspaceManager(directory).load()!.worktreePath, 'notes.md'), 'mine\n')
      vi.spyOn(ThreadActionService.prototype, 'snapshotStart').mockRejectedValueOnce(new RepositoryIdentityError({ allowed: false, reason: 'unborn-head' }))
    })
    await expect(late).rejects.toMatchObject({ code: 'undo_target_changed' })
    expect(new ThreadActionService(directory).list().map((action) => [action.scope, action.state])).toEqual([[undefined, 'completed'], ['conversation', 'completed']])
    expect(undoRuns(thread.id)).toEqual([])
  }, 45_000)

  it('an answer about one turn asks again when a newer turn made the very same change', async () => {
    const agent = (cwd: string) => { writeFileSync(join(cwd, 'value.txt'), 'agent\n'); return 'Done.' }
    const { thread, directory } = threadWithAgent([agent, agent])
    const file = () => join(new ThreadWorkspaceManager(directory).load()!.worktreePath, 'value.txt')
    const late = await confirmLate(thread.id, () => writeFileSync(file(), git(f.repo, 'show', 'HEAD:value.txt') + '\n'))
    expect(late).toMatchObject({ requiresReview: true, files: [{ path: 'value.txt', change: 'changed' }] })
    expect(readFileSync(file(), 'utf8')).toBe('agent\n')
  }, 45_000)

  it('Undo asks again when only the line endings of a file with no exact bytes recorded changed since', async () => {
    writeFileSync(join(f.repo, '.git', 'info', 'attributes'), 'value.txt text\n')
    const { thread, directory } = threadWithAgent([(cwd) => { writeFileSync(join(cwd, 'value.txt'), 'agent\n'); return 'Done.' }])
    await client.request('orchestrator.send', { threadId: thread.id, content: 'One turn.', mode: 'agent' })
    const file = join(new ThreadWorkspaceManager(directory).load()!.worktreePath, 'value.txt')
    const first = await ask(thread.id)
    writeFileSync(file, 'agent\r\n')
    const second = await ask(thread.id, first.diffSha)
    expect(second).toMatchObject({ requiresReview: true, files: first.files })
    expect(readFileSync(file, 'utf8')).toBe('agent\r\n')
    expect(await ask(thread.id, second.diffSha)).toMatchObject({ action: { state: 'completed' } })
  }, 45_000)

  it('Undo does not list a file whose bytes on disk are already the ones it restores', async () => {
    writeFileSync(join(f.repo, 'value.txt'), 'line\r\n'); git(f.repo, 'commit', '-qam', 'CRLF')
    const { thread, directory } = threadWithAgent([(cwd) => {
      writeFileSync(join(cwd, '.gitattributes'), 'value.txt text\n')
      // Saved again with the same bytes, so Git reads it again and records it in its LF form.
      writeFileSync(join(cwd, 'value.txt'), 'line\r\n'); utimesSync(join(cwd, 'value.txt'), 1, 1); return 'Done.'
    }])
    await client.request('orchestrator.send', { threadId: thread.id, content: 'One turn.', mode: 'agent' })
    expect(new ThreadActionService(directory).list().at(-1)!.changedPaths.map((changed) => changed.path)).toEqual(['.gitattributes', 'value.txt'])
    const review = await ask(thread.id)
    expect(review.files).toEqual([{ path: '.gitattributes', change: 'deleted' }])
    await ask(thread.id, review.diffSha)
    expect(readFileSync(join(new ThreadWorkspaceManager(directory).load()!.worktreePath, 'value.txt'), 'utf8')).toBe('line\r\n')
  }, 45_000)

  it('Undo does not list a repository the turn made inside the folder, which it leaves alone', async () => {
    const { thread, directory } = threadWithAgent([(cwd) => {
      const vendor = join(cwd, 'vendor')
      mkdirSync(vendor); git(vendor, 'init', '-q'); writeFileSync(join(vendor, 'x'), 'x\n'); git(vendor, 'add', '.')
      git(vendor, '-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'x')
      writeFileSync(join(cwd, 'new.txt'), 'new\n'); return 'Done.'
    }])
    await client.request('orchestrator.send', { threadId: thread.id, content: 'One turn.', mode: 'agent' })
    const review = await ask(thread.id)
    expect(review.files).toEqual([{ path: 'new.txt', change: 'deleted' }])
    await ask(thread.id, review.diffSha)
    expect(existsSync(join(new ThreadWorkspaceManager(directory).load()!.worktreePath, 'vendor', 'x'))).toBe(true)
  }, 45_000)

  it('tells the windows that show the folder that its files changed, after Undo and after Redo', async () => {
    const { thread } = threadWithAgent([(cwd) => { writeFileSync(join(cwd, 'agent.txt'), 'agent\n'); return 'Done.' }])
    await client.request('orchestrator.send', { threadId: thread.id, content: 'One turn.', mode: 'agent' })
    const review = await ask(thread.id)
    let told = 0
    client.onEvent((event) => { if (event.type === 'files.changed' && event.threadId === thread.id && (event.data as FilesChangedEvent).changed.includes('files')) told++ })
    await client.request('events.subscribe', {})
    await client.request('files.follow', { folders: [{ threadId: thread.id, files: true }] })
    for (const change of [() => ask(thread.id, review.diffSha), () => client.request('actions.redo', { threadId: thread.id })]) {
      await new Promise((done) => setTimeout(done, 500))
      told = 0
      await change()
      await vi.waitFor(() => expect(told).toBeGreaterThan(0), { timeout: 10_000 })
    }
  }, 45_000)

  it('Undo and Redo keep pending edits; edits that overlap refuse the Undo and change nothing', async () => {
    const replies: Array<(cwd: string) => string> = [
      (cwd) => { writeFileSync(join(cwd, 'value.txt'), 'first turn\n'); return 'First.' },
      (cwd) => { writeFileSync(join(cwd, 'agent.txt'), 'agent\n'); return 'Second.' }
    ]
    const { thread, directory } = threadWithAgent(replies)
    await client.request('orchestrator.send', { threadId: thread.id, content: 'First turn.', mode: 'agent' })
    await client.request('orchestrator.send', { threadId: thread.id, content: 'Second turn.', mode: 'agent' })
    const worktree = new ThreadWorkspaceManager(directory).load()!.worktreePath
    writeFileSync(join(worktree, 'notes.md'), 'mine\n')
    const review = await ask(thread.id)
    expect(review).toMatchObject({ requiresReview: true, files: [{ path: 'agent.txt', change: 'deleted' }] })
    expect(existsSync(join(worktree, 'agent.txt'))).toBe(true)
    // The question is no run; only the confirmed Undo is.
    expect(undoRuns(thread.id)).toEqual([])
    await ask(thread.id, review.diffSha)
    expect(undoRuns(thread.id)).toEqual(['completed'])
    expect(existsSync(join(worktree, 'agent.txt'))).toBe(false)
    expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('M value.txt\n?? notes.md')
    await client.request('actions.redo', { threadId: thread.id })
    expect(existsSync(join(worktree, 'agent.txt'))).toBe(true)
    expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('M value.txt\n?? agent.txt\n?? notes.md')

    // The user now builds on the agent's file, which Undo deletes: Undo names it and changes nothing.
    writeFileSync(join(worktree, 'agent.txt'), 'built on it\n')
    await expect(client.request('actions.undoLatest', { threadId: thread.id })).rejects.toThrow(/agent\.txt/)
    expect(readFileSync(join(worktree, 'agent.txt'), 'utf8')).toBe('built on it\n')
    expect(readFileSync(join(worktree, 'notes.md'), 'utf8')).toBe('mine\n')
  }, 45_000)
})
