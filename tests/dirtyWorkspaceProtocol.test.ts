import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { ThreadActionService } from '../src/mms/actions/ThreadActionService'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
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
    // A Mousse-run runtime stands in for strong containment, so Undo restores without a review.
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
    const thread = mms.threads.createThread('Dirty start', mms.projects.openProject(f.repo).id)
    return { thread, directory: mms.threads.getThreadDir(thread.id) }
  }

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
    await client.request('actions.undoLatest', { threadId: thread.id })
    expect(existsSync(join(worktree, 'agent.txt'))).toBe(false)
    expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('M value.txt\n?? notes.md')
    await client.request('actions.redo', { threadId: thread.id })
    expect(existsSync(join(worktree, 'agent.txt'))).toBe(true)
    expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('M value.txt\n?? agent.txt\n?? notes.md')
    expect(new ThreadActionService(directory).list().some((action) => action.turnId.startsWith('user-changes:'))).toBe(false)

    // The user now builds on the agent's file, which Undo deletes: Undo names it and changes nothing.
    writeFileSync(join(worktree, 'agent.txt'), 'built on it\n')
    await expect(client.request('actions.undoLatest', { threadId: thread.id })).rejects.toThrow(/agent\.txt/)
    expect(readFileSync(join(worktree, 'agent.txt'), 'utf8')).toBe('built on it\n')
    expect(readFileSync(join(worktree, 'notes.md'), 'utf8')).toBe('mine\n')
  }, 45_000)
})
