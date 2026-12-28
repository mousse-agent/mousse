import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceBusyError, executeQuickAction, quickActionRefused } from '../src/renderer/lib/executeQuickAction'
import { isComposerWorkspaceLocked, promptSendKey } from '../src/renderer/lib/newThread'
import { createQuickAction } from '../src/renderer/lib/quickActions'
import { useAppStore } from '../src/renderer/stores/appStore'
import { NO_COMPUTERS, useComputersStore } from '../src/renderer/lib/computers'
import type { Thread } from '../src/shared/types'
import { idOfCreate } from './renderer/requestedThread'

const thread = (patch: Partial<Thread>): Thread => ({
  id: 't1', name: 'New Thread', order: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...patch
}) as Thread

const action = createQuickAction({ label: 'Review', kind: 'send-current', payload: 'Review this', isBuiltIn: false })

function stubMousse(created?: Thread, defaultMode = 'accept_edits') {
  // Made as the daemon makes it: by the request's id, with the model and permission mode it is given.
  const create = vi.fn(async (_name?: string, _projectId?: string, opts?: { requestId?: string; node?: string; permissionMode?: Thread['permissionMode']; model?: Thread['modelOverride'] }) => ({ ...created!, id: await idOfCreate(opts!), ...(opts?.model ? { modelOverride: opts.model } : {}), ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}) }))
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
  return { create, setWorktreeEnabled, select, sendToThread, madeId: () => idOfCreate(create.mock.calls[0]![2]!) }
}

