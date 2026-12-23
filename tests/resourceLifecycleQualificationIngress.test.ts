import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { isExecutionLeaseHeld } from '../src/mms/queue/ThreadExecutionLease'
import type { FileText, Thread } from '../src/shared/types'
import { ThreadWorkspaceManager } from '../src/mms/workspace/ThreadWorkspaceManager'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import { createQualificationRepository, primaryCheckoutSnapshot } from './fixtures/resource-lifecycle-qualification'

it('a terminal opens in the thread\'s own worktree, and files, commits and turns do not wait for it', async () => {
  const f = await lifecycleHarness()
  let ptyId: string | undefined
  try {
    const repo = createQualificationRepository(f.root), primary = primaryCheckoutSnapshot(repo)
    const { project } = await f.rpc.request<{ project: { id: string } }>('projects.open', { path: repo })
    const { thread } = await f.rpc.request<{ thread: Thread }>('threads.create', { name: 'first terminal', projectId: project.id })
    const directory = f.services.threads.getThreadDir(thread.id), manager = new ThreadWorkspaceManager(directory)
    expect(manager.load()).toBeUndefined()
    // The thread gets its worktree first: a terminal opened on an empty chat stays in the project folder.
    const { worktreePath } = await manager.provision(thread.id, 'main', repo)
    writeFileSync(join(worktreePath, 'workspace-seed.txt'), 'seed\n')
    const script = join(f.root, 'terminal-writer.cjs')
    writeFileSync(script, 'require("node:fs").writeFileSync("terminal-owned.txt", "terminal result\\n");setInterval(()=>{},1000)')
    const quote = (value: string) => process.platform === 'win32' ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/'/g, `'"'"'`)}'`
    const command = `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(script)}`
    const created = await f.rpc.request<{ ptyId: string }>('pty.create', { threadId: thread.id, agentId: 'qualification-terminal', cwd: repo })
    ptyId = created.ptyId
    await f.rpc.request('pty.write', { ptyId, data: `${command}\r` })
    const workspace = manager.load()!.worktreePath
    expect(workspace).not.toBe(repo)
    await vi.waitFor(() => expect(existsSync(join(workspace, 'terminal-owned.txt'))).toBe(true), { timeout: 10_000 })
    // The thread is free for the next turn while the terminal is open.
    expect(isExecutionLeaseHeld(directory)).toBe(false)
    const { folder, revision } = await f.rpc.request<FileText>('files.read', { threadId: thread.id, path: 'workspace-seed.txt' })
    await f.rpc.request('files.save', { threadId: thread.id, path: 'workspace-seed.txt', content: 'saved beside the terminal\n', folder, revision })
    await f.rpc.request('git.commit', { threadId: thread.id, message: 'committed beside the terminal' })
    expect(readFileSync(join(workspace, 'terminal-owned.txt'), 'utf8')).toBe('terminal result\n')
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: workspace, encoding: 'utf8' })).toBe('')
    expect(f.services.ptyManager.isAlive(ptyId)).toBe(true)
    await f.rpc.request('pty.kill', { ptyId }); ptyId = undefined
    // The terminal is the person's own: nothing it did is an action of the thread.
    const { actions } = await f.rpc.request<{ actions: Array<{ turnId: string }> }>('actions.list', { threadId: thread.id })
    expect(actions.filter((action) => action.turnId.startsWith('terminal:'))).toEqual([])
    expect(primaryCheckoutSnapshot(repo)).toEqual(primary)
  } finally { if (ptyId) await f.rpc.request('pty.kill', { ptyId }).catch(() => undefined); await f.close() }
}, 45_000)
