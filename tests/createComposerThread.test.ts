import { describe, expect, it, vi } from 'vitest'
import type { Thread } from '../src/shared/types'

// What the person is told, as the toast would show it.
const toasts = vi.hoisted(() => [] as Array<{ message?: string; tone?: string }>)
vi.mock('../src/renderer/components/ui/Toast', () => ({ showToast: (input: { message?: string; tone?: string }) => toasts.push(input) }))
import { createComposerThread, prepareComposerThread } from '../src/renderer/lib/createComposerThread'
import { isNewEmptyThread } from '../src/renderer/lib/newThread'

describe('blank composer thread creation', () => {
  const thread = { id: 'created-thread' } as Thread

  it('does not activate or send after the user navigates while creation is pending', async () => {
    const activate = vi.fn()
    const select = vi.fn()
    const id = await createComposerThread({ create: async () => thread, stillVisible: () => false, activate, select })
    expect(id).toBeNull()
    expect(activate).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
  })

  it('does not send if selection completes after another navigation', async () => {
    let visible = true
    const id = await createComposerThread({
      create: async () => thread,
      stillVisible: () => visible,
      activate: vi.fn(),
      select: async () => { visible = false }
    })
    expect(id).toBeNull()
  })
})

describe('blank composer workspace selection', () => {
  function setup(thread?: Thread) {
    return {
      thread,
      workspace: { projectId: 'project-a', worktreeEnabled: true },
      create: vi.fn(async (projectId: string | undefined, opts: { worktreeEnabled: boolean }) => ({ id: 'created', projectId, ...opts } as Thread)),
      setWorktreeEnabled: vi.fn(async (id: string, enabled: boolean) => ({ ...thread, id, worktreeEnabled: enabled } as Thread)),
      update: vi.fn(), activate: vi.fn(), select: vi.fn(async () => {}), stillVisible: () => true
    }
  }

  it('lists a chat for a send only in the same create that gives it the shown mode, so a retry after a failed setup keeps that mode', async () => {
    const shown = { model: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, permissionMode: 'ask' as const }
    // What the service makes: the thread exactly as asked, already listed.
    const deps = {
      ...setup(),
      started: true,
      shown,
      create: vi.fn(async (projectId: string | undefined, opts: object) => ({ id: 'created', projectId, startedAt: '2026-11-10T00:00:00Z', ...opts } as unknown as Thread)),
      select: vi.fn(async () => { throw new Error('The service did not answer') })
    }
    await expect(prepareComposerThread(deps)).rejects.toThrow('The service did not answer')
    // One call made it listed and gave it the mode: nothing was left to set between them.
    expect(deps.create).toHaveBeenCalledTimes(1)
    expect(deps.create).toHaveBeenCalledWith('project-a', { worktreeEnabled: true, started: true, ...shown })
    const made = deps.activate.mock.calls[0][0] as Thread
    // The retry sees a started thread, so it skips the new-chat setup and sends on it, in the mode it was made with.
    expect(isNewEmptyThread(made.id, made, 0)).toBe(false)
    expect(made.permissionMode).toBe('ask')
    expect(made.modelOverride ?? (made as unknown as { model: unknown }).model).toEqual(shown.model)
  })

  it('does not send or update another view after navigation during the worktree request', async () => {
    const deps = setup({ id: 'draft', projectId: 'project-a' } as Thread)
    let visible = true
    deps.stillVisible = () => visible
    deps.setWorktreeEnabled.mockImplementation(async (id, enabled) => {
      visible = false
      return { ...deps.thread, id, worktreeEnabled: enabled } as Thread
    })
    expect(await prepareComposerThread(deps)).toBeNull()
    expect(deps.setWorktreeEnabled).toHaveBeenCalledWith('draft', true)
    expect(deps.update).not.toHaveBeenCalled()
  })

  it('propagates project-draft creation failure without changing the current draft', async () => {
    const deps = setup({ id: 'old', projectId: 'project-b' } as Thread)
    deps.create.mockRejectedValue(new Error('Disk full'))
    await expect(prepareComposerThread(deps)).rejects.toThrow('Disk full')
    expect(deps.activate).not.toHaveBeenCalled()
    expect(deps.select).not.toHaveBeenCalled()
    expect(deps.update).not.toHaveBeenCalled()
  })

  it('keeps the newly activated project draft available when selection fails', async () => {
    const deps = setup({ id: 'old', projectId: 'project-b' } as Thread)
    deps.select.mockRejectedValue(new Error('Selection unavailable'))
    await expect(prepareComposerThread(deps)).rejects.toThrow('Selection unavailable')
    expect(deps.activate).toHaveBeenCalledWith(expect.objectContaining({ id: 'created', projectId: 'project-a' }))
  })

  it('keeps the draft recoverable when the worktree request fails', async () => {
    const deps = setup({ id: 'draft', projectId: 'project-a' } as Thread)
    deps.setWorktreeEnabled.mockRejectedValue(new Error('Workspace is locked'))
    await expect(prepareComposerThread(deps)).rejects.toThrow('Workspace is locked')
    expect(deps.create).not.toHaveBeenCalled()
    expect(deps.activate).not.toHaveBeenCalled()
  })
})

