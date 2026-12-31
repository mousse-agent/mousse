import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { isExecutionLeaseHeld, releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../src/mms/queue/ThreadExecutionLease'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { WorkspaceResolver } from '../src/mms/workspace/WorkspaceResolver'
import type { StorageCleanupReport, StoragePolicy, StorageWorktreeList, StorageWorktreeRow } from '../src/shared/storage'
import { git, gitFoundationFixture } from './fixtures/gitFoundation'
import { archived } from './support/archived'

const DAY = 86_400_000
const inactivePolicy: StoragePolicy = { schemaVersion: 1, worktrees: { removeDays: 30, subagentDays: null, cacheGb: null, lowDiskFreeGb: null } }

describe('a worktree retired by a storage rule comes back on demand', () => {
  let f: ReturnType<typeof gitFoundationFixture>
  let mms: MousseMainService
  let server: MmsProtocolServer
  let gui: LocalMmsClient
  let cli: LocalMmsClient
  /** What the last cleanup run a test asked for did. */
  let lastRun: StorageCleanupReport
  beforeAll(async () => {
    f = gitFoundationFixture()
    mms = await MousseMainService.create({ homeDir: f.home, headless: true, ownerKind: 'test' })
    await mms.start()
    const ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    const endpoint = await server.start()
    gui = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'gui' }); await gui.connect()
    cli = new LocalMmsClient({ homeDir: f.home, endpoint, ownerToken, clientType: 'cli' }); await cli.connect()
    // The inactive rule reads ages from the service clock; 40 days ahead makes every fresh thread idle for 40 days.
    mms.storageCleanup.setClockForTests(() => Date.now() + 40 * DAY)
    // Saving the policy arms a scheduled run a minute later, which would retire whatever a test has just
    // restored. Only the manual runs the tests ask for may act.
    const manualRun = mms.storageCleanup.run.bind(mms.storageCleanup)
    vi.spyOn(mms.storageCleanup, 'run').mockImplementation((trigger) => trigger === 'manual' ? manualRun(trigger).then((report) => (lastRun = report)) : Promise.resolve({} as StorageCleanupReport))
    await gui.request('storage.configure', { policy: inactivePolicy })
  }, 60_000)
  afterAll(async () => {
    vi.restoreAllMocks()
    await gui?.close(); await cli?.close(); await server?.stop(); await mms?.stop(); f?.dispose()
  })

  // Every cleanup run looks at every thread the file has made, retired or not, and each costs it about a tenth
  // of a second, so a file that makes a thread per test gets slower test by test. The tests that only read
  // after the restore retire one thread again and again (`reuse`). A test that writes to the checkout or
  // deletes the thread takes a thread of its own, and a checkout it brought back is removed when it is done,
  // so the next run does not retire that one a second time.
  let shared: string | undefined
  const restored: string[] = []
  afterEach(() => {
    for (const path of restored.splice(0)) if (existsSync(path)) git(f.repo, 'worktree', 'remove', '--force', path)
  })

  /** A thread whose worktree is there, as its first turn left it. */
  async function liveThread(name: string) {
    const project = mms.projects.openProject(f.repo)
    const threadId = mms.threads.createThread(name, project.id).id
    const { metadata } = await gui.request<{ metadata: { worktreePath: string } }>('workspace.restore', { threadId })
    restored.push(metadata.worktreePath)
    return { threadId, worktreePath: metadata.worktreePath }
  }
  async function closed(ptyId: string) {
    await gui.request('pty.kill', { ptyId })
    await vi.waitFor(() => expect(mms.ptyManager.isAlive(ptyId)).toBe(false), { timeout: 10_000 })
  }

  async function retiredThread(options: { reuse?: boolean } = {}) {
    const project = mms.projects.openProject(f.repo)
    const threadId = options.reuse && shared ? shared : mms.threads.createThread(`Retired ${Math.random().toString(16).slice(2, 8)}`, project.id).id
    if (options.reuse) shared = threadId
    const { metadata } = await gui.request<{ metadata: { worktreePath: string; generation: number } }>('workspace.restore', { threadId })
    expect(existsSync(metadata.worktreePath)).toBe(true)
    await gui.request('storage.cleanup.run', {})
    expect(lastRun.items.find((entry) => entry.threadId === threadId)).toMatchObject({ rule: 'worktree-unused', outcome: 'removed' })
    expect(existsSync(metadata.worktreePath)).toBe(false)
    if (!options.reuse) restored.push(metadata.worktreePath)
    return { threadId, worktreePath: metadata.worktreePath, generation: metadata.generation }
  }

  it('a worktree made from a spare is retired, comes back with its files and is published', async () => {
    const info = vi.spyOn(console, 'info')
    const from = (threadId: string) => (info.mock.calls.find(([line, made]) => line === '[worktree] made' && (made as { threadId: string }).threadId === threadId)?.[1] as { files: string }).files
    await gui.request('storage.setSpareWorktrees', { on: true })
    const first = await liveThread('Leaves a spare')
    const spare = join(f.home, 'repositories', new ThreadWorkspaceManager(mms.threads.getThreadDir(first.threadId)).load()!.repositoryId, 'worktrees', 'spare', 'ready')
    await vi.waitFor(() => expect(existsSync(spare)).toBe(true), { timeout: 20_000 })
    const { threadId, worktreePath } = await liveThread('From a spare')
    expect(from(threadId)).toBe('spare')
    writeFileSync(join(worktreePath, 'value.txt'), 'edited\n'); writeFileSync(join(worktreePath, 'new.txt'), 'new\n')
    const status = git(worktreePath, 'status', '--porcelain')
    await gui.request('storage.cleanup.run', {})
    expect(existsSync(worktreePath)).toBe(false)
    await gui.request('workspace.restore', { threadId })
    expect([git(worktreePath, 'status', '--porcelain'), f.read(worktreePath), f.read(worktreePath, 'new.txt')]).toEqual([status, 'edited\n', 'new\n'])
    const before = git(f.repo, 'rev-parse', 'HEAD')
    try {
      await gui.request('publish.start', { threadId, targetBranch: git(f.repo, 'branch', '--show-current') })
      expect([git(f.repo, 'rev-parse', 'HEAD^'), git(f.repo, 'status', '--porcelain'), f.read(f.repo), f.read(f.repo, 'new.txt')]).toEqual([before, '', 'edited\n', 'new\n'])
    } finally { git(f.repo, 'reset', '-q', '--hard', before) }
  }, 60_000)

  it('a terminal opens at once while a turn runs, in the thread\'s worktree', async () => {
    const { threadId, worktreePath } = await liveThread('A turn runs')
    const turn = tryAcquireExecutionLease(mms.threads.getThreadDir(threadId), { source: 'turn' })!
    try {
      const { ptyId } = await gui.request<{ ptyId: string }>('pty.create', { threadId, agentId: 'beside-a-turn' })
      expect(mms.ptyManager.runningTerminals().find((terminal) => terminal.ptyId === ptyId)?.cwd).toBe(worktreePath)
      await closed(ptyId)
    } finally { releaseExecutionLeaseHandle(turn) }
  }, 60_000)

  it('a terminal asked for while a turn brings the worktree back waits for the folder, not for the turn', async () => {
    const { threadId, worktreePath } = await retiredThread()
    const directory = mms.threads.getThreadDir(threadId)
    const turn = tryAcquireExecutionLease(directory, { source: 'turn' })!
    try {
      let opened = false
      const asked = gui.request<{ ptyId: string }>('pty.create', { threadId, agentId: 'beside-a-restore' }).finally(() => { opened = true })
      await vi.waitFor(() => expect(mms.ptyManager.usedBy(threadId)).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(opened).toBe(false)
      await new WorkspaceResolver(directory, threadId, f.repo, 'worktree').resolve('agent', 'main', undefined, turn)
      const { ptyId } = await asked
      expect(isExecutionLeaseHeld(directory)).toBe(true)
      expect(mms.ptyManager.runningTerminals().find((terminal) => terminal.ptyId === ptyId)?.cwd).toBe(worktreePath)
      await closed(ptyId)
    } finally { releaseExecutionLeaseHandle(turn) }
  }, 60_000)

  it('cleanup keeps a worktree with a terminal open in it, or being opened, from the thread or from none', async () => {
    const { threadId, worktreePath } = await liveThread('A terminal is open')
    const outcome = async () => {
      await gui.request('storage.cleanup.run', {})
      return lastRun.items.find((entry) => entry.threadId === threadId)
    }
    const kept = { outcome: 'kept', reason: expect.stringContaining('terminal is open') }
    const { ptyId } = await gui.request<{ ptyId: string }>('pty.create', { threadId, agentId: 'keeps-the-folder' })
    expect(await outcome()).toMatchObject(kept)
    await closed(ptyId)
    const opened = mms.ptyManager.opening(threadId)
    expect(await outcome()).toMatchObject(kept)
    opened()
    const unbound = await gui.request<{ ptyId: string }>('pty.create', { threadId: '__unbound__', agentId: 'project-terminal', cwd: worktreePath })
    expect(await outcome()).toMatchObject(kept)
    await closed(unbound.ptyId)
    expect(existsSync(worktreePath)).toBe(true)
    expect(await outcome()).toMatchObject({ outcome: 'removed' })
  }, 60_000)

  it('a terminal of no thread does not start in a worktree cleanup has said goes', async () => {
    const { worktreePath } = await liveThread('Being put away')
    const record = await mms.worktreeList.atPath(worktreePath)
    const open = (cwd = worktreePath) => gui.request<{ ptyId: string }>('pty.create', { threadId: '__unbound__', agentId: 'project-terminal', cwd })
    const aside = `${worktreePath}.aside`
    await mms.worktreeList.changeState(record!.id, ['live'], { kind: 'sweeping', at: new Date().toISOString(), save: { ref: 'refs/mousse/saved/none', commit: git(f.repo, 'rev-parse', 'HEAD'), branch: record!.branch }, aside, folder: '', commonDir: join(f.repo, '.git') })
    await expect(open()).rejects.toThrow('being put away')
    // Nor in the folder it is moved to before its files go.
    mkdirSync(aside)
    await expect(open(aside)).rejects.toThrow('being put away')
    expect(mms.ptyManager.runningTerminals()).toEqual([])
    await mms.worktreeList.changeState(record!.id, ['sweeping'], { kind: 'live' })
    await closed((await open()).ptyId)
  }, 60_000)

  it('storage.cleanup.run is open to a cli client while storage.configure and the page\'s actions are not', async () => {
    const { list } = await cli.request<{ list: StorageWorktreeList }>('storage.cleanup.run', {})
    expect(list.lastCheck?.at).toBeTruthy()
    expect(lastRun.trigger).toBe('manual')
    await expect(cli.request('storage.configure', { policy: inactivePolicy })).rejects.toMatchObject({ code: 'handler_error' })
    await expect(cli.request('storage.worktrees.keepReady', { id: list.rows[0]?.id ?? 'x', keepReady: true })).rejects.toThrow()
  }, 60_000)

  // ---- The Storage page's list and its actions ----

  const rowOf = (list: StorageWorktreeList, match: (row: StorageWorktreeRow) => boolean) => list.rows.find(match)
  const listed = async () => (await gui.request<{ list: StorageWorktreeList }>('storage.worktrees', {})).list
  /** The folder Mousse's own worktrees for this repository go in, found from a thread's worktree. */
  const containerOf = (worktreePath: string) => {
    let path = worktreePath
    while (!(basename(path) === 'threads' && basename(dirname(path)) === 'worktrees')) {
      if (dirname(path) === path) throw new Error(`${worktreePath} is not in a worktree folder`)
      path = dirname(path)
    }
    return path
  }
  const refs = (pattern: string) => git(f.repo, 'for-each-ref', '--format=%(refname)', pattern).split('\n').filter(Boolean)

  it('Restore brings a saved worktree back now, and Keep ready keeps cleanup from saving it again', async () => {
    const { threadId, worktreePath } = await retiredThread()
    const saved = rowOf(await listed(), (row) => row.threadId === threadId)!
    expect(saved).toMatchObject({ group: 'saved', actions: ['restore', 'forget'] })
    const after = (await gui.request<{ list: StorageWorktreeList }>('storage.worktrees.restore', { id: saved.id })).list
    expect(existsSync(worktreePath)).toBe(true)
    restored.push(worktreePath)
    expect(rowOf(after, (row) => row.id === saved.id)).toMatchObject({ group: 'live' })
    const kept = (await gui.request<{ list: StorageWorktreeList }>('storage.worktrees.keepReady', { id: saved.id, keepReady: true })).list
    expect(rowOf(kept, (row) => row.id === saved.id)).toMatchObject({ keepReady: true, reason: 'Kept ready: never trimmed or removed' })
    // Still 40 days unused by the service's clock: only Keep ready holds it.
    await gui.request('storage.cleanup.run', {})
    expect(existsSync(worktreePath)).toBe(true)
    await gui.request('storage.worktrees.keepReady', { id: saved.id, keepReady: false })
    expect((await mms.worktreeList.get(saved.id))?.keepReady).toBe(false)
  }, 120_000)

  it('Forget drops the save, the record and, for the last save of a deleted thread, that thread\'s refs but not its delegation results', async () => {
    const { threadId } = await retiredThread()
    const record = (await mms.worktreeList.ownedByThread(mms.profileId, threadId))[0]!
    expect(record.state.kind).toBe('saved')
    await mms.worktreeList.handToDeletedThread(mms.profileId, threadId, { threadId, name: 'Gone thread' })
    const head = git(f.repo, 'rev-parse', 'HEAD')
    const own = [`refs/mousse/threads/${threadId}/turn-1`, `refs/mousse/published/${threadId}`, `refs/mousse/lifecycle/${mms.profileId}/${threadId}/base`]
    // A surviving parent's result notice names the delegation refs, so they stay.
    const kept = [`refs/mousse/delegations/${threadId}/d1`, 'refs/mousse/threads/someone-else/turn-1']
    for (const ref of [...own, ...kept]) git(f.repo, 'update-ref', ref, head)
    const row = rowOf(await listed(), (entry) => entry.id === record.id)!
    expect(row).toMatchObject({ group: 'saved', label: 'Gone thread', reason: 'Saved work of deleted thread Gone thread' })
    expect(refs(`refs/mousse/saved/${record.id}`)).toHaveLength(1)
    expect(row.confirm).toBeTruthy()
    const after = (await gui.request<{ list: StorageWorktreeList }>('storage.worktrees.forget', { id: record.id, confirm: row.confirm })).list
    expect(rowOf(after, (entry) => entry.id === record.id)).toBeUndefined()
    expect(await mms.worktreeList.get(record.id)).toBeUndefined()
    expect(refs(`refs/mousse/saved/${record.id}`)).toEqual([])
    for (const ref of own) expect(refs(ref), ref).toEqual([])
    for (const ref of kept) { expect(refs(ref), ref).toEqual([ref]); git(f.repo, 'update-ref', '-d', ref) }
  }, 120_000)

  it('Remove deletes a plain folder Mousse did not make, and saves a Git worktree it did not make before its folder goes', async () => {
    const { worktreePath } = await retiredThread({ reuse: true })
    const container = containerOf(worktreePath)
    const plain = join(container, 'stray-downloads')
    mkdirSync(join(plain, 'inner'), { recursive: true })
    writeFileSync(join(plain, 'inner', 'big.bin'), 'x'.repeat(4096))
    const manual = join(container, 'manual-checkout')
    git(f.repo, 'worktree', 'add', '-q', '-b', 'manual-branch', manual, 'HEAD')
    writeFileSync(join(manual, 'notes.txt'), 'kept through the save\n')
    try {
      // The page shows what the last check found, and looks at nothing itself.
      expect(rowOf(await listed(), (row) => row.id === `folder:${plain}`)).toBeUndefined()
      await gui.request('storage.cleanup.run', {})
      const before = await listed()
      const plainRow = rowOf(before, (row) => row.id === `folder:${plain}`)!
      expect(plainRow).toMatchObject({ group: 'unclaimed', actions: ['remove'], removeLoses: 'The folder and everything in it are deleted for good.' })
      const manualRow = rowOf(before, (row) => row.id === `folder:${manual}`)!
      expect(manualRow).toMatchObject({ group: 'unclaimed', branch: 'manual-branch', gitStatus: '1 changed file', actions: ['remove'] })

      // A path the page did not list is refused, whatever it names.
      await expect(gui.request('storage.worktrees.remove', { id: `folder:${f.repo}`, confirm: plainRow.confirm })).rejects.toThrow('This folder is no longer listed')
      expect(existsSync(f.repo)).toBe(true)

      // The folder was replaced after the list was shown: Remove refuses, and the new folder stays.
      renameSync(plain, `${plain}-old`)
      mkdirSync(plain)
      writeFileSync(join(plain, 'new.txt'), 'made after the list\n')
      rmSync(`${plain}-old`, { recursive: true })
      await expect(gui.request('storage.worktrees.remove', { id: plainRow.id, confirm: plainRow.confirm })).rejects.toThrow('Changed since the list was shown; check again')
      expect(readFileSync(join(plain, 'new.txt'), 'utf8')).toBe('made after the list\n')

      const fresh = rowOf(await listed(), (row) => row.id === plainRow.id)!
      expect(fresh.confirm).not.toBe(plainRow.confirm)
      await gui.request('storage.worktrees.remove', { id: plainRow.id, confirm: fresh.confirm })
      expect(existsSync(plain)).toBe(false)

      const after = (await gui.request<{ list: StorageWorktreeList }>('storage.worktrees.remove', { id: manualRow.id, confirm: manualRow.confirm })).list
      expect(existsSync(manual)).toBe(false)
      const savedRow = rowOf(after, (row) => row.label === 'manual-checkout')!
      expect(savedRow).toMatchObject({ group: 'saved', actions: ['restore', 'forget'] })
      expect(refs(`refs/mousse/saved/${savedRow.id}`)).toHaveLength(1)
      expect(git(f.repo, 'branch', '--list', 'manual-branch')).toContain('manual-branch')

      // Restore puts it back where it was, with its untracked file, and keeps it ready.
      const back = (await gui.request<{ list: StorageWorktreeList }>('storage.worktrees.restore', { id: savedRow.id })).list
      expect(readFileSync(join(manual, 'notes.txt'), 'utf8')).toBe('kept through the save\n')
      expect(rowOf(back, (row) => row.id === savedRow.id)).toMatchObject({ group: 'live', keepReady: true })
    } finally {
      if (existsSync(manual)) git(f.repo, 'worktree', 'remove', '--force', manual)
      rmSync(plain, { recursive: true, force: true })
    }
  }, 120_000)
})
