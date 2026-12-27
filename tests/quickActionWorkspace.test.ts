import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceBusyError, executeQuickAction, quickActionRefused } from '../src/renderer/lib/executeQuickAction'
import { isComposerWorkspaceLocked, isWorkspacePending, workspacePendingKey } from '../src/renderer/lib/newThread'
import { createQuickAction } from '../src/renderer/lib/quickActions'
import { useAppStore } from '../src/renderer/stores/appStore'
import { NO_COMPUTERS, useComputersStore } from '../src/renderer/lib/computers'
import type { Thread } from '../src/shared/types'

const thread = (patch: Partial<Thread>): Thread => ({
  id: 't1', name: 'New Thread', order: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...patch
}) as Thread

const action = createQuickAction({ label: 'Review', kind: 'send-current', payload: 'Review this', isBuiltIn: false })

function stubMousse(created?: Thread, defaultMode = 'accept_edits') {
  // Made as the daemon makes it: with the model and permission mode it is given.
  const create = vi.fn(async (_name?: string, _projectId?: string, opts?: { permissionMode?: Thread['permissionMode']; model?: Thread['modelOverride'] }) => ({ ...created!, ...(opts?.model ? { modelOverride: opts.model } : {}), ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}) }))
  const setWorktreeEnabled = vi.fn(async (id: string, enabled: boolean) => thread({ id, projectId: 'p', worktreeEnabled: enabled }))
  const select = vi.fn(async () => undefined)
  const sendToThread = vi.fn(async () => ({ queued: false }))
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => undefined },
    mousse: {
      threads: { create, setWorktreeEnabled, select, get: vi.fn(async () => null) },
      orchestrator: { sendToThread, send: vi.fn() },
      settings: { get: vi.fn(async () => ({ permissions: { defaultMode } })) }
    }
  })
  return { create, setWorktreeEnabled, select, sendToThread }
}

afterEach(() => {
  vi.unstubAllGlobals()
  useComputersStore.setState(NO_COMPUTERS)
  useAppStore.setState({
    profileId: 'default', activeThreadId: null, pendingPromptSends: {}, turnStates: {}, threads: [], messages: [], composerWorkspaceDrafts: {}, workspacePending: {}, projects: [],
    newThreadPicks: { byComputer: {}, latest: {} }
  })
})

it('does not open a local terminal for a project action on an unstarted remote draft', async () => {
  const node = 'nod_remote' as import('../src/shared/net').NodeId
  const projectId = `${node}:p`
  const command = createQuickAction({ label: 'Run tests', kind: 'bash', payload: 'echo checked', projectId })
  useAppStore.setState({
    activeThreadId: 't1',
    threads: [thread({})],
    composerWorkspaceDrafts: { t1: { node, projectId, worktreeEnabled: false } }
  })
  const open = vi.spyOn(useAppStore.getState(), 'addProjectTerminalTab').mockImplementation(() => {
    throw new Error('Opened a local terminal')
  })
  try {
    await expect(executeQuickAction(command, 'default')).rejects.toThrow('Start the thread on that computer')
    expect(open).not.toHaveBeenCalled()
  } finally {
    open.mockRestore()
  }
})

describe('from a chat on a computer this one may only read', () => {
  const node = 'nod_remote' as import('../src/shared/net').NodeId
  const there = { threads: [thread({ id: `${node}:t1`, node, projectId: `${node}:p`, startedAt: '2026-01-01T00:00:00Z' })], activeThreadId: `${node}:t1` }
  const draft = { threads: [thread({})], activeThreadId: 't1', composerWorkspaceDrafts: { t1: { node, projectId: `${node}:p`, worktreeEnabled: false } } }
  const readOnly = () => useComputersStore.setState({ devices: [{ node, name: 'Mac mini', kind: 'computer', state: 'open', there: { kind: 'level', level: 'read', isMe: false, raise: [], ask: { state: 'none' } } }] } as never)

  it.each([
    ['send-current', 'its thread', there],
    ['send-new-chat', 'its thread', there],
    ['bash', 'its thread', there],
    ['send-current', 'a new chat for it', draft],
    ['send-new-chat', 'a new chat for it', draft]
  ] as const)('refuses %s from %s, saying why', async (kind, _from, state) => {
    const mousse = stubMousse(thread({ id: 'made' }))
    readOnly()
    useAppStore.setState(state)
    await expect(executeQuickAction({ ...action, kind }, 'default')).rejects.toThrow('This computer is Read-only on Mac mini')
    expect(mousse.create).not.toHaveBeenCalled()
    expect(mousse.sendToThread).not.toHaveBeenCalled()
  })

  it('leaves a command from a new chat, whose terminal opens here', () => {
    readOnly()
    useAppStore.setState(draft)
    expect(quickActionRefused({ ...action, kind: 'bash' }, 't1')).toBeUndefined()
  })
})

