// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { model } from '../providerSnapshotFixture'
import type { Thread } from '../../src/shared/types'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer and its notices.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const catalog = (): LlmProviderOption[] => [
  { id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }, { id: 'sonnet', label: 'Sonnet 5' }, { id: 'haiku', label: 'Haiku 5' }] }
]
const settings = (): MousseSettings => ({
  provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'accept_edits' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)

const now = new Date().toISOString()
const withModel = (model: string): Thread => ({ id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0, modelOverride: { instanceId: 'claude', llmProvider: 'claude-subscription', model } }) as unknown as Thread

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }
const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

let root: Root
let host: HTMLElement
let settingsListeners: Array<(value: MousseSettings) => void>
let settingsReads: Array<Deferred<MousseSettings> | undefined>
let optionsReads: Array<Deferred<unknown> | undefined>
let setModel: ReturnType<typeof vi.fn>

/** `window.mousse` for the composer: settings (each read can be held), the model catalogue, `threads.setModel`; any other call stays pending. */
function stubBridge({ freshSnapshots, models = catalog() }: { freshSnapshots?: InstanceSnapshot[]; models?: LlmProviderOption[] } = {}): void {
  const pending = () => new Promise(() => undefined)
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
        const held = settingsReads.shift()
        return held ? held.promise : Promise.resolve(freshSnapshots ? { ...settings(), provider: { instanceId: '', llmProvider: '', model: '' } } : settings())
      },
      getOptions: () => optionsReads.shift()?.promise ?? Promise.resolve({ themes: [], accentColors: [], llmProviders: freshSnapshots ? [] : models, agentTypes: [] }),
      onChanged: (listener: (value: MousseSettings) => void) => {
        settingsListeners.push(listener)
        return () => { settingsListeners = settingsListeners.filter((entry) => entry !== listener) }
      }
    }),
    ...(freshSnapshots ? { providers: section({ snapshots: async () => freshSnapshots }) } : {}),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    threads: section({ setModel: (...args: unknown[]) => setModel(...args) })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const shownModel = () => host.querySelector('.composer-model-btn')?.getAttribute('aria-label')
/** Opens the model menu and picks a model by its name. */
async function pick(name: string): Promise<void> {
  await act(async () => { host.querySelector<HTMLButtonElement>('.composer-model-btn')!.click() })
  const row = [...document.querySelectorAll<HTMLElement>('.model-picker-row')].find((entry) => entry.querySelector('.model-picker-row-title')!.textContent === name)!
  await act(async () => { row.querySelector<HTMLButtonElement>('.model-picker-row-main')!.click() })
  await settle(3)
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  settingsListeners = []
  settingsReads = []
  optionsReads = []
  setModel = vi.fn()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

async function renderComposer(threads: Thread[]): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: threads.length ? 'prf_test' : 'prf_fresh', profileReady: true, workspaceReady: true, loading: false,
    settingsOpen: false, activeThreadId: threads[0]?.id ?? null, threads,
    messages: threads.length ? [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }] : []
  })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

it('saves a literal local model tag unchanged when the base model is also listed', async () => {
  const instance = { instanceId: 'pi:local-ollama', llmProvider: 'local-ollama' }
  const thread = { ...withModel('phi3'), modelOverride: { ...instance, model: 'phi3' } }
  const modelOverride = { ...instance, model: 'phi3:medium' }
  stubBridge({ models: [{
    ...instance, id: 'local-ollama', label: 'Ollama',
    models: [{ id: 'phi3', label: 'Phi 3' }, { id: 'phi3:medium', label: 'Phi 3 Medium' }]
  }] })
  setModel.mockResolvedValue({ ...thread, modelOverride })
  await renderComposer([thread])

  await pick('Phi 3 Medium')

  expect(setModel).toHaveBeenCalledExactlyOnceWith(thread.id, modelOverride)
  expect(shownModel()).toBe('Model: Phi 3 Medium')
})

