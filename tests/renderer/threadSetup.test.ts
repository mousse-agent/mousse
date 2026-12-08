import { afterEach, describe, expect, it, vi } from 'vitest'
import { boundSendRefusal, needsSetup, setupRefusalLine } from '../../src/renderer/lib/threadSetup'
import { matchesRememberedChoices } from '../../src/renderer/lib/threadActions'

describe("a new chat's thread setup", () => {
  it('is needed only when there is a model or a mode to set', () => {
    expect(needsSetup({})).toBe(false)
    expect(needsSetup({ permissionMode: 'ask' })).toBe(true)
    expect(needsSetup({ model: { llmProvider: 'claude-subscription', model: 'opus' } })).toBe(true)
  })

  it('says to update an older computer, and otherwise that nothing was sent', () => {
    expect(setupRefusalLine('computer_outdated', 'Studio')).toBe('Update Mousse on Studio to send from here.')
    expect(setupRefusalLine('thread_settings_changed', 'Studio')).toBe("Not sent: couldn't apply your settings on Studio.")
    expect(setupRefusalLine('failed', 'Studio')).toBe("Not sent: couldn't apply your settings on Studio.")
  })

  it('names a bound send the daemon refused, and leaves any other refusal to the usual line', () => {
    expect(boundSendRefusal({ code: 'thread_settings_changed', message: 'changed' })).toBe('Not sent: settings changed. Check and send again.')
    expect(boundSendRefusal({ code: 'computer_outdated', message: 'x', details: { name: 'Studio' } })).toBe('Update Mousse on Studio to send from here.')
    // Files that computer can't take keep its own words: the message without them still goes.
    expect(boundSendRefusal({ code: 'computer_outdated', message: 'Update Mousse on Studio to send it files.', details: { name: 'Studio', key: 'files' } }))
      .toBe('Update Mousse on Studio to send it files.')
    expect(boundSendRefusal({ code: 'thread_busy', message: 'Wait for the current turn to finish.' })).toBeUndefined()
    expect(boundSendRefusal({ code: 'thread_busy', message: 'Wait for the current turn to finish.' }, true)).toBe('Not sent: this chat is busy. Send again when it is free.')
  })
})

describe("the sidebar's New thread", () => {
  const opus = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
  it('reuses an empty thread only while it starts with what its project remembers', () => {
    expect(matchesRememberedChoices({}, undefined)).toBe(true)
    expect(matchesRememberedChoices({ permissionMode: 'full' }, { permissionMode: 'ask' })).toBe(false)
    expect(matchesRememberedChoices({ permissionMode: 'ask', modelOverride: opus }, { permissionMode: 'ask', model: opus })).toBe(true)
    expect(matchesRememberedChoices({ modelOverride: { ...opus, model: 'sonnet' } }, { model: opus })).toBe(false)
    // A thread that leaves the checkout to the default shows the remembered one anyway.
    expect(matchesRememberedChoices({}, { worktreeEnabled: false })).toBe(true)
    expect(matchesRememberedChoices({ worktreeEnabled: true }, { worktreeEnabled: false })).toBe(false)
  })
})

describe("the sidebar's New thread while a send is starting the project's empty thread", () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('opens a fresh empty thread instead of the one the send is starting, before the service lists it started', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { usePendingThreadRows, addPendingThreadRow, pendingThreadRow, dropPendingThreadRows } = await import('../../src/renderer/lib/pendingThreadRows')
    const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
    const empty = { id: 'empty', name: 'New Chat', projectId: 'p', createdAt: '', updatedAt: '', order: 0 } as never
    useAppStore.setState({ profileId: 'default', threads: [empty], activeThreadId: 'empty', projects: [{ id: 'p', name: 'p', path: '/p', createdAt: '', order: 0 }] })
    usePendingThreadRows.setState({ rows: [], rowKeys: new Map() })
    const create = vi.fn(async () => ({ ...(empty as object), id: 'made' }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) } } })
    // Sent from the empty thread, which the send uses: the service has not listed it started yet (its worktree is still made).
    const row = pendingThreadRow({ profileId: 'default', text: 'Plan it', attached: false, shown: empty, reuses: true, workspace: { projectId: 'p' }, threads: [empty] })!
    addPendingThreadRow(row)
    await createAndSelectProjectThread('p')
    expect(create).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().activeThreadId).toBe('made')

    // A send that stopped before it started leaves the empty thread as it was: New thread opens it again.
    dropPendingThreadRows([row.key])
    useAppStore.setState({ threads: [empty], activeThreadId: null })
    await createAndSelectProjectThread('p')
    expect(create).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().activeThreadId).toBe('empty')
  })
})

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

