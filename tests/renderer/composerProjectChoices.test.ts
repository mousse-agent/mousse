// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { Project, Thread } from '../../src/shared/types'
import { model, snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// A new chat in a project starts with what was last picked there (`Project.newThread`).
// The transcript is not part of this check: the shell shows the composer only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', () => ({
  MousseAgentChatShell: ({ composer }: { composer: unknown }) => composer
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const catalog = (): LlmProviderOption[] => [
  { id: 'claude-subscription', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5.5' }] }
]
/** The profile's default permission mode; a test may set another. */
let defaultMode = 'accept_edits'
/** How many reads of settings fail before they answer, as while the service stalls or is replaced. */
let settingsFailures = 0
const settings = (): MousseSettings => ({
  provider: { llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)

let root: Root
let host: HTMLElement
let reads: { get: number; getOptions: number }
let settingsListeners: Array<(value: MousseSettings) => void>
/** Answers a test gives on top of the stub, by section (`threads`, `orchestrator`). */
let bridge: Record<string, Record<string, unknown>>

/**
 * `window.mousse` for the composer: settings, options and skills answer (a new object on every call, as
 * over IPC); `on…` subscriptions return an unsubscribe; any other call stays pending.
 */
function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  // A read loop stops being answered after a few rounds, so the test ends on the read count, not a hang.
  const answer = <T>(value: T): Promise<T> => (reads.get > 10 ? (pending() as Promise<T>) : Promise.resolve(value))
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : (..._args: unknown[]) => pending()
      }
    })
  const sections: Record<string, unknown> = {
    settings: section({
      get: () => {
        reads.get++
        if (settingsFailures > 0) {
          settingsFailures -= 1
          return Promise.reject(new Error('Request timeout: settings.get'))
        }
        return answer(settings())
      },
      getOptions: () => { reads.getOptions++; return answer({ themes: [], accentColors: [], llmProviders: catalog(), agentTypes: [] }) },
      onChanged: (listener: (value: MousseSettings) => void) => {
        settingsListeners.push(listener)
        return () => { settingsListeners = settingsListeners.filter((entry) => entry !== listener) }
      }
    }),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    ...Object.fromEntries(Object.entries(bridge).map(([name, overrides]) => [name, section(overrides)]))
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

/** Lets pending reads answer and their renders run. */
async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  reads = { get: 0, getOptions: 0 }
  settingsListeners = []
  bridge = {}
  defaultMode = 'accept_edits'
  settingsFailures = 0
  stubBridge()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({ profileId: 'prf_test', profileReady: true, workspaceReady: true, newThreadPicks: { byComputer: {}, latest: {} } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const project = (id: string, newThread?: Project['newThread']): Project => ({ id, name: id, path: `/work/${id}`, createdAt: '', order: 0, ...(newThread ? { newThread } : {}) })

/** Claude Code as the daemon lists it for each project: Opus 5.5 and Sonnet 5.5, Sonnet hidden when asked. */
async function listModels(projectIds: string[], options: { sonnetHidden?: boolean } = {}): Promise<void> {
  const { useProviderSnapshotsStore } = await import('../../src/renderer/lib/providerSnapshots')
  const snapshots = [snapshot({ caps: { toolControl: 'exact' }, models: { entries: [model('opus', { label: 'Opus 5.5' }), model('sonnet', { label: 'Sonnet 5.5', hidden: options.sonnetHidden === true })], source: 'live' } })]
  useProviderSnapshotsStore.setState({ profileId: 'prf_test', scopes: Object.fromEntries(projectIds.map((id) => [`project:${id}`, { snapshots, loading: false }])) })
}

async function showBlankChat(projectId: string): Promise<void> {
  await listModels(['remembers', 'fresh'])
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    activeThreadId: null,
    projects: [project('remembers', { model: { llmProvider: 'claude-subscription', model: 'sonnet' }, permissionMode: 'full' }), project('fresh')],
    composerWorkspaceDrafts: { __blank__: { projectId, worktreeEnabled: true } }
  })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

const modelButton = () => host.querySelector('.composer-model-btn')?.getAttribute('aria-label')
const permissionChip = () => host.querySelector('.composer-permission-chip')?.getAttribute('aria-label')

describe('a new chat in a project', () => {
  it('shows the model and permission mode last picked in that project', async () => {
    await showBlankChat('remembers')
    expect(modelButton()).toBe('Model: Sonnet 5.5')
    expect(permissionChip()).toBe('Permissions: Full access')
    // Showing it reads settings once, as any composer does.
    expect(reads).toEqual({ get: 1, getOptions: 1 })
  })

  it('shows the profile defaults in a project where nothing was picked yet', async () => {
    await showBlankChat('fresh')
    expect(modelButton()).toBe('Model: Opus 5.5')
    expect(permissionChip()).toBe('Permissions: Auto-accept edits')
  })

  it('shows the model and mode last picked on this computer in a project where nothing was picked yet', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({ newThreadPicks: { byComputer: { here: { permissionMode: 'full', model: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'sonnet' } } }, latest: {} } })
    await showBlankChat('fresh')
    expect(modelButton()).toBe('Model: Sonnet 5.5')
    expect(permissionChip()).toBe('Permissions: Full access')
    // The project's own last pick still comes first.
    useAppStore.setState({ newThreadPicks: { byComputer: { here: { permissionMode: 'ask' } }, latest: {} } })
    await settle()
    act(() => root.unmount())
    root = createRoot(host)
    await showBlankChat('remembers')
    expect(permissionChip()).toBe('Permissions: Full access')
  })

  it('the empty thread New thread opened shows the mode last picked here, and its first send sets it and runs in it', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await listModels(['remembers', 'fresh'])
    const empty = threadRow('empty', { projectId: 'fresh', worktreeEnabled: false, modelOverride: OPUS, settingsRevision: 0 })
    useAppStore.setState({
      newThreadPicks: { byComputer: { here: { permissionMode: 'full' } }, latest: {} },
      projects: [project('fresh')], threads: [empty], activeThreadId: 'empty', messages: [], composerWorkspaceDrafts: {}
    })
    const daemon = daemonForSend(empty, { defaultMode: 'accept_edits' })
    await mountComposer()
    expect(permissionChip()).toBe('Permissions: Full access')
    await send('Fix the parser')
    expect(daemon.calls.find((call) => call[0] === 'applySettings')?.[2]).toEqual({ permissionMode: 'full' })
    expect(daemon.sentWith()?.[0]).toBe('full')
  })

  it('a project set to follow the profile mode ignores the last pick', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({ newThreadPicks: { byComputer: { here: { permissionMode: 'full' } }, latest: {} } })
    await listModels(['follows'])
    useAppStore.setState({
      activeThreadId: null,
      projects: [{ ...project('follows'), threadDefaults: { permissionMode: null } }],
      composerWorkspaceDrafts: { __blank__: { projectId: 'follows', worktreeEnabled: true } }
    })
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    await act(async () => root.render(createElement(OrchestratorChat)))
    await settle()
    expect(permissionChip()).toBe('Permissions: Auto-accept edits')
  })
})