describe('the model picker keeps the model that was picked', () => {
  beforeEach(async () => {
    stubBridge()
    await renderComposer([withModel('opus')])
  })

  it('a thread list pushed while the pick is being saved does not put the previous model back', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const saved = deferred<Thread>()
    setModel.mockReturnValue(saved.promise)
    await pick('Sonnet 5')
    expect(shownModel()).toBe('Model: Sonnet 5')

    // The list the window got just before the pick, arriving after it (as a `threads:updated` push does).
    await act(async () => { useAppStore.getState().setThreads([withModel('opus')]) })
    await settle()
    expect(shownModel()).toBe('Model: Sonnet 5')

    await act(async () => { saved.resolve(withModel('sonnet')) })
    await settle()
    expect(shownModel()).toBe('Model: Sonnet 5')
    expect(useAppStore.getState().threads[0].modelOverride?.model).toBe('sonnet')
  })

  it('picks made one after another are saved in that order, and the last one is shown whichever answers first', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const first = deferred<Thread>()
    setModel.mockReturnValueOnce(first.promise).mockResolvedValueOnce(withModel('haiku'))
    await pick('Sonnet 5')
    await pick('Haiku 5')
    expect(shownModel()).toBe('Model: Haiku 5')
    // The second is not sent before the first is answered.
    expect(setModel).toHaveBeenCalledTimes(1)

    await act(async () => { first.resolve(withModel('sonnet')) })
    await settle()
    expect(setModel.mock.calls.map((call) => (call[1] as { model: string }).model)).toEqual(['sonnet', 'haiku'])
    expect(shownModel()).toBe('Model: Haiku 5')
    expect(useAppStore.getState().threads[0].modelOverride?.model).toBe('haiku')
  })
})

describe('a model without the mode of the thread', () => {
  it('stays unpicked, says so in one sentence, and offers the fork onto it in the nearest one', async () => {
    const codex = { instanceId: 'codex', llmProvider: 'openai-codex' }
    const refusal = 'Codex has no Auto-accept edits. It has Ask before acting and Full access.'
    stubBridge({ models: [...catalog(), {
      ...codex, id: 'openai-codex', label: 'Codex', caps: { toolControl: 'exact', autoPermissionMode: false },
      permissionLimits: { unavailable: { accept_edits: 'Codex cannot ask for commands only' } }, models: [{ id: 'gpt', label: 'GPT 6.2' }]
    }] })
    const fork = vi.fn(async () => ({ threadId: 'forked' }))
    ;(window as unknown as { mousse: { threads: Record<string, unknown> } }).mousse.threads.fork = fork
    setModel.mockRejectedValue(Object.assign(new Error(refusal), { code: 'permission_mode_unenforceable' }))
    await renderComposer([{ ...withModel('opus'), permissionMode: 'accept_edits' }])
    const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
    const toasts = createRoot(document.body.appendChild(document.createElement('div')))
    act(() => toasts.render(createElement(ToastHost)))

    await act(async () => { host.querySelector<HTMLButtonElement>('.composer-model-btn')!.click() })
    await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.getAttribute('aria-label') === 'Codex')!.click() })
    await act(async () => { host.ownerDocument.querySelector<HTMLButtonElement>('.model-picker-row-main')!.click() })
    await settle()
    expect(shownModel()).toBe('Model: Opus 5.5')
    expect(document.querySelector('.ui-toast')?.textContent).toContain('Codex has no Auto-accept edits.')
    expect(document.querySelector('.ui-toast')?.textContent).not.toContain('It has')
    const action = [...document.querySelectorAll<HTMLButtonElement>('.ui-toast button')].find((button) => button.textContent === 'Fork in Ask before acting')!
    await act(async () => { action.click() })
    expect(fork).toHaveBeenCalledWith('thread-a', { permissionMode: 'ask', model: { ...codex, model: 'gpt' } })
    act(() => toasts.unmount())
  })
})

describe('a pick on a thread of another computer', () => {
  const remote = (model: string): Thread => ({ ...withModel(model), id: 'node-studio:thread-a', node: 'node-studio', order: 7 }) as Thread

  it('keeps the thread on that computer in the side card when the reply does not name the computer', async () => {
    stubBridge()
    // That computer's models, which the composer of its thread offers.
    const bridge = window.mousse as unknown as Record<string, unknown>
    bridge.platformRequest = {
      request: (method: string) => method === 'bridge.hub.composerOptions'
        ? Promise.resolve({ providers: catalog(), defaultModel: null })
        : new Promise(() => undefined)
    }
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
      activeThreadId: 'node-studio:thread-a', threads: [remote('opus')],
      messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }]
    })
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    const { DeviceSection } = await import('../../src/renderer/components/sideCard/DeviceSection')
    await act(async () => root.render(createElement('div', null,
      createElement(OrchestratorChat),
      createElement(DeviceSection, { threadId: 'node-studio:thread-a', projectId: null })
    )))
    await settle()
    const header = () => host.querySelector('section[aria-label="Computer"] .side-card-header-name')?.textContent
    expect(header()).toBe('Another computer')

    // The owner's copy of the thread: its model and revision, and nothing of where this computer lists it.
    setModel.mockResolvedValue({ ...withModel('sonnet'), id: 'node-studio:thread-a', order: 0, settingsRevision: 4 })
    await pick('Sonnet 5')
    await settle()

    const row = useAppStore.getState().threads[0]
    expect(row.node).toBe('node-studio')
    expect(row.order).toBe(7)
    expect(row.modelOverride?.model).toBe('sonnet')
    expect(row.settingsRevision).toBe(4)
    expect(header()).toBe('Another computer')
  })
})