describe("the sidebar's New thread when the remembered model can no longer be used", () => {
  const opus = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
  afterEach(() => { vi.unstubAllGlobals() })

  it('reuses the empty thread, which has the fallback model, instead of making a new one on every click', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { useProviderSnapshotsStore } = await import('../../src/renderer/lib/providerSnapshots')
    const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
    const { model, snapshot } = await import('../providerSnapshotFixture')
    const empty = { id: 'empty', name: 'New Chat', projectId: 'p', createdAt: '', updatedAt: '', order: 0, modelOverride: opus } as never
    // Sonnet was remembered, then hidden: a new thread would start on the profile default, as the empty one did.
    useAppStore.setState({ threads: [empty], projects: [{ id: 'p', name: 'p', path: '/p', createdAt: '', order: 0, newThread: { model: { ...opus, model: 'sonnet' } } }] })
    useProviderSnapshotsStore.setState({ scopes: { 'project:p': { loading: false, snapshots: [snapshot({ models: { entries: [model('opus'), model('sonnet', { hidden: true })], source: 'live' } })] } } })
    const create = vi.fn(async () => ({ ...empty, id: 'made' }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) } } })
    await createAndSelectProjectThread('p')
    await createAndSelectProjectThread('p')
    expect(create).not.toHaveBeenCalled()
    expect(useAppStore.getState().activeThreadId).toBe('empty')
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

  it('keeps the remembered model without waiting, and fetches the listing for next time', async () => {
    const { model, snapshot } = await import('../providerSnapshotFixture')
    const page = await setup(async () => [snapshot({ models: { entries: [model('opus'), model('sonnet')], source: 'live' } })])
    await page.createAndSelectProjectThread('p')
    expect(page.snapshots).toHaveBeenCalledTimes(1)
    expect(page.create).toHaveBeenCalledWith(undefined, 'p', { rememberedChoices: true })
    expect(page.useAppStore.getState().activeThreadId).toBe('made')
  })

  it('never waits for a provider listing that is still being checked', async () => {
    // A first listing can wait on the providers' start-up checks for half a minute; this one never answers.
    const page = await setup(() => new Promise(() => undefined))
    const opened = page.createAndSelectProjectThread('p')
    const result = await Promise.race([opened.then(() => 'opened'), new Promise((resolve) => setTimeout(() => resolve('waited'), 500))])
    expect(result).toBe('opened')
    expect(page.useAppStore.getState().activeThreadId).toBe('made')
  })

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

  it('keeps the remembered model when the listing cannot be read, instead of reusing a thread on another model', async () => {
    const page = await setup(async () => { throw new Error('The service did not answer') })
    await page.createAndSelectProjectThread('p')
    expect(page.create).toHaveBeenCalledTimes(1)
    expect(page.useAppStore.getState().activeThreadId).toBe('made')
  })
})

describe('New thread opens in the project last picked for a new thread', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('follows the last project picked, and starts with none once that project is gone', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { useProviderSnapshotsStore } = await import('../../src/renderer/lib/providerSnapshots')
    const { createAndSelectProjectThread, createAndSelectThread } = await import('../../src/renderer/lib/threadActions')
    const project = { id: 'p', name: 'p', path: '/p', createdAt: '', order: 0 }
    useAppStore.setState({ threads: [], activeThreadId: null, projects: [project], lastNewThreadProjectId: null })
    useProviderSnapshotsStore.setState({ scopes: {} })
    let made = 0
    const create = vi.fn(async (_name?: string, projectId?: string) => ({ id: `t${++made}`, name: '', projectId, createdAt: '', updatedAt: '', order: 0, startedAt: 'x' }) as never)
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) }, providers: { snapshots: vi.fn(async () => []) } } })

    await createAndSelectThread()
    expect(create).toHaveBeenLastCalledWith()
    // A project's New thread (or a project picked in the new chat's composer) is remembered.
    await createAndSelectProjectThread('p')
    expect(useAppStore.getState().lastNewThreadProjectId).toBe('p')
    await createAndSelectThread()
    expect(create).toHaveBeenLastCalledWith(undefined, 'p', { rememberedChoices: true })
    // Choosing no project for a new chat is remembered as well.
    useAppStore.getState().setLastNewThreadProjectId(null)
    await createAndSelectThread()
    expect(create).toHaveBeenLastCalledWith()
    // A removed project is not opened.
    useAppStore.setState({ lastNewThreadProjectId: 'p', projects: [] })
    await createAndSelectThread()
    expect(create).toHaveBeenLastCalledWith()
  })
})