describe('the thread list in the store', () => {
  it('takes a list where only a thread permission mode changed, as a new thread gets its project mode that way', async () => {
    const { sameThreadSnapshot } = await import('../../src/renderer/stores/appStore')
    const thread = { id: 't1', name: 'New Chat', projectId: 'remembers', createdAt: '', updatedAt: '2026-11-10T00:00:00Z' } as Thread
    expect(sameThreadSnapshot([thread], [{ ...thread }])).toBe(true)
    expect(sameThreadSnapshot([thread], [{ ...thread, permissionMode: 'full' }])).toBe(false)
  })
  it('takes a list where only why a thread did not start changed, so its row and chat show it', async () => {
    const { sameThreadSnapshot } = await import('../../src/renderer/stores/appStore')
    const thread = { id: 't1', name: 'Fix it', projectId: 'p', createdAt: '', updatedAt: '2026-11-10T00:00:00Z' } as Thread
    const failed = { ...thread, setupFailure: { reason: "Couldn't set up this thread's worktree.", at: '2026-11-19T00:00:00Z', retryable: true } }
    expect(sameThreadSnapshot([thread], [failed])).toBe(false)
    expect(sameThreadSnapshot([failed], [thread])).toBe(false)
    expect(sameThreadSnapshot([failed], [{ ...failed, setupFailure: { ...failed.setupFailure, at: '2026-11-19T00:01:00Z' } }])).toBe(false)
  })
})

/** Types into the composer and presses Enter. */
async function send(text: string): Promise<void> {
  const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await settle()
}

/** A thread as the daemon returns it. */
const threadRow = (id: string, patch: Partial<Thread> = {}): Thread =>
  ({ id, name: 'New Chat', projectId: 'remembers', createdAt: '2026-11-10T00:00:00Z', updatedAt: '2026-11-10T00:00:00Z', ...patch }) as Thread

const OPUS = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }

/**
 * The daemon side of a first send: `threads.create` returns `made`, `threads.applySettings` sets the model and then the
 * mode each only while the thread's settings revision is the one it was given (as main and the daemon do), and the send
 * is accepted. Calls are recorded in order, so a test can check what the first turn runs with.
 */