// The picker is the window's, one for every thread: opening a thread shows that thread's model in the render that
// opens it. Each case holds or fails the settings read the switch starts, as a busy service does (right after a
// restart it answers only once every provider's first check is done).
//   inputs: the read held / failed / answered; a thread with its own model, one without (the profile default),
//   one of another computer whose models are still being read; switching back; a pick after the switch.
describe('opening another thread shows that thread\'s model', () => {
  const thread = (id: string, model?: string): Thread => {
    const { modelOverride, ...row } = withModel(model ?? 'opus')
    return { ...row, ...(model ? { modelOverride } : {}), id, name: id } as Thread
  }
  async function open(threadId: string): Promise<void> {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => { useAppStore.setState({ activeThreadId: threadId }) })
    await settle()
  }

  it('shows it while the read the switch starts has not answered, both ways', async () => {
    stubBridge()
    await renderComposer([thread('thread-a', 'opus'), thread('thread-b', 'sonnet')])
    expect(shownModel()).toBe('Model: Opus 5.5')

    settingsReads.push(deferred(), deferred())
    await open('thread-b')
    expect(shownModel()).toBe('Model: Sonnet 5')
    await open('thread-a')
    expect(shownModel()).toBe('Model: Opus 5.5')
  })

  it('shows it right after a restart, while the first read still waits for the providers', async () => {
    stubBridge()
    settingsReads.push(deferred(), deferred())
    await renderComposer([thread('thread-a', 'opus'), thread('thread-b', 'sonnet')])
    // No model list yet: the button names the model by its id.
    expect(shownModel()).toBe('Model: Opus')

    await open('thread-b')
    expect(shownModel()).toBe('Model: Sonnet')
  })

  it('shows it when the read fails', async () => {
    stubBridge()
    await renderComposer([thread('thread-a', 'opus'), thread('thread-b', 'sonnet')])
    const failed = deferred<MousseSettings>()
    failed.promise.catch(() => undefined)
    failed.reject(new Error('The service is restarting'))
    settingsReads.push(failed)
    await open('thread-b')
    expect(shownModel()).toBe('Model: Sonnet 5')
  })

  it('a thread without a model shows the profile default, not the model of the thread shown before', async () => {
    stubBridge()
    await renderComposer([thread('thread-a', 'sonnet'), thread('thread-c')])
    expect(shownModel()).toBe('Model: Sonnet 5')

    settingsReads.push(deferred())
    await open('thread-c')
    expect(shownModel()).toBe('Model: Opus 5.5')
  })

  it('a thread without a model shows the profile default once settings answer, while the model list still waits', async () => {
    stubBridge()
    // Right after a start the model list waits for every provider's first check; settings answer at once.
    optionsReads.push(deferred())
    await renderComposer([thread('thread-c')])
    expect(shownModel()).toBe('Model: Opus')
  })

  it('a pick after the switch is saved on the thread opened, and the reads that answer later keep it', async () => {
    stubBridge()
    await renderComposer([thread('thread-a', 'opus'), thread('thread-b', 'sonnet')])
    const held = deferred<MousseSettings>()
    settingsReads.push(held)
    await open('thread-b')
    setModel.mockResolvedValue(thread('thread-b', 'haiku'))
    await pick('Haiku 5')
    expect(setModel).toHaveBeenCalledWith('thread-b', expect.objectContaining({ model: 'haiku' }))

    await act(async () => { held.resolve(settings()) })
    await settle()
    expect(shownModel()).toBe('Model: Haiku 5')
  })

  it('a thread of another computer shows its model while that computer\'s models are still being read', async () => {
    stubBridge()
    const options = deferred<unknown>()
    const bridge = window.mousse as unknown as Record<string, unknown>
    bridge.platformRequest = {
      request: (method: string) => method === 'bridge.hub.composerOptions' ? options.promise : new Promise(() => undefined)
    }
    // A computer no other case has read: its models are not in hand yet.
    const remote = { ...thread('thread-r', 'sonnet'), id: 'node-attic:thread-r', node: 'node-attic' } as Thread
    await renderComposer([thread('thread-a', 'opus'), remote])
    expect(shownModel()).toBe('Model: Opus 5.5')

    await open('node-attic:thread-r')
    expect(shownModel()).toBe('Model: Sonnet')

    await act(async () => { options.resolve({ providers: catalog(), defaultModel: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' } }) })
    await settle()
    expect(shownModel()).toBe('Model: Sonnet 5')

    // Back on this computer's thread, before settings answer again.
    settingsReads.push(deferred())
    await open('thread-a')
    expect(shownModel()).toBe('Model: Opus 5.5')
  })
})