afterEach(() => {
  vi.unstubAllGlobals()
  useComputersStore.setState(NO_COMPUTERS)
  useAppStore.setState({
    profileId: 'default', activeThreadId: null, pendingPromptSends: {}, turnStates: {}, threads: [], messages: [], composerWorkspaceDrafts: {}, composerDrafts: {}, newChats: {}, projects: [],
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
  const readOnly = () => useComputersStore.setState({ devices: [{ node, name: 'Mac mini', kind: 'computer', state: 'open', there: { kind: 'level', level: 'read', raise: [], ask: { state: 'none' } } }] } as never)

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
    expect(mousse.sendToThread).toHaveBeenCalledWith(await mousse.madeId(), expect.objectContaining({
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
    expect(mousse.sendToThread).toHaveBeenCalledWith(await mousse.madeId(), expect.objectContaining({ expect: { permissionMode: 'ask', settingsRevision: 1 } }))
  })

  it('starts a blank chat in the worktree picked in the side card', async () => {
    const created = thread({ id: 'made', projectId: 'p', worktreeEnabled: true })
    const mousse = stubMousse(created)
    useAppStore.setState({
      activeThreadId: null,
      composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true } }
    })

    await executeQuickAction(action, 'default')

    expect(mousse.create).toHaveBeenCalledWith(undefined, 'p', { requestId: expect.any(String), worktreeEnabled: true, started: true, rememberedChoices: true })
    const made = await mousse.madeId()
    expect(mousse.sendToThread).toHaveBeenCalledWith(await mousse.madeId(), expect.objectContaining({ content: 'Review this' }))
    const state = useAppStore.getState()
    expect(state.activeThreadId).toBe(made)
    expect(state.composerWorkspaceDrafts.__blank__).toBeUndefined()
    expect(state.threads.find((entry) => entry.id === made)?.startedAt).toBeTruthy()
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

  it('leaves an empty thread that has the other checkout, as the composer’s Send does', async () => {
    const mousse = stubMousse(thread({ projectId: 'p', worktreeEnabled: true }))
    useAppStore.setState({
      activeThreadId: 't1',
      threads: [thread({ projectId: 'p', worktreeEnabled: false })],
      composerWorkspaceDrafts: { t1: { projectId: 'p', worktreeEnabled: true } }
    })

    await executeQuickAction(action, 'default')

    expect(mousse.create).toHaveBeenCalledTimes(1)
    expect(mousse.setWorktreeEnabled).not.toHaveBeenCalled()
    expect(mousse.sendToThread).toHaveBeenCalledWith(await mousse.madeId(), expect.objectContaining({ content: 'Review this' }))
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
      useAppStore.getState().setTurnState({ threadId: useAppStore.getState().activeThreadId!, phase: 'streaming', turnId: 'run-1', updatedAt: new Date().toISOString() })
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
    expect(mousse.sendToThread).toHaveBeenCalledWith(await mousse.madeId(), expect.objectContaining({
      expect: { permissionMode: 'ask', model: opus, settingsRevision: 1 }
    }))
  })

  it("without a pick, binds the send to that computer's default", async () => {
    const mousse = newChatThere({})

    await executeQuickAction(action, 'default')

    // Not this computer's Full access: the studio's own default.
    expect(mousse.sendToThread).toHaveBeenCalledWith(await mousse.madeId(), expect.objectContaining({
      expect: { permissionMode: 'accept_edits', model: sonnet, settingsRevision: 1 }
    }))
  })

  it('without a pick, sends in the mode last picked for that computer, as the composer shows it', async () => {
    useAppStore.setState({ newThreadPicks: { byComputer: { [STUDIO]: { permissionMode: 'ask' } }, latest: { permissionMode: 'ask' } } })
    const mousse = newChatThere({})

    await executeQuickAction(action, 'default')

    expect(mousse.sendToThread).toHaveBeenCalledWith(await mousse.madeId(), expect.objectContaining({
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
    const mousse = stubMousse(thread({ ...(opts ?? {}) }))
    useAppStore.setState({ activeThreadId: shown.id, threads: [shown], composerDrafts: { [shown.id]: 'Half a thought' } })

    await executeQuickAction(createQuickAction({ label: 'Review', kind: 'send-new-chat', payload: 'Review this', isBuiltIn: false }), 'default')

    expect(mousse.create).toHaveBeenCalledExactlyOnceWith('Review', undefined, expect.objectContaining({ requestId: expect.any(String), ...(opts ?? {}) }))
    const made = await mousse.madeId()
    expect(mousse.sendToThread).toHaveBeenCalledWith(made, expect.objectContaining({ content: 'Review this' }))
    // The chat it was run from keeps what is typed there.
    expect(useAppStore.getState()).toMatchObject({ activeThreadId: made, composerDrafts: { [shown.id]: 'Half a thought' } })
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

  it('has the chat, its message and its lock from the click, and a second action cannot start until it went', async () => {
    const mousse = stubMousse(thread({ projectId: 'p' }))
    const gate = deferred<void>()
    const make = mousse.create.getMockImplementation()!
    mousse.create.mockImplementation(async (...args) => { await gate.promise; return make(...args) })
    useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true } }, composerDrafts: { __blank__: 'Half a thought' } })

    const first = executeQuickAction(action, 'default')
    await vi.waitFor(() => expect(mousse.create).toHaveBeenCalled())
    const id = await mousse.madeId()
    expect(state().activeThreadId).toBe(id)
    expect(state().messages).toEqual([expect.objectContaining({ role: 'user', content: 'Review this' })])
    expect(state().threads.find((entry) => entry.id === id)).toMatchObject({ name: 'Review this', projectId: 'p', startedAt: expect.any(String) })
    // What was typed stays in the box of the same chat.
    expect(state().composerDrafts).toEqual({ [id]: 'Half a thought' })
    expect(isComposerWorkspaceLocked(state())).toBe(true)

    await expect(executeQuickAction(action, 'default')).rejects.toBeInstanceOf(WorkspaceBusyError)
    await expect(executeQuickAction(action, 'default')).rejects.toThrow(/^Busy/)
    expect(mousse.sendToThread).not.toHaveBeenCalled()

    gate.resolve()
    await first
    expect(mousse.create).toHaveBeenCalledTimes(1)
    expect(mousse.sendToThread).toHaveBeenCalledTimes(1)
    expect(state()).toMatchObject({ pendingPromptSends: {}, newChats: {} })
  })

  it('sends in its own chat when another one is opened meanwhile, and moves nothing on screen', async () => {
    const mousse = stubMousse(thread({}))
    const gate = deferred<void>()
    const make = mousse.create.getMockImplementation()!
    mousse.create.mockImplementation(async (...args) => { await gate.promise; return make(...args) })
    useAppStore.setState({ threads: [thread({ id: 'other', startedAt: '2026-01-01T00:00:00Z' })] })
    const running = executeQuickAction(action, 'default')
    await vi.waitFor(() => expect(mousse.create).toHaveBeenCalled())
    state().switchToThread('other')
    gate.resolve()
    await running
    expect(state().activeThreadId).toBe('other')
    expect(mousse.sendToThread).toHaveBeenCalledExactlyOnceWith(await mousse.madeId(), expect.objectContaining({ content: 'Review this' }))
  })

  it('refused, waits in its chat’s box, and runs again on that same chat', async () => {
    const mousse = stubMousse(thread({}))
    mousse.create.mockRejectedValueOnce(new Error('Disk full'))
    await expect(executeQuickAction(action, 'default')).rejects.toThrow('Failed to send message.')
    const id = state().activeThreadId!
    expect(state()).toMatchObject({ composerDrafts: { [id]: 'Review this' }, messages: [], pendingPromptSends: {} })
    await executeQuickAction(action, 'default')
    expect(new Set(mousse.create.mock.calls.map(([, , opts]) => opts!.requestId)).size).toBe(1)
    expect(mousse.sendToThread).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ content: 'Review this' }))
    // The words in the box were these.
    expect(state().composerDrafts[id] ?? '').toBe('')
  })

  it.each([[true, 0], [false, 1]] as const)('asks whether a message whose answer was lost arrived (it did: %s)', async (accepted, back) => {
    const mousse = stubMousse(thread({}))
    const request = vi.fn(async () => ({ accepted }))
    ;(window as unknown as { mousse: Record<string, unknown> }).mousse.platformRequest = { request }
    mousse.sendToThread.mockRejectedValue(Object.assign(new Error('No answer came'), { code: 'outcome_uncertain' }))
    const running = executeQuickAction(action, 'default')
    if (accepted) await running
    else await expect(running).rejects.toThrow('Failed to send message.')
    const [, sent] = mousse.sendToThread.mock.calls[0] as unknown as [string, { requestId: string }]
    expect(request).toHaveBeenCalledWith('orchestrator.sendAccepted', { threadId: await mousse.madeId(), clientRequestId: sent.requestId })
    expect(Object.values(state().composerDrafts).filter((words) => words === 'Review this')).toHaveLength(back)
  })

  it('releases the lock when preparing fails', async () => {
    const mousse = stubMousse()
    mousse.create.mockRejectedValue(new Error('Disk full'))
    useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { projectId: 'p', worktreeEnabled: true } } })

    await expect(executeQuickAction(action, 'default')).rejects.toThrow('Failed to send message.')
    expect(state().pendingPromptSends).toEqual({})
    expect(isComposerWorkspaceLocked(state())).toBe(false)
  })

  it('does not lock or refuse in a started thread', async () => {
    const mousse = stubMousse()
    useAppStore.setState({
      activeThreadId: 't1',
      threads: [thread({ projectId: 'p', startedAt: '2026-01-01T00:00:01Z' })]
    })
    state().beginPromptSend('default', 'other')

    await executeQuickAction(action, 'default')
    expect(mousse.sendToThread).toHaveBeenCalledTimes(1)
  })
})