describe("the sidebar's New thread in a project of another computer", () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('opens a draft here whose composer runs on that computer, in that project', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
    const draft = { id: 'draft', name: 'New Chat', createdAt: '', updatedAt: '', order: 0 }
    useAppStore.setState({
      profileId: 'default',
      threads: [],
      activeThreadId: null,
      composerWorkspaceDrafts: {},
      projects: [{ id: 'mac:p', name: 'mac-proj', path: '/Users/me/mac-proj', createdAt: '', order: 0, node: 'mac' }]
    })
    let finish!: (thread: typeof draft) => void
    const create = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) } } })
    const opening = createAndSelectProjectThread('mac:p')
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith())
    expect(useAppStore.getState().activeThreadId).toBeNull()
    expect(useAppStore.getState().composerWorkspaceDrafts.__blank__).toMatchObject({ projectId: 'mac:p', node: 'mac' })
    finish(draft)
    await opening
    const state = useAppStore.getState()
    expect(state.activeThreadId).toBe('draft')
    expect(state.composerWorkspaceDrafts.draft).toMatchObject({ projectId: 'mac:p', node: 'mac' })
  })
})

describe('New thread opens on the computer last picked for a new thread', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  async function setup() {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { createAndSelectThread, createAndSelectNoProjectThread } = await import('../../src/renderer/lib/threadActions')
    const empty = { id: 'empty', name: 'New Chat', createdAt: '', updatedAt: '', order: 0 }
    useAppStore.setState({
      profileId: 'default', threads: [empty as never], activeThreadId: null, composerWorkspaceDrafts: {}, composerDrafts: {},
      lastNewThreadProjectId: null, lastNewThreadNode: null,
      projects: [{ id: 'mac:p', name: 'mac-proj', path: '/Users/me/mac-proj', createdAt: '', order: 0, node: 'mac' }]
    })
    const create = vi.fn(async () => ({ ...empty, id: 'made' }))
    vi.stubGlobal('window', { mousse: { threads: { create, select: vi.fn(async () => undefined) } } })
    return { useAppStore, createAndSelectThread, createAndSelectNoProjectThread, create }
  }

  it('reopens a project of another computer, not a chat here with no project', async () => {
    const page = await setup()
    page.useAppStore.setState({ lastNewThreadProjectId: 'mac:p', lastNewThreadNode: 'mac' })
    await page.createAndSelectThread()
    expect(page.useAppStore.getState().activeThreadId).toBe('empty')
    expect(page.useAppStore.getState().composerWorkspaceDrafts.empty).toMatchObject({ projectId: 'mac:p', node: 'mac' })
  })

  it('reopens that computer with no project while it is listed, and this one once No project is picked here', async () => {
    const page = await setup()
    page.useAppStore.setState({ lastNewThreadNode: 'mac' })
    await page.createAndSelectThread()
    expect(page.useAppStore.getState().composerWorkspaceDrafts.empty).toEqual({ node: 'mac', worktreeEnabled: false })

    // A computer whose projects are not listed here (offline, unpaired) is not opened.
    page.useAppStore.setState({ projects: [], composerWorkspaceDrafts: {}, activeThreadId: null })
    await page.createAndSelectThread()
    expect(page.useAppStore.getState().composerWorkspaceDrafts.empty).toBeUndefined()

    await page.createAndSelectNoProjectThread()
    expect(page.useAppStore.getState().lastNewThreadNode).toBeNull()
  })

  it('No project brings an empty thread set to run on that computer back here', async () => {
    const page = await setup()
    page.useAppStore.setState({ lastNewThreadNode: 'mac' })
    await page.createAndSelectThread()
    expect(page.useAppStore.getState().composerWorkspaceDrafts.empty?.node).toBe('mac')

    await page.createAndSelectNoProjectThread()
    expect(page.useAppStore.getState().activeThreadId).toBe('empty')
    expect(page.useAppStore.getState().composerWorkspaceDrafts.empty).toEqual({ worktreeEnabled: false })
  })
})
