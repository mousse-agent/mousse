import { describe, expect, it, vi } from 'vitest'
import type { Thread } from '../src/shared/types'

// What the person is told, as the toast would show it.
const toasts = vi.hoisted(() => [] as Array<{ message?: string; tone?: string }>)
vi.mock('../src/renderer/components/ui/Toast', () => ({ showToast: (input: { message?: string; tone?: string }) => toasts.push(input) }))
import { composerCreatesThread, createComposerThread, prepareComposerThread } from '../src/renderer/lib/createComposerThread'
import { isNewEmptyThread } from '../src/renderer/lib/newThread'

describe('blank composer thread creation', () => {
  const thread = { id: 'created-thread' } as Thread
  it('creates and activates the exact thread before selecting it for the send', async () => {
    const calls: string[] = []
    const id = await createComposerThread({
      create: async () => { calls.push('create'); return thread },
      stillVisible: () => true,
      activate: (created) => { calls.push(`activate:${created.id}`) },
      select: async (selected) => { calls.push(`select:${selected}`) }
    })
    expect(id).toBe(thread.id)
    expect(calls).toEqual(['create', 'activate:created-thread', 'select:created-thread'])
  })

  it('sends the first message to a new thread on another computer without waiting for it to open', async () => {
    const remote = { id: 'nod_mac:thread-1', node: 'nod_mac' } as Thread
    // Opening never finishes here, and the send still goes ahead.
    const select = vi.fn(() => new Promise<void>(() => {}))
    const id = await createComposerThread({ create: async () => remote, stillVisible: () => true, activate: vi.fn(), select })
    expect(id).toBe(remote.id)
    expect(select).toHaveBeenCalledWith(remote.id)
    // A failed open is not a failed send.
    await expect(createComposerThread({
      create: async () => remote, stillVisible: () => true, activate: vi.fn(),
      select: async () => { throw new Error('peer_offline') }
    })).resolves.toBe(remote.id)
  })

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

  it('passes the chosen project and worktree into creation before selection', async () => {
    const deps = setup()
    expect(await prepareComposerThread(deps)).toBe('created')
    expect(deps.create).toHaveBeenCalledWith('project-a', { worktreeEnabled: true })
    expect(deps.activate).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project-a', worktreeEnabled: true }))
    expect(deps.select).toHaveBeenCalledWith('created')
  })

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

  it('applies settings picked before the draft had a thread id', async () => {
    const existing = setup({ id: 'draft', projectId: 'project-a', worktreeEnabled: true, permissionMode: 'ask' } as Thread)
    const shown = { permissionMode: 'accept_edits' as const }
    const workspace = { ...existing.workspace, ...shown }
    expect(await prepareComposerThread({ ...existing, workspace, shown, picked: ['permissionMode'], started: true })).toBe('created')
    expect(existing.create).toHaveBeenCalledExactlyOnceWith('project-a', {
      worktreeEnabled: true, started: true, permissionMode: 'accept_edits', picked: ['permissionMode']
    })
  })

  it('creates the thread started only when a message is being sent with it', async () => {
    const sending = { ...setup(), started: true }
    await prepareComposerThread(sending)
    expect(sending.create).toHaveBeenCalledWith('project-a', { worktreeEnabled: true, started: true })

    const pickOnly = setup()
    await prepareComposerThread(pickOnly)
    expect(pickOnly.create).toHaveBeenCalledWith('project-a', { worktreeEnabled: true })
  })

  it('creates a draft in the chosen project instead of sending to the original project', async () => {
    const deps = setup({ id: 'old', projectId: 'project-b' } as Thread)
    expect(await prepareComposerThread(deps)).toBe('created')
    expect(deps.setWorktreeEnabled).not.toHaveBeenCalled()
  })

  it('updates the existing project draft and waits for its worktree flag', async () => {
    const deps = setup({ id: 'draft', projectId: 'project-a' } as Thread)
    expect(await prepareComposerThread(deps)).toBe('draft')
    expect(deps.setWorktreeEnabled).toHaveBeenCalledWith('draft', true)
    expect(deps.update).toHaveBeenCalledWith(expect.objectContaining({ worktreeEnabled: true }))
    expect(deps.create).not.toHaveBeenCalled()
  })

  it('does not enable an isolated worktree without a project', async () => {
    const deps = { ...setup(), workspace: { projectId: undefined, worktreeEnabled: true } }
    await prepareComposerThread(deps)
    expect(deps.create).toHaveBeenCalledWith(undefined, { worktreeEnabled: false })
  })

  it('records worktree off on an existing project draft that never chose', async () => {
    const deps = { ...setup({ id: 'draft', projectId: 'project-a' } as Thread), workspace: { projectId: 'project-a', worktreeEnabled: false } }
    expect(await prepareComposerThread(deps)).toBe('draft')
    expect(deps.setWorktreeEnabled).toHaveBeenCalledWith('draft', false)
  })

  it('leaves an already configured project draft unchanged', async () => {
    const deps = setup({ id: 'draft', projectId: 'project-a', worktreeEnabled: true } as Thread)
    expect(await prepareComposerThread(deps)).toBe('draft')
    expect(deps.create).not.toHaveBeenCalled()
    expect(deps.setWorktreeEnabled).not.toHaveBeenCalled()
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

  it('does not start a workspace mutation once the original composer is no longer visible', async () => {
    const deps = setup()
    deps.stillVisible = () => false
    expect(await prepareComposerThread(deps)).toBeNull()
    expect(deps.create).not.toHaveBeenCalled()
    expect(deps.setWorktreeEnabled).not.toHaveBeenCalled()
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

  it('creates the chat on the picked computer, in its project, and then selects it like any thread', async () => {
    const deps = setup({ id: 'local-draft' } as Thread)
    expect(await prepareComposerThread(deps)).toBe(`${node}:created`)
    expect(deps.create).toHaveBeenCalledWith(remoteProject, { worktreeEnabled: true, node })
    expect(deps.activate).toHaveBeenCalledWith(expect.objectContaining({ node }))
    expect(deps.select).toHaveBeenCalledWith(`${node}:created`)
  })

  it('creates a chat without a project on that computer', async () => {
    const deps = setup(undefined, { worktreeEnabled: true, node })
    await prepareComposerThread(deps)
    expect(deps.create).toHaveBeenCalledWith(undefined, { worktreeEnabled: false, node })
  })

  it('does not send a local empty thread to the other computer, nor the other way round', async () => {
    const local = setup({ id: 'local-draft', projectId: remoteProject } as Thread)
    await prepareComposerThread(local)
    expect(local.create).toHaveBeenCalled()
    const back = setup({ id: `${node}:draft`, node, projectId: 'project-a' } as Thread, { projectId: 'project-a', worktreeEnabled: false })
    await prepareComposerThread(back)
    expect(back.create).toHaveBeenCalledWith('project-a', { worktreeEnabled: false })
  })

  it('makes a thread here with the shown model and mode, and leaves them to be set afterwards on another computer', async () => {
    const shown = { model: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, permissionMode: 'ask' as const }
    const here = setup(undefined, { projectId: 'project-a', worktreeEnabled: true })
    await prepareComposerThread({ ...here, shown })
    expect(here.create).toHaveBeenCalledWith('project-a', { worktreeEnabled: true, ...shown })
    const there = setup(undefined)
    await prepareComposerThread({ ...there, shown })
    expect(there.create).toHaveBeenCalledWith(remoteProject, { worktreeEnabled: true, node })
  })

  it('reuses an empty chat that is already on the picked computer and in its project', async () => {
    const deps = setup({ id: `${node}:draft`, node, projectId: remoteProject, worktreeEnabled: true } as Thread)
    expect(await prepareComposerThread(deps)).toBe(`${node}:draft`)
    expect(deps.create).not.toHaveBeenCalled()
    expect(deps.setWorktreeEnabled).not.toHaveBeenCalled()
  })

  it.each([
    ['is offline', Object.assign(new Error('Studio is offline.'), { code: 'computer_offline' }), 'Studio is offline.'],
    ['runs an older Mousse', Object.assign(new Error('Update Mousse on Studio to use threads.setExpiry.'), { code: 'computer_outdated' }), 'Update Mousse on Studio'],
    ['refuses the expiry', Object.assign(new Error('expiresAt must be in the future'), { code: 'invalid_params' }), 'expiresAt must be in the future']
  ])('says the new chat will not archive itself when that computer %s, and still sends to it', async (_label, error, reason) => {
    toasts.length = 0
    const setExpiry = vi.fn(async () => { throw error })
    const deps = { ...setup(undefined, { projectId: remoteProject, worktreeEnabled: true, node, expiryMs: 60_000 } as never), setExpiry }
    expect(await prepareComposerThread(deps)).toBe(`${node}:created`)
    expect(setExpiry).toHaveBeenCalledWith(`${node}:created`, expect.any(String), false)
    expect(deps.select).toHaveBeenCalledWith(`${node}:created`)
    expect(toasts).toEqual([expect.objectContaining({ tone: 'error', message: expect.stringContaining('This chat won’t archive itself.') })])
    expect(toasts[0]!.message).toContain(reason)
  })

  it.each([
    ['its reply was lost', 'outcome_uncertain'],
    ['it did not answer in time', 'computer_slow']
  ])('says the expiry may have been set, and where to check, when %s', async (_label, code) => {
    toasts.length = 0
    const setExpiry = vi.fn(async () => { throw Object.assign(new Error('Studio did not confirm this. It may have happened.'), { code }) })
    const deps = { ...setup(undefined, { projectId: remoteProject, worktreeEnabled: true, node, expiryMs: 60_000 } as never), setExpiry }
    expect(await prepareComposerThread(deps)).toBe(`${node}:created`)
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.message).toMatch(/didn’t confirm when this chat archives itself\. The bar above the chat shows it if it was set\./)
    expect(toasts[0]!.message).not.toContain('won’t archive itself')
  })

  it('says an empty chat used again keeps its earlier expiry when that computer refuses the new one', async () => {
    toasts.length = 0
    const earlier = new Date(Date.now() + 3_600_000).toISOString()
    const draft = { id: `${node}:draft`, node, projectId: remoteProject, worktreeEnabled: true, expiresAt: earlier } as Thread
    const setExpiry = vi.fn(async () => { throw Object.assign(new Error('Studio is offline.'), { code: 'computer_offline' }) })
    const deps = { ...setup(draft, { projectId: remoteProject, worktreeEnabled: true, node, expiryMs: 60_000 } as never), setExpiry }
    expect(await prepareComposerThread(deps)).toBe(`${node}:draft`)
    expect(setExpiry).toHaveBeenCalledWith(`${node}:draft`, expect.any(String), false)
    expect(toasts).toEqual([expect.objectContaining({ tone: 'error', message: 'This chat still archives at its earlier time. Studio is offline.' })])
  })

  it('tells nothing when that computer sets the expiry', async () => {
    toasts.length = 0
    const deps = { ...setup(undefined, { projectId: remoteProject, worktreeEnabled: true, node, expiryMs: 60_000 } as never), setExpiry: vi.fn(async (id: string) => ({ id, node } as Thread)) }
    await prepareComposerThread(deps)
    expect(toasts).toEqual([])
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

describe('a new chat that deletes itself (issue #672)', () => {
  it('creates it with an expiry counted from now, and gives a reused draft the same', async () => {
    const create = vi.fn(async () => ({ id: 'timed' }) as Thread)
    const setExpiry = vi.fn(async () => ({ id: 'draft' }) as Thread)
    const now = () => Date.parse('2026-11-06T12:00:00.000Z')
    const deps = { setWorktreeEnabled: vi.fn(), update: vi.fn(), stillVisible: () => true, activate: vi.fn(), select: vi.fn(async () => {}), create, setExpiry, now }
    await prepareComposerThread({ ...deps, workspace: { worktreeEnabled: false, expiryMs: 3_600_000, expiryStopsRun: true } })
    expect(create).toHaveBeenCalledWith(undefined, { worktreeEnabled: false, expiresAt: '2026-11-06T13:00:00.000Z', expiryStopsRun: true })
    await prepareComposerThread({ ...deps, thread: { id: 'draft', worktreeEnabled: false } as Thread, workspace: { worktreeEnabled: false, expiryMs: 3_600_000 } })
    expect(setExpiry).toHaveBeenCalledWith('draft', '2026-11-06T13:00:00.000Z', false)
  })

  it('on another computer, sets the expiry there right after creating the chat, which then opens with it', async () => {
    const node = 'nod_studio000000000000000000' as never
    const created = { id: `${node}:timed`, node } as Thread
    const create = vi.fn(async () => created)
    const setExpiry = vi.fn(async (id: string, expiresAt: string, stopsRun: boolean) => ({ ...created, id, expiresAt, ...(stopsRun ? { expiryStopsRun: true } : {}) }) as Thread)
    const activate = vi.fn()
    const now = () => Date.parse('2026-11-06T12:00:00.000Z')
    const deps = { setWorktreeEnabled: vi.fn(), update: vi.fn(), stillVisible: () => true, activate, select: vi.fn(async () => {}), create, setExpiry, now }
    await prepareComposerThread({ ...deps, workspace: { worktreeEnabled: false, node, expiryMs: 3_600_000, expiryStopsRun: true } })
    // That computer's `threads.create` takes no expiry; `threads.setExpiry` does, with the new chat's id.
    expect(create).toHaveBeenCalledWith(undefined, { worktreeEnabled: false, node })
    expect(setExpiry).toHaveBeenCalledWith(created.id, '2026-11-06T13:00:00.000Z', true)
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({ id: created.id, expiresAt: '2026-11-06T13:00:00.000Z', expiryStopsRun: true }))

    // It fails there: the chat is still made and opened, so its message is sent, without the expiry.
    setExpiry.mockRejectedValueOnce(new Error('peer_offline'))
    vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
    await expect(prepareComposerThread({ ...deps, workspace: { worktreeEnabled: false, node, expiryMs: 3_600_000 } })).resolves.toBe(created.id)
    expect(activate).toHaveBeenLastCalledWith(created)
  })

  it('on another computer, still sends to an empty chat used again when its expiry is refused there', async () => {
    const node = 'nod_studio000000000000000000' as never
    const draft = { id: `${node}:draft`, node, worktreeEnabled: false } as Thread
    const setExpiry = vi.fn(async () => { throw new Error('Update Mousse on Studio to do this.') })
    const update = vi.fn()
    const deps = { setWorktreeEnabled: vi.fn(), update, stillVisible: () => true, activate: vi.fn(), select: vi.fn(async () => {}), create: vi.fn(), setExpiry }
    vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
    await expect(prepareComposerThread({ ...deps, thread: draft, workspace: { worktreeEnabled: false, node, expiryMs: 3_600_000 } })).resolves.toBe(draft.id)
    expect(setExpiry).toHaveBeenCalledWith(draft.id, expect.any(String), false)
    expect(deps.create).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })
})

describe('a new worktree from another branch', () => {
  const deps = (create: ReturnType<typeof vi.fn>) => ({
    create, setWorktreeEnabled: vi.fn(), update: vi.fn(), stillVisible: () => true, activate: vi.fn(), select: async () => {}
  })

  it('is created as a new thread carrying the branch, never set on a reused draft', async () => {
    const create = vi.fn(async () => ({ id: 'fresh' }) as Thread)
    const draft = { id: 'draft', projectId: 'p1', worktreeEnabled: true } as Thread
    await prepareComposerThread({ ...deps(create), thread: draft, workspace: { projectId: 'p1', worktreeEnabled: true, baseBranch: 'feat/x' } })
    expect(create).toHaveBeenCalledWith('p1', { worktreeEnabled: true, baseBranch: 'feat/x' })
  })

  it('sends no branch for the current checkout, so an older daemon behaves the same', async () => {
    const create = vi.fn(async () => ({ id: 'fresh' }) as Thread)
    await prepareComposerThread({ ...deps(create), workspace: { projectId: 'p1', worktreeEnabled: false, baseBranch: 'feat/x' } })
    expect(create).toHaveBeenLastCalledWith('p1', { worktreeEnabled: false })
  })

  it('carries the branch to another computer, which makes the new thread there', async () => {
    const create = vi.fn(async () => ({ id: 'fresh' }) as Thread)
    const draft = { id: 'draft', projectId: 'p1', worktreeEnabled: true, node: 'nod_mac' } as Thread
    await prepareComposerThread({ ...deps(create), thread: draft, workspace: { projectId: 'p1', worktreeEnabled: true, node: 'nod_mac' as never, baseBranch: 'feat/x' } })
    expect(create).toHaveBeenLastCalledWith('p1', { worktreeEnabled: true, node: 'nod_mac', baseBranch: 'feat/x' })
  })
})

describe('whether a send makes a new thread', () => {
  const empty = { projectId: 'p' }
  it('reuses the empty thread only where the chat runs, and never for a worktree from another branch', () => {
    expect(composerCreatesThread(empty, { projectId: 'p', worktreeEnabled: true })).toBe(false)
    expect(composerCreatesThread(undefined, { projectId: 'p' })).toBe(true)
    expect(composerCreatesThread(empty, { projectId: 'q' })).toBe(true)
    expect(composerCreatesThread(empty, { projectId: 'p', localOnly: true })).toBe(true)
    // Another base branch: only a new thread can carry it (the composer shows that thread's choices).
    expect(composerCreatesThread(empty, { projectId: 'p', worktreeEnabled: true, baseBranch: 'feature' })).toBe(true)
    // A base branch counts only for a new worktree, on this computer or another.
    expect(composerCreatesThread(empty, { projectId: 'p', worktreeEnabled: false, baseBranch: 'feature' })).toBe(false)
    expect(composerCreatesThread({ ...empty, node: 'nod_mac' }, { projectId: 'p', worktreeEnabled: true, node: 'nod_mac' as never, baseBranch: 'feature' })).toBe(true)
  })
})
