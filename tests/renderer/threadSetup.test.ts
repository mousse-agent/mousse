import { afterEach, describe, expect, it, vi } from 'vitest'

describe('New thread while an empty thread holds a draft', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  // In a project, and without one (New thread with no project remembered).
  it.each([
    ['in a project', 'p'],
    ['without a project', undefined]
  ])('opens a fresh chat %s instead of the drafted one, and reuses it again once the draft is discarded', async (_label, projectId) => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { usePendingThreadRows } = await import('../../src/renderer/lib/pendingThreadRows')
    const { createAndSelectThread } = await import('../../src/renderer/lib/threadActions')
    const drafted = { id: 'drafted', name: 'New Chat', projectId, createdAt: '', updatedAt: '', order: 0 } as never
    useAppStore.setState({
      profileId: 'default', threads: [drafted], activeThreadId: 'drafted', lastNewThreadProjectId: projectId ?? null,
      projects: [{ id: 'p', name: 'p', path: '/p', createdAt: '', order: 0 }], composerDrafts: { drafted: 'half a question' }
    })
    usePendingThreadRows.setState({ rows: [], rowKeys: new Map() })
    const create = vi.fn(async () => ({ ...(drafted as object), id: 'made' }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) } } })
    await createAndSelectThread()
    expect(create).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().activeThreadId).toBe('made')
    expect(useAppStore.getState().composerDrafts.drafted).toBe('half a question')

    useAppStore.setState({ threads: [drafted], activeThreadId: null, composerDrafts: {} })
    await createAndSelectThread()
    expect(create).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().activeThreadId).toBe('drafted')
  })
})

describe("the sidebar's New thread before the project's provider listing has loaded", () => {
  const opus = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
  afterEach(() => { vi.unstubAllGlobals() })

  async function setup(listing: () => Promise<unknown>) {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { useProviderSnapshotsStore } = await import('../../src/renderer/lib/providerSnapshots')
    const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
    const empty = { id: 'empty', name: 'New Chat', projectId: 'p', createdAt: '', updatedAt: '', order: 0, modelOverride: opus } as never
    // Sonnet is remembered for the project; the empty thread is on Opus.
    useAppStore.setState({ threads: [empty], activeThreadId: null, projects: [{ id: 'p', name: 'p', path: '/p', createdAt: '', order: 0, newThread: { model: { ...opus, model: 'sonnet' } } }] })
    useProviderSnapshotsStore.setState({ scopes: {} })
    const snapshots = vi.fn(listing)
    const create = vi.fn(async () => ({ ...(empty as object), id: 'made', modelOverride: { ...opus, model: 'sonnet' } }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) }, providers: { snapshots } } })
    return { useAppStore, createAndSelectProjectThread, create, snapshots }
  }

  it('keeps a newer copy of the new thread, and does nothing for a profile switched away from meanwhile', async () => {
    const page = await setup(() => new Promise(() => undefined))
    let finish!: (thread: unknown) => void
    page.create.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }) as never)
    const opened = page.createAndSelectProjectThread('p')
    await vi.waitFor(() => expect(page.create).toHaveBeenCalledOnce())
    // The service pushes the new thread with a later change before the create answers.
    const pushed = { id: 'made', name: 'Renamed already', projectId: 'p', createdAt: '', updatedAt: '', order: -1 }
    page.useAppStore.getState().upsertThread(pushed as never)
    finish({ ...pushed, name: 'New Chat' })
    await opened
    expect(page.useAppStore.getState().threads.find((entry) => entry.id === 'made')?.name).toBe('Renamed already')

    const later = await setup(() => new Promise(() => undefined))
    let answer!: (thread: unknown) => void
    later.create.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }) as never)
    const switching = later.createAndSelectProjectThread('p')
    await vi.waitFor(() => expect(later.create).toHaveBeenCalledOnce())
    later.useAppStore.getState().activateProfile('another-profile')
    answer({ id: 'late', name: 'New Chat', projectId: 'p', createdAt: '', updatedAt: '', order: 0 })
    await switching
    expect(later.useAppStore.getState().threads).toEqual([])
    expect(later.useAppStore.getState().activeThreadId).toBeNull()
  })
})