describe('the lock of a chat with a prompt on its way', () => {
  it('holds only for that thread or draft, in its profile', () => {
    const idle = { activeThreadId: 't1', turnStates: {} }
    const pendingPromptSends = { [promptSendKey('alice', 't1')]: 1 }
    expect(isComposerWorkspaceLocked({ ...idle, profileId: 'alice', pendingPromptSends })).toBe(true)
    expect(isComposerWorkspaceLocked({ ...idle, profileId: 'bob', pendingPromptSends })).toBe(false)
    expect(isComposerWorkspaceLocked({ ...idle, activeThreadId: 't2', profileId: 'alice', pendingPromptSends })).toBe(false)
    expect(isComposerWorkspaceLocked({ ...idle, activeThreadId: null, profileId: 'alice', pendingPromptSends: { [promptSendKey('alice', null)]: 1 } })).toBe(true)
    expect(isComposerWorkspaceLocked(idle)).toBe(false)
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
    const { sendToThread, madeId } = stubMousse(thread({}))
    const newChat = createQuickAction({ label: 'Plan', kind: 'send-new-chat', payload: 'Plan it', isBuiltIn: false })

    await executeQuickAction(newChat, 'default')
    expect(sendToThread).toHaveBeenCalledWith(await madeId(), expect.objectContaining({ await: 'ack' }))
    expect(useAppStore.getState().pendingPromptSends).toEqual({})

    sendToThread.mockImplementation(async () => ({ requestAcknowledged: false, error: { code: 'refused', message: 'no' } }) as never)
    await expect(executeQuickAction(newChat, 'default')).rejects.toThrow('Failed to create chat / send message.')
  })
})