describe('blank composer thread on another computer', () => {
  const node = 'nod_studio000000000000000000' as never
  const remoteProject = `${node}:project-there`
  function setup(thread?: Thread, workspace: { projectId?: string; worktreeEnabled: boolean; node?: typeof node } = { projectId: remoteProject, worktreeEnabled: true, node }) {
    return {
      thread,
      workspace,
      create: vi.fn(async (projectId: string | undefined, opts: { worktreeEnabled: boolean; node?: string }) => ({ id: `${opts.node ?? ''}:created`, projectId, node: opts.node, ...opts } as Thread)),
      setWorktreeEnabled: vi.fn(async (id: string, enabled: boolean) => ({ ...thread, id, worktreeEnabled: enabled } as Thread)),
      update: vi.fn(), activate: vi.fn(), select: vi.fn(async () => {}), stillVisible: () => true
    }
  }

  it('does not send a local empty thread to the other computer, nor the other way round', async () => {
    const local = setup({ id: 'local-draft', projectId: remoteProject } as Thread)
    await prepareComposerThread(local)
    expect(local.create).toHaveBeenCalled()
    const back = setup({ id: `${node}:draft`, node, projectId: 'project-a' } as Thread, { projectId: 'project-a', worktreeEnabled: false })
    await prepareComposerThread(back)
    expect(back.create).toHaveBeenCalledWith('project-a', { worktreeEnabled: false })
  })

  it('keeps the old chat when the computer refuses the new one', async () => {
    const deps = setup({ id: 'local-draft' } as Thread)
    deps.create.mockRejectedValue(Object.assign(new Error('Studio is offline.'), { code: 'computer_offline' }))
    await expect(prepareComposerThread(deps)).rejects.toThrow('Studio is offline.')
    expect(deps.activate).not.toHaveBeenCalled()
    expect(deps.select).not.toHaveBeenCalled()
  })
})

describe('a private new chat (issue #672)', () => {
  const base = (thread?: Thread) => ({
    thread,
    setWorktreeEnabled: vi.fn(),
    update: vi.fn(),
    stillVisible: () => true,
    activate: vi.fn(),
    select: vi.fn(async () => {})
  })

  it('creates the thread private, on this computer, and never reuses an empty draft of the other mode', async () => {
    const create = vi.fn(async () => ({ id: 'private-1', localOnly: true }) as Thread)
    const shared = { id: 'draft', projectId: 'p1', worktreeEnabled: false } as Thread
    await prepareComposerThread({ ...base(shared), create, workspace: { projectId: 'p1', worktreeEnabled: false, localOnly: true } })
    expect(create).toHaveBeenCalledWith('p1', { worktreeEnabled: false, localOnly: true })

    create.mockClear()
    const privateDraft = { id: 'draft-2', projectId: 'p1', worktreeEnabled: false, localOnly: true } as Thread
    expect(await prepareComposerThread({ ...base(privateDraft), create, workspace: { projectId: 'p1', worktreeEnabled: false, localOnly: true } })).toBe('draft-2')
    await prepareComposerThread({ ...base(privateDraft), create, workspace: { projectId: 'p1', worktreeEnabled: false } })
    expect(create).toHaveBeenCalledWith('p1', { worktreeEnabled: false })
  })
})