describe('send-in-current-chat on a new chat', () => {
  it('runs in the mode the composer shows (the project remembers Ask under a Full access default)', async () => {
    // Made with what the project remembers, as the daemon does.
    const created = thread({ id: 'made', projectId: 'p', worktreeEnabled: true, settingsRevision: 2, permissionMode: 'ask', modelOverride: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' } })
    const mousse = stubMousse(created, 'full')
    useAppStore.setState({
      activeThreadId: null,
      projects: [{ id: 'p', name: 'p', path: '/p', createdAt: '', order: 0, newThread: { permissionMode: 'ask' } }],
      composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true } }
    })

    await executeQuickAction(action, 'default')

    expect(mousse.create).toHaveBeenCalledWith(undefined, 'p', expect.objectContaining({ rememberedChoices: true }))
    expect(mousse.sendToThread).toHaveBeenCalledWith('made', expect.objectContaining({
      expect: { permissionMode: 'ask', model: created.modelOverride, settingsRevision: 2 }
    }))
  })

  it('a pick made for the chat wins, and a refused bound send is reported, not run', async () => {
    const created = thread({ id: 'made', projectId: 'p', worktreeEnabled: true, settingsRevision: 1 })
    const mousse = stubMousse(created, 'full')
    mousse.sendToThread.mockImplementation(async () => ({ requestAcknowledged: false, error: { code: 'thread_settings_changed', message: 'changed' } }) as never)
    useAppStore.setState({
      activeThreadId: null,
      projects: [{ id: 'p', name: 'p', path: '/p', createdAt: '', order: 0, newThread: { permissionMode: 'full' } }],
      composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true, permissionMode: 'ask' } }
    })

    await expect(executeQuickAction(action, 'default')).rejects.toThrow('Not sent: settings changed. Check and send again.')
    expect(mousse.sendToThread).toHaveBeenCalledWith('made', expect.objectContaining({ expect: { permissionMode: 'ask', settingsRevision: 1 } }))
  })

  it('starts a blank chat in the worktree picked in the side card', async () => {
    const created = thread({ id: 'made', projectId: 'p', worktreeEnabled: true })
    const mousse = stubMousse(created)
    useAppStore.setState({
      activeThreadId: null,
      composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true } }
    })

    await executeQuickAction(action, 'default')

    expect(mousse.create).toHaveBeenCalledWith(undefined, 'p', { worktreeEnabled: true, started: true, rememberedChoices: true })
    expect(mousse.select).toHaveBeenCalledWith('made')
    expect(mousse.sendToThread).toHaveBeenCalledWith('made', expect.objectContaining({ content: 'Review this' }))
    const state = useAppStore.getState()
    expect(state.activeThreadId).toBe('made')
    expect(state.composerWorkspaceDrafts.__blank__).toBeUndefined()
    expect(state.threads.find((entry) => entry.id === 'made')?.startedAt).toBeTruthy()
  })

  it('sends in the mode last picked here from the empty thread it reuses', async () => {
    const mousse = stubMousse()
    useAppStore.setState({
      activeThreadId: 't1',
      threads: [thread({ settingsRevision: 4 })],
      newThreadPicks: { byComputer: { here: { permissionMode: 'full' } }, latest: { permissionMode: 'full' } }
    })

    await executeQuickAction(action, 'default')

    expect(mousse.create).not.toHaveBeenCalled()
    expect(mousse.sendToThread).toHaveBeenCalledWith('t1', expect.objectContaining({ expect: { permissionMode: 'full', settingsRevision: 4 } }))
  })

  it('turns the worktree on for an unstarted thread in the same project', async () => {
    const mousse = stubMousse()
    useAppStore.setState({
      activeThreadId: 't1',
      threads: [thread({ projectId: 'p', worktreeEnabled: false })],
      composerWorkspaceDrafts: { t1: { projectId: 'p', worktreeEnabled: true } }
    })

    await executeQuickAction(action, 'default')

    expect(mousse.create).not.toHaveBeenCalled()
    expect(mousse.setWorktreeEnabled).toHaveBeenCalledWith('t1', true)
    expect(mousse.sendToThread).toHaveBeenCalledWith('t1', expect.objectContaining({ content: 'Review this' }))
    expect(useAppStore.getState().threads.find((entry) => entry.id === 't1')?.worktreeEnabled).toBe(true)
  })

  it("binds the first message of a thread made for it and listed already, as after a failed selection or a reload", async () => {
    const mousse = stubMousse()
    // Listed (startedAt) because it was made for a send, but its first message never went out.
    const listed = thread({ projectId: 'p', startedAt: '2026-01-01T00:00:01Z', firstSendPending: true, permissionMode: 'ask', settingsRevision: 3 })
    useAppStore.setState({ activeThreadId: 't1', threads: [listed], messages: [] })

    await executeQuickAction(action, 'default')

    expect(mousse.create).not.toHaveBeenCalled()
    expect(mousse.sendToThread).toHaveBeenCalledWith('t1', expect.objectContaining({
      content: 'Review this',
      expect: { permissionMode: 'ask', settingsRevision: 3 }
    }))
  })

  it('sends unbound, to be queued, while the first turn of such a thread is already under way', async () => {
    const mousse = stubMousse()
    const listed = thread({ projectId: 'p', startedAt: '2026-01-01T00:00:01Z', firstSendPending: true, permissionMode: 'ask', settingsRevision: 3 })
    useAppStore.setState({ activeThreadId: 't1', threads: [listed], messages: [], threadActivity: { t1: 'processing' } })
    try {
      await executeQuickAction(action, 'default')
      expect(mousse.sendToThread).toHaveBeenCalledTimes(1)
      expect(mousse.sendToThread.mock.calls[0]![1]).not.toHaveProperty('expect')
    } finally {
      useAppStore.setState({ threadActivity: {} })
    }
  })

  it('leaves a started thread alone', async () => {
    const mousse = stubMousse()
    useAppStore.setState({
      activeThreadId: 't1',
      threads: [thread({ projectId: 'p', startedAt: '2026-01-01T00:00:01Z' })],
      composerWorkspaceDrafts: { t1: { projectId: 'p', worktreeEnabled: true } }
    })

    await executeQuickAction(action, 'default')

    expect(mousse.create).not.toHaveBeenCalled()
    expect(mousse.setWorktreeEnabled).not.toHaveBeenCalled()
    expect(mousse.sendToThread).toHaveBeenCalledWith('t1', expect.anything())
  })

  it('uses the daemon turn after selecting the new thread and sending', async () => {
    const mousse = stubMousse(thread({ id: 'made', projectId: 'p' }))
    mousse.sendToThread.mockImplementation(async () => {
      useAppStore.getState().setTurnState({ threadId: 'made', phase: 'streaming', turnId: 'run-1', updatedAt: new Date().toISOString() })
      return { queued: false }
    })
    useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: false } } })

    await executeQuickAction(action, 'default')

    expect(isComposerWorkspaceLocked(useAppStore.getState())).toBe(true)
  })

  it('does not send when creating the thread fails', async () => {
    const mousse = stubMousse()
    mousse.create.mockRejectedValue(new Error('Disk full'))
    useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true } } })

    await expect(executeQuickAction(action, 'default')).rejects.toThrow('Failed to send message.')

    expect(mousse.sendToThread).not.toHaveBeenCalled()
    expect(isComposerWorkspaceLocked(useAppStore.getState())).toBe(false)
  })
})