function daemonForSend(made: Thread, options: {
  select?: number
  /** That computer is too old to set settings conditionally. */
  outdated?: boolean
  /** Runs between the model set and the mode set, as another window could. */
  betweenSets?: () => void
  /** Runs synchronously when the new thread is opened, right after it was made, as another window's update could. */
  afterCreate?: () => void
  /** Runs when the send reaches the daemon, before it is admitted. */
  beforeSend?: () => void
  /** A turn of the thread is admitted and under way (its first, still setting up its worktree, say). */
  running?: () => boolean
  /** The first message is saved only later in its turn, so the send leaves `firstSendPending` set for now. */
  keepsFlag?: boolean
  defaultMode?: Thread['permissionMode']
} = {}) {
  const calls: Array<[string, ...unknown[]]> = []
  let current: Thread = { settingsRevision: 0, ...made }
  let selectFailures = options.select ?? 0
  /** One write of the model or mode, by any route: the revision moves on. */
  const write = (patch: Partial<Thread>) => { current = { ...current, ...patch, settingsRevision: (current.settingsRevision ?? 0) + 1 } }
  bridge.threads = {
    // Made with the model and permission mode the composer names, as the daemon does.
    create: vi.fn(async (...args: unknown[]) => {
      calls.push(['create', ...args])
      const opts = (args[2] ?? {}) as { model?: Thread['modelOverride']; permissionMode?: Thread['permissionMode']; started?: boolean }
      current = { ...current, ...(opts.model ? { modelOverride: opts.model } : {}), ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}) }
      // Made for a send: listed at once, and its first message must be bound (`Thread.firstSendPending`).
      if (opts.started) current = { ...current, startedAt: '2026-11-10T00:00:01Z', firstSendPending: true }
      return current
    }),
    get: vi.fn(async () => current),
    // A setup step after the thread was made can fail; the person sends again.
    select: vi.fn(async () => {
      const hook = options.afterCreate
      options.afterCreate = undefined
      hook?.()
      if (selectFailures > 0) { selectFailures -= 1; throw new Error('The service did not answer.') }
    }),
    applySettings: vi.fn(async (id: string, settings: { model?: Thread['modelOverride']; permissionMode?: Thread['permissionMode'] }, ifRevision: number) => {
      calls.push(['applySettings', id, settings, ifRevision])
      if (options.outdated) return { ok: false, code: 'computer_outdated', message: 'Update Mousse.', thread: current }
      let revision = ifRevision
      const conditional = (patch: Partial<Thread>, name: string) => {
        if ((current.settingsRevision ?? 0) !== revision) return false
        write(patch)
        calls.push([name, patch])
        revision = current.settingsRevision!
        return true
      }
      if (settings.model && !conditional({ modelOverride: settings.model }, 'setModel')) return { ok: false, code: 'thread_settings_changed', message: 'changed', thread: current }
      options.betweenSets?.()
      if (settings.permissionMode && !conditional({ permissionMode: settings.permissionMode }, 'setPermissionMode')) return { ok: false, code: 'thread_settings_changed', message: 'changed', thread: current }
      return { ok: true, thread: current }
    })
  }
  bridge.orchestrator = {
    // Admitted only on the settings the send is bound to (the mode the thread runs in, its model, its revision).
    sendToThread: vi.fn(async (_id: string, request: { expect?: { permissionMode: string; model?: { model: string }; settingsRevision?: number } }) => {
      options.beforeSend?.()
      const runsIn = current.permissionMode ?? options.defaultMode
      const bound = request?.expect
      if (bound && options.outdated) {
        calls.push(['refused', 'computer_outdated'])
        return { requestAcknowledged: false, error: { code: 'computer_outdated', message: 'Update Mousse on Studio to do this.', details: { name: 'Studio' } } }
      }
      if (bound && (bound.permissionMode !== runsIn || (bound.settingsRevision !== undefined && bound.settingsRevision !== (current.settingsRevision ?? 0)) || (bound.model && current.modelOverride && bound.model.model !== current.modelOverride.model))) {
        calls.push(['refused', 'thread_settings_changed'])
        return { requestAcknowledged: false, error: { code: 'thread_settings_changed', message: 'changed' } }
      }
      const running = options.running?.() ?? false
      // A bound send never waits in the queue.
      if (bound && running) {
        calls.push(['refused', 'thread_busy'])
        return { requestAcknowledged: false, error: { code: 'thread_busy', message: 'busy' } }
      }
      // With a turn admitted, a send is not the thread's first: it is queued unbound.
      if (!bound && current.firstSendPending && !running) {
        calls.push(['refused', 'first_send_unbound'])
        return { requestAcknowledged: false, error: { code: 'first_send_unbound', message: 'Send it again.' } }
      }
      if (running) {
        calls.push(['queued'])
        return { queued: true, message: '', actions: [] }
      }
      calls.push(['send', runsIn, current.modelOverride?.model])
      if (!options.keepsFlag) {
        const { firstSendPending: _sent, ...rest } = current
        current = rest
      }
      return { message: '', actions: [] }
    }),
    isTurnActive: vi.fn(async () => false)
  }
  stubBridge()
  return {
    calls,
    sentWith: () => calls.find((call) => call[0] === 'send')?.slice(1),
    /** Another window (or computer) changes the thread on the daemon; this window has not heard yet. */
    writeElsewhere: write,
    /** The computer that runs the thread changes its default permission mode (no write to the thread). */
    setDefaultMode: (mode: Thread['permissionMode']) => { options.defaultMode = mode },
    /** The thread as the daemon has it now. */
    current: () => current
  }
}

