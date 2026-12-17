// What a scheduled job may ask for: its model, mode and workspace, checked against the profile.
import { describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { validateScheduledJobOptions, type ScheduledJobOptionsDeps } from '../src/mms/scheduled/validateJobOptions'
import type { Thread } from '../src/shared/types'
import type { ThreadWorkspaceMetadata } from '../src/shared/workspace'

const thread = (id: string, extra: Partial<Thread> = {}): Thread => ({
  id, name: id, projectId: 'p1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', order: 0, ...extra
})
const workspace = (threadId: string, worktreePath: string, lifecycle: ThreadWorkspaceMetadata['lifecycle'] = 'ready'): ThreadWorkspaceMetadata =>
  ({ schemaVersion: 1, threadId, worktreePath, lifecycle }) as ThreadWorkspaceMetadata

const WORKTREE = resolve('repo-worktrees', 'threads', 'owner', 'main')

function deps(overrides: Partial<ScheduledJobOptionsDeps> = {}): ScheduledJobOptionsDeps {
  const threads = [thread('owner'), thread('other'), thread('standalone', { projectId: undefined })]
  const workspaces: Record<string, ThreadWorkspaceMetadata> = { owner: workspace('owner', WORKTREE), other: workspace('other', resolve('elsewhere')) }
  return {
    overrideFor: (input) => ({ instanceId: input.instanceId ?? 'pi-anthropic', llmProvider: 'anthropic', model: input.model }),
    resolveStored: () => ({}),
    getProject: (id) => (id === 'p1' ? { id, path: resolve('repo') } : undefined),
    getThread: (id) => threads.find((entry) => entry.id === id),
    listProjectThreads: (projectId) => threads.filter((entry) => entry.projectId === projectId),
    loadWorkspace: (id) => workspaces[id],
    isGitBacked: () => true,
    ...overrides
  }
}

describe('scheduled job workspace', () => {
  it('resolves an existing worktree to the thread that owns it', () => {
    expect(validateScheduledJobOptions({ projectId: 'p1', workspace: { kind: 'worktree', path: WORKTREE } }, deps())).toEqual({ threadId: 'owner' })
    // The job may already name the owner.
    expect(validateScheduledJobOptions({ projectId: 'p1', threadId: 'owner', workspace: { kind: 'worktree', path: WORKTREE } }, deps())).toEqual({ threadId: 'owner' })
    expect(() => validateScheduledJobOptions({ projectId: 'p1', threadId: 'other', workspace: { kind: 'worktree', path: WORKTREE } }, deps())).toThrow(/different thread/)
  })

  it('compares worktree paths by their canonical form', () => {
    const variant = process.platform === 'win32'
      ? WORKTREE.replace(/\\/g, '/').toUpperCase()
      : WORKTREE + '/../main/'
    expect(validateScheduledJobOptions({ projectId: 'p1', workspace: { kind: 'worktree', path: variant } }, deps())).toEqual({ threadId: 'owner' })
  })

  it('refuses a worktree no thread of the project owns, or one that is not ready', () => {
    expect(() => validateScheduledJobOptions({ projectId: 'p1', workspace: { kind: 'worktree', path: resolve('nowhere') } }, deps())).toThrow(/No thread in this project/)
    expect(() => validateScheduledJobOptions({ projectId: 'p1', workspace: { kind: 'worktree', path: WORKTREE } }, deps({ loadWorkspace: (id) => workspace(id, WORKTREE, 'missing') }))).toThrow(/No thread in this project/)
    expect(() => validateScheduledJobOptions({ projectId: 'p1', workspace: { kind: 'worktree', path: ' ' } }, deps())).toThrow(/path is required/)
    expect(() => validateScheduledJobOptions({ workspace: { kind: 'worktree', path: WORKTREE } }, deps())).toThrow(/needs a project/)
  })
})