describe('a quick action in a chat that runs on another computer', () => {
  const STUDIO = 'nod_0123456789abcdefghjkmnpqrs'

  const opus = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
  const sonnet = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' }
  /** An empty chat already made on the studio. */
  const existing = thread({ id: `${STUDIO}:draft`, node: STUDIO, projectId: `${STUDIO}:p`, worktreeEnabled: false, settingsRevision: 1, modelOverride: sonnet })
  /**
   * A send quick action in a new chat set to the studio, with this computer's default Full access. The studio makes the
   * thread at revision 1, on its last model (sonnet) unless one is named; its default is Full access, and it lets this
   * device have Accept edits at most.
   */
  function newChatThere(picks: { permissionMode?: 'ask'; model?: typeof opus }) {
    const created = thread({ id: `${STUDIO}:made`, node: STUDIO, projectId: `${STUDIO}:p`, settingsRevision: 1, modelOverride: sonnet })
    const mousse = stubMousse(created, 'full')
    const applyModel = vi.fn(async (_id: string, _model: typeof opus) => ({ ok: false, code: 'thread_settings_changed', message: 'refused', thread: existing }))
    const request = vi.fn(async (method: string) => method === 'bridge.hub.composerOptions'
      ? { providers: [], defaultModel: null, permission: { defaultMode: 'accept_edits' } }
      : new Promise(() => undefined))
    const stubbed = (window as unknown as { mousse: { threads: Record<string, unknown> } }).mousse
    stubbed.threads.applyModel = applyModel
    ;(stubbed as Record<string, unknown>).platformRequest = { request }
    useComputersStore.setState({ byNode: { [STUDIO]: { node: STUDIO, name: 'Studio' } } } as never)
    useAppStore.setState({
      activeThreadId: null,
      composerWorkspaceDrafts: { __blank__: { projectId: `${STUDIO}:p`, worktreeEnabled: false, node: STUDIO, ...picks } }
    })
    return { ...mousse, applyModel }
  }

  it('makes the new chat there on the model picked for it, and sends in the mode picked for it', async () => {
    const mousse = newChatThere({ permissionMode: 'ask', model: opus })

    await executeQuickAction(action, 'default')

    expect(mousse.create).toHaveBeenCalledWith(undefined, `${STUDIO}:p`, expect.objectContaining({ node: STUDIO, model: opus }))
    expect(mousse.applyModel).not.toHaveBeenCalled()
    expect(mousse.sendToThread).toHaveBeenCalledWith(`${STUDIO}:made`, expect.objectContaining({
      expect: { permissionMode: 'ask', model: opus, settingsRevision: 1 }
    }))
  })

  it("without a pick, binds the send to that computer's default", async () => {
    const mousse = newChatThere({})

    await executeQuickAction(action, 'default')

    // Not this computer's Full access: the studio's own default.
    expect(mousse.sendToThread).toHaveBeenCalledWith(`${STUDIO}:made`, expect.objectContaining({
      expect: { permissionMode: 'accept_edits', model: sonnet, settingsRevision: 1 }
    }))
  })

  it('without a pick, sends in the mode last picked for that computer, as the composer shows it', async () => {
    useAppStore.setState({ newThreadPicks: { byComputer: { [STUDIO]: { permissionMode: 'ask' } }, latest: { permissionMode: 'ask' } } })
    const mousse = newChatThere({})

    await executeQuickAction(action, 'default')

    expect(mousse.sendToThread).toHaveBeenCalledWith(`${STUDIO}:made`, expect.objectContaining({
      expect: { permissionMode: 'ask', model: sonnet, settingsRevision: 1 }
    }))
  })

  it('gives an empty chat it reuses there the picked model, and sends nothing when that computer refuses it', async () => {
    const mousse = newChatThere({ model: opus })
    useAppStore.setState({ activeThreadId: existing.id, threads: [existing], composerWorkspaceDrafts: { [existing.id]: { projectId: `${STUDIO}:p`, worktreeEnabled: false, node: STUDIO as never, model: opus } } })

    await expect(executeQuickAction(action, 'default')).rejects.toThrow("Not sent: couldn't apply your settings on Studio.")
    expect(mousse.create).not.toHaveBeenCalled()
    expect(mousse.applyModel).toHaveBeenCalledWith(existing.id, opus, 1)
    expect(mousse.sendToThread).not.toHaveBeenCalled()
  })

  it.each([
    ['a thread of that computer', thread({ id: `${STUDIO}:t1`, node: STUDIO, startedAt: '2026-01-01T00:00:00Z' }), { node: STUDIO }],
    ['a thread of this computer', thread({ id: 't1', startedAt: '2026-01-01T00:00:00Z' }), undefined]
  ])('Create new chat and send there, from %s, makes it on the computer the chat runs on', async (_name, shown, opts) => {
    const createAndSelect = vi.fn(async (_name?: string, _projectId?: string, made?: { node?: string }) => thread({ id: made?.node ? `${made.node}:new` : 'new', ...(made?.node ? { node: made.node } : {}) }))
    const sendToThread = vi.fn(async () => ({ queued: false }))
    vi.stubGlobal('window', {
      localStorage: { getItem: () => null, setItem: () => undefined },
      mousse: { threads: { createAndSelect }, orchestrator: { sendToThread } }
    })
    useAppStore.setState({ activeThreadId: shown.id, threads: [shown] })

    await executeQuickAction(createQuickAction({ label: 'Review', kind: 'send-new-chat', payload: 'Review this', isBuiltIn: false }), 'default')

    expect(createAndSelect).toHaveBeenCalledTimes(1)
    expect(createAndSelect.mock.calls[0][0]).toBe('Review')
    expect(createAndSelect.mock.calls[0][2]).toEqual(opts)
    expect(sendToThread).toHaveBeenCalledWith(opts ? `${STUDIO}:new` : 'new', expect.objectContaining({ content: 'Review this' }))
  })
})