async function mountComposer(): Promise<void> {
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

describe('the first send of a new chat runs with what the composer shows', () => {
  it('starts the selected worktree for the current draft before Send', async () => {
    await listModels(['worktree-pick'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('worktree-pick')],
      threads: [threadRow('draft', { projectId: 'worktree-pick', worktreeEnabled: false, modelOverride: OPUS })],
      activeThreadId: 'draft',
      messages: [],
      composerWorkspaceDrafts: {}
    })
    const setWorktreeEnabled = vi.fn(async () => threadRow('draft', { worktreeEnabled: true }))
    bridge.threads = { setWorktreeEnabled }
    bridge.git = {
      status: async () => ({ isRepo: true, branch: 'master' }),
      branches: async () => ({ current: 'master', branches: ['master'] }),
      log: async () => [],
      diffStats: async () => ({ additions: 0, deletions: 0, filesChanged: 0 })
    }
    stubBridge()
    await mountComposer()

    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label^="Where to work:"]')!.click() })
    const worktree = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((button) => button.textContent?.trim() === 'New worktree')
    expect(worktree).toBeDefined()
    await act(async () => { worktree!.click() })
    expect(setWorktreeEnabled).toHaveBeenCalledWith('draft', true)
    expect(useAppStore.getState().messages).toEqual([])
  })

  it('an empty thread whose checkout can no longer change: the send makes a new thread in the picked worktree', async () => {
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    // A terminal or a worktree on the empty chat fixed its checkout; the person then picked a new worktree.
    useAppStore.setState({
      projects: [project('remembers')],
      threads: [threadRow('draft', { worktreeEnabled: false, modelOverride: OPUS })],
      activeThreadId: 'draft',
      messages: [],
      composerWorkspaceDrafts: { draft: { projectId: 'remembers', worktreeEnabled: true, worktreePicked: true } }
    })
    const daemon = daemonForSend(threadRow('made', { worktreeEnabled: true, modelOverride: OPUS }))
    // As main answers the service's refusal, so the window gets its code.
    const setWorktreeEnabled = vi.fn(async () => ({ ok: false, code: 'worktree_locked', message: 'Worktree mode is locked once a workspace is provisioned.' }))
    bridge.threads.setWorktreeEnabled = setWorktreeEnabled
    await mountComposer()

    await send('Fix the parser')
    expect(setWorktreeEnabled).toHaveBeenCalledWith('draft', true, true)
    const create = daemon.calls.find((call) => call[0] === 'create')
    expect(create?.[3]).toMatchObject({ worktreeEnabled: true })
    expect(daemon.sentWith()).toBeDefined()
    expect(useAppStore.getState().activeThreadId).toBe('made')
  })

  it('a worktree from another branch makes a new thread, so an older empty Ask thread shows and runs in the project mode', async () => {
    // Another thread in the project remembered Full access; this older empty thread was set to Ask.
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('remembers', { permissionMode: 'full' })],
      threads: [threadRow('older', { permissionMode: 'ask', worktreeEnabled: true, modelOverride: OPUS })],
      activeThreadId: 'older',
      messages: [],
      composerWorkspaceDrafts: {}
    })
    // The composer's create asks for no remembered choices: the daemon makes the thread on the profile defaults.
    const daemon = daemonForSend(threadRow('made', { worktreeEnabled: true, modelOverride: OPUS }))
    await mountComposer()
    expect(permissionChip()).toBe('Permissions: Ask before acting')

    // Another base branch means the send makes a new thread: the composer now shows what that one runs in.
    await act(async () => { useAppStore.getState().setComposerWorkspaceDraft('older', { projectId: 'remembers', worktreeEnabled: true, baseBranch: 'feature' }) })
    await settle()
    expect(permissionChip()).toBe('Permissions: Full access')

    await send('Fix the parser')
    const create = daemon.calls.find((call) => call[0] === 'create')!
    expect(create[3]).toMatchObject({ worktreeEnabled: true, baseBranch: 'feature' })
    expect(create[3]).not.toHaveProperty('rememberedChoices')
    expect(daemon.sentWith()).toEqual(['full', 'opus'])
  })

  it('a local chat: a change made after its creation and before its send is admitted runs nothing', async () => {
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('remembers', { permissionMode: 'ask' })],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: 'remembers', worktreeEnabled: true } }
    })
    let daemon!: ReturnType<typeof daemonForSend>
    daemon = daemonForSend(threadRow('made', { worktreeEnabled: true, modelOverride: OPUS }), { beforeSend: () => daemon.writeElsewhere({ permissionMode: 'full' }) })
    await mountComposer()
    await send('Fix the parser')
    expect(daemon.calls.find((call) => call[0] === 'send')).toBeUndefined()
    expect(host.textContent).toContain('Not sent: settings changed.')
  })

  it('a mode picked for the new chat runs, and the thread is made with it', async () => {
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('remembers', { permissionMode: 'full' })],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: 'remembers', worktreeEnabled: true } }
    })
    // The worst case: the new thread comes back in Full access.
    const daemon = daemonForSend(threadRow('made', { permissionMode: 'full', worktreeEnabled: true, modelOverride: OPUS }))
    await mountComposer()
    expect(permissionChip()).toBe('Permissions: Full access')
    await act(async () => { host.querySelector<HTMLButtonElement>('.composer-permission-chip')!.click() })
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.composer-permission-mode')].find((row) => row.textContent?.includes('Ask before acting'))!.click() })
    await settle()
    expect(permissionChip()).toBe('Permissions: Ask before acting')

    await send('Fix the parser')
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
    expect(daemon.calls.find((call) => call[0] === 'create')?.[3]).toMatchObject({ permissionMode: 'ask', model: { model: 'opus' } })
    expect(daemon.calls.some((call) => call[0] === 'setPermissionMode')).toBe(false)
  })

  it('while its thread is made, the chip keeps the mode picked at Send, not the profile default', async () => {
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('remembers', { permissionMode: 'full' })],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: 'remembers', worktreeEnabled: true } }
    })
    const daemon = daemonForSend(threadRow('made', { worktreeEnabled: true, modelOverride: OPUS }))
    // The thread is made only when the test lets it.
    const create = bridge.threads.create as (...args: unknown[]) => Promise<Thread>
    let made!: () => void
    const held = new Promise<void>((resolve) => { made = resolve })
    bridge.threads.create = async (...args: unknown[]) => { await held; return create(...args) }
    await mountComposer()
    expect(permissionChip()).toBe('Permissions: Full access')

    await send('Fix the parser')
    // The profile default is Auto-accept edits; the chip still names what this send runs in, and cannot change it.
    expect(permissionChip()).toBe('Permissions: Full access')
    expect(host.querySelector<HTMLButtonElement>('.composer-permission-chip')!.disabled).toBe(true)

    made()
    await settle()
    expect(daemon.sentWith()).toEqual(['full', 'opus'])
    expect(permissionChip()).toBe('Permissions: Full access')
  })

  it('a remembered model that is hidden is not shown, and the first send keeps the daemon fallback instead of stamping it back', async () => {
    // Sonnet was remembered, then hidden in Settings → Providers; Claude Code itself is still on.
    await listModels(['remembers'], { sonnetHidden: true })
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('remembers', { model: { ...OPUS, model: 'sonnet' } })],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: 'remembers', worktreeEnabled: true } }
    })
    // The daemon falls back to the profile default for the new thread.
    const daemon = daemonForSend(threadRow('made', { worktreeEnabled: true, modelOverride: OPUS }))
    await mountComposer()
    expect(modelButton()).toBe('Model: Opus 5.5')

    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'setModel')).toBe(false)
    expect(daemon.sentWith()?.[1]).toBe('opus')
  })
})

