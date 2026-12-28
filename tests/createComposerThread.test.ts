import { describe, expect, it, vi } from 'vitest'
import type { Thread } from '../src/shared/types'

// What the person is told, as the toast would show it.
const toasts = vi.hoisted(() => [] as Array<{ message?: string; tone?: string }>)
vi.mock('../src/renderer/components/ui/Toast', () => ({ showToast: (input: { message?: string; tone?: string }) => toasts.push(input) }))
import { composerCreatesThread, prepareComposerThread } from '../src/renderer/lib/createComposerThread'
import { isNewEmptyThread } from '../src/renderer/lib/newThread'

const setup = (thread?: Thread, workspace: Parameters<typeof prepareComposerThread>[0]['workspace'] = { projectId: 'project-a', worktreeEnabled: true }) => ({
  thread,
  workspace,
  create: vi.fn(async (projectId: string | undefined, opts: object) => ({ id: 'created', projectId, ...opts }) as Thread),
  setWorktreeEnabled: vi.fn(async (id: string, enabled: boolean) => ({ ...thread, id, worktreeEnabled: enabled }) as Thread),
  setExpiry: vi.fn(async (id: string, expiresAt: string) => ({ ...thread, id, expiresAt }) as Thread)
})

describe('the thread a new chat is sent to', () => {
  it('is listed only in the same create that gives it the shown mode, so a retry after a failed setup keeps that mode', async () => {
    const shown = { model: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, permissionMode: 'ask' as const }
    const deps = {
      ...setup(),
      started: true,
      requestId: 'request-1',
      shown,
      // What the service makes: the thread exactly as asked, already listed.
      create: vi.fn(async (projectId: string | undefined, { model, ...opts }: { model?: object }) =>
        ({ id: 'created', projectId, startedAt: '2026-11-10T00:00:00Z', modelOverride: model, ...opts }) as unknown as Thread)
    }
    const made = await prepareComposerThread(deps)
    expect(deps.create).toHaveBeenCalledExactlyOnceWith('project-a', { worktreeEnabled: true, requestId: 'request-1', started: true, ...shown })
    // The retry sees a started thread, so it skips the new-chat setup and sends on it, in the mode it was made with.
    expect(isNewEmptyThread(made.id, made, 0)).toBe(false)
    expect(made).toMatchObject({ permissionMode: 'ask', modelOverride: shown.model })
  })

  it('is the empty one shown, given the checkout picked for it, and a refusal of that is the send’s', async () => {
    const deps = setup({ id: 'draft', projectId: 'project-a' } as Thread)
    expect(await prepareComposerThread(deps)).toMatchObject({ id: 'draft', worktreeEnabled: true })
    expect(deps.setWorktreeEnabled).toHaveBeenCalledWith('draft', true)
    deps.setWorktreeEnabled.mockRejectedValue(new Error('Workspace is locked'))
    await expect(prepareComposerThread(deps)).rejects.toThrow('Workspace is locked')
    expect(deps.create).not.toHaveBeenCalled()
  })

  it('is never an empty one of the other computer or of the other privacy', async () => {
    const node = 'nod_studio000000000000000000' as never
    const workspace = { projectId: 'p1', worktreeEnabled: false }
    const local = { id: 'draft', projectId: 'p1' } as Thread
    expect(composerCreatesThread(local, workspace)).toBe(false)
    expect(composerCreatesThread(local, { ...workspace, node })).toBe(true)
    expect(composerCreatesThread({ ...local, node }, workspace)).toBe(true)
    expect(composerCreatesThread(local, { ...workspace, localOnly: true })).toBe(true)
    expect(composerCreatesThread({ ...local, localOnly: true }, workspace)).toBe(true)
    expect(composerCreatesThread({ ...local, localOnly: true }, { ...workspace, localOnly: true })).toBe(false)
  })

  it('is made private, or on the other computer, in the one create', async () => {
    const node = 'nod_studio000000000000000000' as never
    const hidden = setup(undefined, { projectId: 'p1', worktreeEnabled: false, localOnly: true })
    await prepareComposerThread(hidden)
    expect(hidden.create).toHaveBeenCalledExactlyOnceWith('p1', { worktreeEnabled: false, localOnly: true })
    const there = setup(undefined, { projectId: `${node}:p1`, worktreeEnabled: false, node })
    await prepareComposerThread(there)
    expect(there.create).toHaveBeenCalledExactlyOnceWith(`${node}:p1`, { worktreeEnabled: false, node })
  })
})