describe('preparing a new chat from a quick action', () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }
  const state = () => useAppStore.getState()

  it('locks the workspace while the worktree is switching, and a second action cannot start', async () => {
    const mousse = stubMousse()
    const gate = deferred<Thread>()
    mousse.setWorktreeEnabled.mockReturnValue(gate.promise)
    useAppStore.setState({
      activeThreadId: 't1',
      threads: [thread({ projectId: 'p', worktreeEnabled: false })],
      composerWorkspaceDrafts: { t1: { projectId: 'p', worktreeEnabled: true } }
    })

    const first = executeQuickAction(action, 'default')
    expect(isWorkspacePending(state())).toBe(true)
    expect(isComposerWorkspaceLocked(state())).toBe(true)
    expect(state().workspacePending).toEqual({ [workspacePendingKey('default', 't1')]: true })

    await expect(executeQuickAction(action, 'default')).rejects.toBeInstanceOf(WorkspaceBusyError)
    await expect(executeQuickAction(action, 'default')).rejects.toThrow(/^Busy/)
    expect(mousse.setWorktreeEnabled).toHaveBeenCalledTimes(1)
    expect(mousse.sendToThread).not.toHaveBeenCalled()
    // The refused attempts leave the first one's lock in place.
    expect(isComposerWorkspaceLocked(state())).toBe(true)

    gate.resolve(thread({ projectId: 'p', worktreeEnabled: true }))
    await first
    expect(mousse.sendToThread).toHaveBeenCalledTimes(1)
    expect(state().workspacePending).toEqual({})
    expect(state().threads.find((entry) => entry.id === 't1')?.worktreeEnabled).toBe(true)
  })

  it('refuses while the composer is preparing the same blank draft', async () => {
    const mousse = stubMousse(thread({ id: 'made', projectId: 'p' }))
    useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: false } } })
    state().setWorkspacePending('default', null, true)

    await expect(executeQuickAction(action, 'default')).rejects.toBeInstanceOf(WorkspaceBusyError)
    expect(mousse.create).not.toHaveBeenCalled()
    expect(mousse.sendToThread).not.toHaveBeenCalled()
    // Not the action's lock to release.
    expect(isWorkspacePending(state())).toBe(true)
  })

  it('keeps the new thread locked until it is selected, then releases both keys', async () => {
    const mousse = stubMousse(thread({ id: 'made', projectId: 'p' }))
    const gate = deferred<undefined>()
    mousse.select.mockReturnValue(gate.promise)
    useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: false } } })

    const pending = executeQuickAction(action, 'default')
    expect(isComposerWorkspaceLocked(state())).toBe(true)
    await vi.waitFor(() => expect(state().activeThreadId).toBe('made'))
    expect(isComposerWorkspaceLocked(state())).toBe(true)
    expect(Object.keys(state().workspacePending).sort()).toEqual(
      [workspacePendingKey('default', null), workspacePendingKey('default', 'made')].sort()
    )

    gate.resolve(undefined)
    await pending
    expect(state().workspacePending).toEqual({})
    expect(mousse.create).toHaveBeenCalledTimes(1)
  })

  it('releases the lock when preparing fails', async () => {
    const mousse = stubMousse()
    mousse.create.mockRejectedValue(new Error('Disk full'))
    useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true } } })

    await expect(executeQuickAction(action, 'default')).rejects.toThrow('Failed to send message.')
    expect(state().workspacePending).toEqual({})
    expect(isComposerWorkspaceLocked(state())).toBe(false)
  })

  it('does not lock or refuse in a started thread', async () => {
    const mousse = stubMousse()
    useAppStore.setState({
      activeThreadId: 't1',
      threads: [thread({ projectId: 'p', startedAt: '2026-01-01T00:00:01Z' })]
    })
    state().setWorkspacePending('default', 'other', true)

    await executeQuickAction(action, 'default')
    expect(mousse.sendToThread).toHaveBeenCalledTimes(1)
  })
})