describe("a chat that runs in the profile's permission mode", () => {
  /**
   * An empty chat in a project where nothing was picked yet (a project just added): no mode of its own, so it runs in the
   * profile's default, Full access. `failedReads` reads of settings fail first, as while the service stalls.
   */
  async function emptyChat(options: { failedReads?: number; ownMode?: Thread['permissionMode'] } = {}) {
    defaultMode = 'full'
    settingsFailures = options.failedReads ?? 0
    await listModels(['fresh'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const draft = threadRow('draft', { projectId: 'fresh', worktreeEnabled: true, modelOverride: OPUS, settingsRevision: 1, ...(options.ownMode ? { permissionMode: options.ownMode } : {}) })
    useAppStore.setState({
      projects: [project('fresh')],
      threads: [draft], activeThreadId: 'draft', messages: [],
      composerWorkspaceDrafts: { draft: { projectId: 'fresh', worktreeEnabled: true } }
    })
    const daemon = daemonForSend(draft, { defaultMode: 'full' })
    await mountComposer()
    return daemon
  }
  const sendButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')

  afterEach(() => { vi.useRealTimers() })

  // Reproduction: the read failed, the chip showed the built-in Auto-accept edits, and the first send was refused.
  it('shows no mode and holds the first message until the profile mode is read, then runs in it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
    const daemon = await emptyChat({ failedReads: 1 })
    expect(permissionChip()).toBeUndefined()
    expect(sendButton()?.disabled).toBe(true)
    await send('Fix the parser')
    expect(daemon.calls.filter((call) => call[0] === 'send' || call[0] === 'refused')).toEqual([])

    // The next read answers.
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    await settle()
    expect(permissionChip()).toBe('Permissions: Full access')
    await send('Fix the parser')
    expect(daemon.sentWith()).toEqual(['full', 'opus'])
    expect(daemon.calls.some((call) => call[0] === 'refused')).toBe(false)
  })

  it('a chat with a mode of its own shows it and sends while the profile mode cannot be read', async () => {
    const daemon = await emptyChat({ failedReads: 1000, ownMode: 'ask' })
    expect(permissionChip()).toBe('Permissions: Ask before acting')
    await send('Fix the parser')
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
  })

  it('after a refusal because the profile mode changed unheard, the chip shows the new mode and sending again runs', async () => {
    const daemon = await emptyChat()
    expect(permissionChip()).toBe('Permissions: Full access')
    // Another window sets the profile to Ask; this window did not hear it.
    defaultMode = 'ask'
    daemon.setDefaultMode('ask')
    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'refused' && call[1] === 'thread_settings_changed')).toBe(true)
    expect(permissionChip()).toBe('Permissions: Ask before acting')
    await send('Fix the parser')
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
  })
})