describe('Quick chat', () => {
  const opus = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
  const sonnet = { ...opus, model: 'sonnet', effort: 'high' }
  afterEach(() => { vi.unstubAllGlobals() })

  it('starts a thread with no project on the model used last, reuses only an empty one on it, and leaves where New thread goes', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { usePendingThreadRows } = await import('../../src/renderer/lib/pendingThreadRows')
    const { createAndSelectQuickChat } = await import('../../src/renderer/lib/threadActions')
    // Empty threads it must not reuse: one with no project on another model (Sonnet at another effort counts as another),
    // and one in a project on the right model.
    const otherModel = { id: 'other-model', name: 'New Chat', createdAt: '', updatedAt: '', order: 0, modelOverride: opus }
    const otherEffort = { id: 'other-effort', name: 'New Chat', createdAt: '', updatedAt: '', order: 0, modelOverride: { ...sonnet, effort: 'low' } }
    const inProject = { id: 'in-project', name: 'New Chat', projectId: 'p', createdAt: '', updatedAt: '', order: 0, modelOverride: sonnet }
    // On the right model, but its composer picked another model, or a project, before a send: left as they are.
    const pickedOpus = { id: 'picked-opus', name: 'New Chat', createdAt: '', updatedAt: '', order: 0, modelOverride: sonnet }
    const pickedProject = { id: 'picked-project', name: 'New Chat', createdAt: '', updatedAt: '', order: 0, modelOverride: sonnet }
    const staged = { 'picked-opus': { worktreeEnabled: false, model: opus }, 'picked-project': { projectId: 'p', worktreeEnabled: false } }
    useAppStore.setState({
      profileId: 'default', threads: [otherModel, otherEffort, inProject, pickedOpus, pickedProject] as never, activeThreadId: null, composerDrafts: {},
      composerWorkspaceDrafts: staged, lastUsedModel: sonnet,
      lastNewThreadProjectId: 'p', projects: [{ id: 'p', name: 'p', path: '/p', createdAt: '', order: 0 }]
    })
    usePendingThreadRows.setState({ rows: [], rowKeys: new Map() })
    const create = vi.fn(async () => ({ id: 'made', name: 'New Chat', createdAt: '', updatedAt: '', order: 0, modelOverride: sonnet }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) } } })

    await createAndSelectQuickChat()
    // No project (so no Git): the service starts a new thread on the profile's last-used model.
    expect(create).toHaveBeenCalledExactlyOnceWith()
    expect(useAppStore.getState().activeThreadId).toBe('made')
    expect(useAppStore.getState().lastNewThreadProjectId).toBe('p')
    expect(useAppStore.getState().composerWorkspaceDrafts['picked-project']).toEqual(staged['picked-project'])

    useAppStore.setState({ activeThreadId: null })
    await createAndSelectQuickChat()
    expect(create).toHaveBeenCalledOnce()
    expect(useAppStore.getState().activeThreadId).toBe('made')

    // Before the settings are read the model used last is not known: a new one is made rather than waiting for them.
    useAppStore.setState({ activeThreadId: null, lastUsedModel: undefined })
    await createAndSelectQuickChat()
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('a private thread and /new show at once too, before their thread is made', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { createAndSelectPrivateThread, startAnotherChat } = await import('../../src/renderer/lib/threadActions')
    const started = { id: 'started', name: 'Started', createdAt: '', updatedAt: '', startedAt: '2026-01-01T00:00:00.000Z', order: 0 }
    const made: Array<(thread: unknown) => void> = []
    const create = vi.fn(() => new Promise((resolve) => { made.push(resolve) }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) } } })
    useAppStore.setState({
      profileId: 'default', threads: [started] as never, activeThreadId: 'started', composerDrafts: {}, composerWorkspaceDrafts: {}, projects: [], privateThreadExpiry: '24h'
    })

    const secret = createAndSelectPrivateThread()
    await vi.waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith(undefined, undefined, { localOnly: true }))
    expect(useAppStore.getState().activeThreadId).toBeNull()
    expect(useAppStore.getState().composerWorkspaceDrafts.__blank__).toMatchObject({ localOnly: true, expiryFromPrivateDefault: true })
    made[0]!({ ...started, id: 'secret', name: 'New Chat', startedAt: undefined, localOnly: true })
    await secret
    expect(useAppStore.getState().activeThreadId).toBe('secret')
    expect(useAppStore.getState().composerWorkspaceDrafts.secret).toMatchObject({ localOnly: true })

    const named = startAnotherChat('Release notes', undefined)
    await vi.waitFor(() => expect(create).toHaveBeenLastCalledWith('Release notes', undefined, undefined))
    expect(useAppStore.getState().activeThreadId).toBeNull()
    made[1]!({ ...started, id: 'named', name: 'Release notes', startedAt: undefined })
    await named
    expect(useAppStore.getState().activeThreadId).toBe('named')
  })
})