describe('workspace pending flag', () => {
  const idle = { activeThreadId: 't1', turnStates: {} }

  it('locks only the thread or draft it is set for, in the profile it is set for', () => {
    const pending = { [workspacePendingKey('alice', 't1')]: true as const }
    expect(isComposerWorkspaceLocked({ ...idle, profileId: 'alice', workspacePending: pending })).toBe(true)
    expect(isComposerWorkspaceLocked({ ...idle, profileId: 'bob', workspacePending: pending })).toBe(false)
    expect(isComposerWorkspaceLocked({ ...idle, activeThreadId: 't2', profileId: 'alice', workspacePending: pending })).toBe(false)
    const blank = { [workspacePendingKey('alice', null)]: true as const }
    expect(isComposerWorkspaceLocked({ ...idle, activeThreadId: null, profileId: 'alice', workspacePending: blank })).toBe(true)
  })

  it('is not locked when the state carries no pending map', () => {
    expect(isComposerWorkspaceLocked(idle)).toBe(false)
    expect(isWorkspacePending({ activeThreadId: 't1' })).toBe(false)
  })

  it('is set and cleared per key, and a late clear from another profile leaves the active one alone', () => {
    const store = useAppStore.getState()
    store.setWorkspacePending('default', null, true)
    store.setWorkspacePending('other', null, false)
    expect(isWorkspacePending(useAppStore.getState())).toBe(true)
    const before = useAppStore.getState().workspacePending
    store.setWorkspacePending('default', null, true)
    expect(useAppStore.getState().workspacePending).toBe(before)
    store.setWorkspacePending('default', null, false)
    expect(useAppStore.getState().workspacePending).toEqual({})
  })

  it('is shared by the composer instead of a local flag', () => {
    const source = readFileSync(new URL('../src/renderer/components/OrchestratorChat.tsx', import.meta.url), 'utf8')
    // The chat reads its pane's store: the app store, or the side panel's own store for a thread shown there.
    expect(source).toContain('usePane(isComposerWorkspaceLocked)')
    expect(source).toContain('isWorkspacePending(pane.getState())')
    expect(source).not.toMatch(/const \[workspacePending/)
  })
})

describe('a quick action that sends finishes when the send is accepted, not when the turn ends', () => {
  it('in the current chat: asks only for the acknowledgement and keeps the composer busy while the turn runs', async () => {
    const mousse = stubMousse()
    const now = new Date().toISOString()
    useAppStore.setState({ activeThreadId: 't1', threads: [thread({ startedAt: now })] })

    let accept!: () => void
    mousse.sendToThread.mockImplementation(() => new Promise((resolve) => {
      accept = () => resolve({ queued: false })
    }))
    const running = executeQuickAction(action, 'default')
    await vi.waitFor(() => expect(mousse.sendToThread).toHaveBeenCalledWith('t1', expect.objectContaining({ await: 'ack' })))
    expect(isComposerWorkspaceLocked(useAppStore.getState())).toBe(true)

    useAppStore.getState().setTurnState({ threadId: 't1', phase: 'streaming', turnId: 'run-1', updatedAt: now })
    accept()
    await running
    expect(isComposerWorkspaceLocked(useAppStore.getState())).toBe(true)

    useAppStore.getState().setTurnState({ threadId: 't1', phase: 'completed', turnId: 'run-1', updatedAt: now })
    expect(isComposerWorkspaceLocked(useAppStore.getState())).toBe(false)
  })

  it('in a new chat: asks only for the acknowledgement and reports a refused send', async () => {
    const sendToThread = vi.fn(async () => ({ accepted: true }) as Record<string, unknown>)
    const createAndSelect = vi.fn(async () => thread({ id: 'new' }))
    vi.stubGlobal('window', { mousse: { threads: { createAndSelect }, orchestrator: { sendToThread } } })
    const newChat = createQuickAction({ label: 'Plan', kind: 'send-new-chat', payload: 'Plan it', isBuiltIn: false })

    await executeQuickAction(newChat, 'default')
    expect(sendToThread).toHaveBeenCalledWith('new', expect.objectContaining({ await: 'ack' }))
    expect(useAppStore.getState().pendingPromptSends).toEqual({})

    sendToThread.mockImplementation(async () => ({ requestAcknowledged: false, error: { code: 'refused', message: 'no' } }))
    await expect(executeQuickAction(newChat, 'default')).rejects.toThrow('Failed to create chat / send message.')
  })
})