describe('a first send that fails after its thread was made (review reproductions)', () => {
  /** Global default Full access; the project remembered Ask; a new chat in it. */
  async function askChatUnderFullDefault(failures: { select?: number }) {
    defaultMode = 'full'
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('remembers', { permissionMode: 'ask' })],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: 'remembers', worktreeEnabled: true } }
    })
    // Made on the profile defaults unless told otherwise, as the daemon makes a composer's thread.
    const daemon = daemonForSend(threadRow('made', { worktreeEnabled: true, modelOverride: OPUS }), failures)
    await mountComposer()
    expect(permissionChip()).toBe('Permissions: Ask before acting')
    return daemon
  }

  it('a setup step that fails after the thread was made: the retry reuses the thread and still runs in Ask', async () => {
    const daemon = await askChatUnderFullDefault({ select: 1 })
    await send('Fix the parser')
    // Nothing was sent: opening the new thread failed after it was made.
    expect(daemon.sentWith()).toBeUndefined()
    expect(permissionChip()).toBe('Permissions: Ask before acting')

    await send('Fix the parser')
    expect(daemon.calls.filter((call) => call[0] === 'create')).toHaveLength(1)
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
  })

  it('the retry of a chat that is listed already (its selection failed) binds its first message, so Full set elsewhere runs nothing', async () => {
    const daemon = await askChatUnderFullDefault({ select: 1 })
    await send('Fix the parser')
    expect(daemon.sentWith()).toBeUndefined()
    // The chat is listed now (made for a send), so it is no longer a "new chat" here.
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    expect(useAppStore.getState().threads.find((entry) => entry.id === 'made')?.firstSendPending).toBe(true)
    // Another window switches it to Full access before this retry is admitted; this window has not heard yet.
    daemon.writeElsewhere({ permissionMode: 'full' })
    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'refused' && call[1] === 'thread_settings_changed')).toBe(true)
    expect(daemon.sentWith()).toBeUndefined()
    expect(daemon.calls.some((call) => call[0] === 'refused' && call[1] === 'first_send_unbound')).toBe(false)
  })

  // Review repro: a second message typed while the first turn was still setting up was bound, so refused as busy.
  it('a second message sent while the first turn sets up its worktree is queued, not refused', async () => {
    let turnRunning = false
    defaultMode = 'full'
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [project('remembers', { permissionMode: 'ask' })],
      threads: [], activeThreadId: null, messages: [], threadActivity: {},
      composerWorkspaceDrafts: { __blank__: { projectId: 'remembers', worktreeEnabled: true } }
    })
    const daemon = daemonForSend(threadRow('made', { worktreeEnabled: true, modelOverride: OPUS }), { keepsFlag: true, running: () => turnRunning })
    await mountComposer()
    await send('Fix the parser')
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
    // The first turn is admitted and making its worktree; its message is not saved yet, so the flag is still set.
    turnRunning = true
    useAppStore.setState({ threadActivity: { made: 'processing' } })
    expect(useAppStore.getState().threads.find((entry) => entry.id === 'made')?.firstSendPending).toBe(true)
    await send('And the lexer')
    expect(daemon.calls.some((call) => call[0] === 'refused')).toBe(false)
    expect(daemon.calls.filter((call) => call[0] === 'queued')).toHaveLength(1)
    useAppStore.setState({ threadActivity: {} })
  })

  // Review: "Send it again" never read the thread again, so the same unbound send was refused every time.
  it('reads the thread again after a first-send refusal, so sending again binds it', async () => {
    defaultMode = 'full'
    await listModels(['remembers'])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const listed = threadRow('made', { startedAt: '2026-11-10T00:00:01Z', permissionMode: 'ask', worktreeEnabled: true, modelOverride: OPUS, settingsRevision: 0 })
    // This window has the row from before the service marked it (a list it missed).
    useAppStore.setState({ projects: [project('remembers', { permissionMode: 'ask' })], threads: [listed], activeThreadId: 'made', messages: [], threadActivity: {} })
    const daemon = daemonForSend({ ...listed, firstSendPending: true })
    await mountComposer()
    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'refused' && call[1] === 'first_send_unbound')).toBe(true)
    expect(useAppStore.getState().threads.find((entry) => entry.id === 'made')?.firstSendPending).toBe(true)
    await send('Fix the parser')
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
  })

  it('a thread made here needs no call after it: it is made in Ask, and the send runs in Ask', async () => {
    const daemon = await askChatUnderFullDefault({})
    await send('Fix the parser')
    expect(daemon.calls.find((call) => call[0] === 'create')?.[3]).toMatchObject({ permissionMode: 'ask' })
    expect(daemon.calls.some((call) => call[0] === 'applySettings')).toBe(false)
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
  })
})

describe('a new chat on another computer gets its settings in the same send, or sends nothing', () => {
  const NODE = 'node-1'
  /** A chat for another computer with the given default; `pick` is chosen in the composer. */
  async function chatOnOtherComputer(options: Parameters<typeof daemonForSend>[1], modes: { computerDefault: 'full' | 'ask'; pick: string }) {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [{ ...project(`${NODE}:repo`), node: NODE }],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: `${NODE}:repo`, worktreeEnabled: false, node: NODE as never } }
    })
    // That computer makes the thread with neither a model nor a mode of its own, and runs it in its default.
    const daemon = daemonForSend(threadRow(`${NODE}:made`, { node: NODE, projectId: `${NODE}:repo` }), { ...options, defaultMode: modes.computerDefault })
    bridge.platformRequest = {
      request: vi.fn(async (method: string) => method === 'bridge.hub.composerOptions'
        ? { providers: [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] }], defaultModel: OPUS, permission: { defaultMode: modes.computerDefault } }
        : new Promise(() => undefined))
    }
    stubBridge()
    await mountComposer()
    await act(async () => { host.querySelector<HTMLButtonElement>('.composer-permission-chip')!.click() })
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.composer-permission-mode')].find((row) => row.textContent?.includes(modes.pick))!.click() })
    await settle()
    expect(permissionChip()).toBe(`Permissions: ${modes.pick}`)
    return daemon
  }

  /** A new chat for that computer with nothing picked in it, and that computer's composer options. */
  async function untouchedChatOnOtherComputer(options: { permission: { defaultMode: string; limit?: string }; models?: string[] }) {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [{ ...project(`${NODE}:repo`), node: NODE }],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: `${NODE}:repo`, worktreeEnabled: false, node: NODE as never } }
    })
    const daemon = daemonForSend(threadRow(`${NODE}:made`, { node: NODE, projectId: `${NODE}:repo` }), { defaultMode: options.permission.defaultMode as never })
    const models = (options.models ?? ['opus']).map((id) => ({ id, label: id === 'opus' ? 'Opus 5.5' : 'Sonnet 5.5' }))
    bridge.platformRequest = {
      request: vi.fn(async (method: string) => method === 'bridge.hub.composerOptions'
        ? { providers: [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models }], defaultModel: OPUS, permission: options.permission }
        : new Promise(() => undefined))
    }
    stubBridge()
    await mountComposer()
    return daemon
  }

  it('a pick there is remembered, and the next new chat there starts in it and runs in it', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await chatOnOtherComputer({}, { computerDefault: 'ask', pick: 'Full access' })
    expect(useAppStore.getState().newThreadPicks.byComputer[NODE]?.permissionMode).toBe('full')
    act(() => root.unmount())
    root = createRoot(host)

    const daemon = await untouchedChatOnOtherComputer({ permission: { defaultMode: 'ask' } })
    expect(permissionChip()).toBe('Permissions: Full access')
    await send('Fix the parser')
    expect(daemon.calls.find((call) => call[0] === 'applySettings')?.[2]).toMatchObject({ permissionMode: 'full' })
    expect(daemon.sentWith()?.[0]).toBe('full')
  })

  it('a remembered mode above what that computer lets this device use shows and runs in that limit', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({ newThreadPicks: { byComputer: { [NODE]: { permissionMode: 'full' } }, latest: { permissionMode: 'full' } } })
    const daemon = await untouchedChatOnOtherComputer({ permission: { defaultMode: 'ask', limit: 'accept_edits' } })
    // The chip says why it is not Full access.
    expect(permissionChip()).toMatch(/^Permissions: Auto-accept edits\. .* lets this device use Auto-accept edits at most\./)
    await send('Fix the parser')
    expect(daemon.calls.find((call) => call[0] === 'applySettings')?.[2]).toMatchObject({ permissionMode: 'accept_edits' })
    expect(daemon.sentWith()?.[0]).toBe('accept_edits')
  })

  it('a remembered model shows while that computer offers it, else that computer’s default', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const sonnet = { ...OPUS, model: 'sonnet' }
    useAppStore.setState({ newThreadPicks: { byComputer: { [NODE]: { model: sonnet } }, latest: { model: sonnet } } })
    await untouchedChatOnOtherComputer({ permission: { defaultMode: 'ask' }, models: ['opus', 'sonnet'] })
    expect(modelButton()).toBe('Model: Sonnet 5.5')
    act(() => root.unmount())
    root = createRoot(host)

    await untouchedChatOnOtherComputer({ permission: { defaultMode: 'ask' }, models: ['opus'] })
    expect(modelButton()).toBe('Model: Opus 5.5')
  })

  it('sets the model and then Ask, each on the revision it last had, and sends in Ask', async () => {
    const daemon = await chatOnOtherComputer({}, { computerDefault: 'full', pick: 'Ask before acting' })
    await send('Fix the parser')
    expect(daemon.calls.find((call) => call[0] === 'applySettings')).toEqual(['applySettings', `${NODE}:made`, { model: expect.objectContaining({ model: 'opus' }), permissionMode: 'ask' }, 0])
    expect(daemon.sentWith()).toEqual(['ask', 'opus'])
  })

  it('race: Ask set elsewhere while the model was being set refuses the pending Full access, sends nothing, and shows Ask', async () => {
    let daemon!: ReturnType<typeof daemonForSend>
    daemon = await chatOnOtherComputer({ betweenSets: () => daemon.writeElsewhere({ permissionMode: 'ask' }) }, { computerDefault: 'ask', pick: 'Full access' })
    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'setPermissionMode')).toBe(false)
    expect(daemon.sentWith()).toBeUndefined()
    expect(host.textContent).toContain("Not sent: couldn't apply your settings on")
    expect(permissionChip()).toBe('Permissions: Ask before acting')
    // Nothing is kept for a retry: the next send runs in what is shown.
    await send('Fix the parser')
    expect(daemon.calls.filter((call) => call[0] === 'setPermissionMode')).toHaveLength(0)
    expect(daemon.sentWith()?.[0]).toBe('ask')
  })

  it('ABA: Ask, Full access, Ask set elsewhere before the setup still moves the revision, so nothing is applied or sent', async () => {
    const daemon = await chatOnOtherComputer({}, { computerDefault: 'ask', pick: 'Full access' })
    const create = bridge.threads.create as ReturnType<typeof vi.fn>
    const made = create.getMockImplementation()!
    create.mockImplementation(async (...args: unknown[]) => {
      const thread = await made(...args)
      daemon.writeElsewhere({ permissionMode: 'ask' })
      daemon.writeElsewhere({ permissionMode: 'full' })
      daemon.writeElsewhere({ permissionMode: 'ask' })
      return thread
    })
    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'setModel' || call[0] === 'setPermissionMode')).toBe(false)
    expect(daemon.sentWith()).toBeUndefined()
    expect(permissionChip()).toBe('Permissions: Ask before acting')
  })

  it('an older computer that cannot set settings conditionally fails closed: nothing is applied or sent, and says to update it', async () => {
    const daemon = await chatOnOtherComputer({ outdated: true }, { computerDefault: 'full', pick: 'Ask before acting' })
    await send('Fix the parser')
    expect(daemon.sentWith()).toBeUndefined()
    expect(host.textContent).toMatch(/Update Mousse on .+ to send from here\./)
    // The chip shows the mode the thread really runs in there.
    expect(permissionChip()).toBe('Permissions: Full access')
  })

  it('with nothing to set, an older computer is not asked to set anything, and the bound send is refused as outdated', async () => {
    const daemon = await chatOnOtherComputer({ outdated: true }, { computerDefault: 'full', pick: 'Full access' })
    // The shown model is that computer's default; the thread there has no model of its own, so it is still set.
    ;(bridge.threads.create as ReturnType<typeof vi.fn>).mockImplementationOnce(async (...args: unknown[]) => {
      daemon.calls.push(['create', ...args])
      return { ...threadRow(`${NODE}:made`, { node: NODE, projectId: `${NODE}:repo` }), modelOverride: OPUS, settingsRevision: 1 }
    })
    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'applySettings')).toBe(false)
    expect(daemon.calls.some((call) => call[0] === 'send')).toBe(false)
    expect(host.textContent).toContain('Update Mousse on Studio to send from here.')
  })

  it('untouched picker: that computer changes its default to Full access after Ask was shown, and nothing runs', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      projects: [{ ...project(`${NODE}:repo`), node: NODE }],
      threads: [], activeThreadId: null, messages: [],
      composerWorkspaceDrafts: { __blank__: { projectId: `${NODE}:repo`, worktreeEnabled: false, node: NODE as never } }
    })
    const daemon = daemonForSend(threadRow(`${NODE}:made`, { node: NODE, projectId: `${NODE}:repo`, modelOverride: OPUS }), { defaultMode: 'ask' })
    // That computer's composer options: its default mode, as it says it when asked.
    let remoteDefault = 'ask'
    const request = vi.fn(async (method: string) => method === 'bridge.hub.composerOptions'
      ? { providers: [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] }], defaultModel: OPUS, permission: { defaultMode: remoteDefault } }
      : new Promise(() => undefined))
    bridge.platformRequest = { request }
    stubBridge()
    await mountComposer()
    expect(permissionChip()).toBe('Permissions: Ask before acting')
    daemon.setDefaultMode('full')
    remoteDefault = 'full'
    const readsBefore = request.mock.calls.filter((entry) => entry[0] === 'bridge.hub.composerOptions').length
    await send('Fix the parser')
    expect(daemon.calls.find((call) => call[0] === 'send')).toBeUndefined()
    expect(daemon.calls.at(-1)).toEqual(['refused', 'thread_settings_changed'])
    expect(host.textContent).toContain('Not sent: settings changed. Check and send again.')
    // The refusal reads that computer's options again, so the composer shows the mode the thread really runs in now.
    await settle()
    expect(request.mock.calls.filter((entry) => entry[0] === 'bridge.hub.composerOptions').length).toBeGreaterThan(readsBefore)
    expect(permissionChip()).toBe('Permissions: Full access')
  })

  it('a change after the last set and before the send is admitted runs nothing', async () => {
    let daemon!: ReturnType<typeof daemonForSend>
    daemon = await chatOnOtherComputer({ beforeSend: () => daemon.writeElsewhere({ permissionMode: 'full' }) }, { computerDefault: 'full', pick: 'Ask before acting' })
    await send('Fix the parser')
    expect(daemon.calls.some((call) => call[0] === 'setPermissionMode')).toBe(true)
    expect(daemon.calls.find((call) => call[0] === 'send')).toBeUndefined()
    expect(host.textContent).toContain('Not sent: settings changed.')
  })

  it("another window's update delivered before the settings are applied never stands in for the revision this send read", async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    let daemon!: ReturnType<typeof daemonForSend>
    // Another window sets Ask and this window hears it, before the composer goes on with the thread it made.
    daemon = await chatOnOtherComputer({
      afterCreate: () => { daemon.writeElsewhere({ permissionMode: 'ask' }); useAppStore.getState().upsertThread(daemon.current()) }
    }, { computerDefault: 'ask', pick: 'Full access' })
    await send('Fix the parser')
    // The window's store has the newer thread by now; the conditional set still used the revision creation answered with.
    expect(useAppStore.getState().threads.find((thread) => thread.id === `${NODE}:made`)?.settingsRevision).toBe(1)
    expect(daemon.calls.find((call) => call[0] === 'applySettings')?.[3]).toBe(0)
    expect(daemon.calls.some((call) => call[0] === 'setPermissionMode')).toBe(false)
    expect(daemon.calls.find((call) => call[0] === 'send')).toBeUndefined()
    expect(permissionChip()).toBe('Permissions: Ask before acting')
  })
})

it('keeps the shield usable during a run and saves a permission choice for the next turn', async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const started = threadRow('run-1', { permissionMode: 'ask', worktreeEnabled: true, modelOverride: OPUS })
  const setPermissionMode = vi.fn(async (_id: string, permissionMode: Thread['permissionMode']) => ({ ...started, permissionMode }))
  bridge.threads = { setPermissionMode }
  stubBridge()
  await listModels(['remembers'])
  useAppStore.setState({
    projects: [project('remembers', { permissionMode: 'ask' })],
    threads: [started],
    activeThreadId: 'run-1',
    messages: [{ id: 'u1', role: 'user', content: 'Check the build', timestamp: '2026-11-10T00:00:01Z' }],
    turnStates: {},
    threadActivity: {}
  })
  await mountComposer()
  const chip = host.querySelector<HTMLButtonElement>('button[aria-label="Permissions: Ask before acting"]')!

  act(() => useAppStore.setState({
    turnStates: { 'run-1': { threadId: 'run-1', turnId: 't1', phase: 'streaming', updatedAt: '2026-11-10T00:00:02Z' } }
  }))
  expect(host.querySelector('button[aria-label="Permissions: Ask before acting"]')).toBe(chip)
  expect(chip.disabled).toBe(false)
  expect(chip.title).toContain('Changes apply from the next turn.')

  act(() => chip.click())
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[role="menuitemradio"][aria-label^="Auto-accept edits."]')!.click()
  })
  expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith('run-1', 'accept_edits')
  expect(chip.getAttribute('aria-label')).toBe('Permissions: Auto-accept edits')
  expect(useAppStore.getState().turnStates['run-1']?.phase).toBe('streaming')

  act(() => useAppStore.setState({
    turnStates: { 'run-1': { threadId: 'run-1', turnId: 't1', phase: 'awaiting_input', updatedAt: '2026-11-10T00:00:03Z' } }
  }))
  expect(host.querySelector('button[aria-label="Permissions: Auto-accept edits"]')).toBe(chip)
  expect(chip.disabled).toBe(false)
})
