// @vitest-environment jsdom
/**
 * Two accounts of one provider in the composer's model picker ("Antigravity" and "Antigravity 2"), listing the same
 * model ids. Picking the second one saves it on the thread, a new chat is made and sent on it, and the model button
 * names the account. On another computer both accounts are listed under one provider id (`antigravity`), so only the
 * instance tells them apart; on this computer the added account has an id of its own. Both are rows of each table.
 * Mounted over a stubbed bridge.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { Thread } from '../../src/shared/types'
import { resetComputerModelsForTest } from '../../src/renderer/lib/computerModels'
import { model, snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer and its notices only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const STUDIO = 'nod_0123456789abcdefghjkmnpqrs'
const SECOND = 'antigravity:antigravity-2'
const now = new Date().toISOString()
const FIRST_MODEL = { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'gemini-4-neon' }

/** The models both accounts list: the same ids, as two Google accounts on one `agy` do. */
const MODELS = [['gemini-4-neon', 'Gemini 4 Neon'], ['gemini-4-carbon', 'Gemini 4 Carbon']] as const

/** This computer's listing: the added account has an id of its own. */
const snapshots = (accounts: 1 | 2): InstanceSnapshot[] => [
  snapshot({ instanceId: 'antigravity', driver: 'antigravity', displayName: 'Antigravity', builtIn: true, caps: { toolControl: 'approval_only' }, models: { entries: MODELS.map(([id, label]) => model(id, { label })), source: 'live' } }),
  snapshot({ instanceId: SECOND, driver: 'antigravity', displayName: 'Antigravity 2', builtIn: false, caps: { toolControl: 'approval_only' }, models: { entries: MODELS.map(([id, label]) => model(id, { label })), source: 'live' } })
].slice(0, accounts)
/** Another computer's listing (`bridge.hub.composerOptions`): both accounts under the provider id `antigravity`. */
const studioProviders = (): LlmProviderOption[] => [
  { id: 'antigravity', instanceId: 'antigravity', label: 'Antigravity', models: MODELS.map(([id, label]) => ({ id, label })) },
  { id: 'antigravity', instanceId: SECOND, label: 'Antigravity 2', models: MODELS.map(([id, label]) => ({ id, label })) }
]
const settings = (): MousseSettings => ({
  provider: FIRST_MODEL,
  permissions: { defaultMode: 'ask' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)

type Where = 'this computer' | 'another computer'
const WHERE: Where[] = ['this computer', 'another computer']

let root: Root
let host: HTMLElement
/** The thread as the computer that runs it has it, by id. */
let daemon: Map<string, Thread>
let calls: Array<[string, ...unknown[]]>

const record = (name: string, ...args: unknown[]) => calls.push([name, ...structuredClone(args)])
/** One write of a thread's model or mode: its settings revision moves on. */
function write(id: string, patch: Partial<Thread>): Thread {
  const current = daemon.get(id)!
  const next = { ...current, ...patch, settingsRevision: (current.settingsRevision ?? 0) + 1 }
  daemon.set(id, next)
  return next
}

function stubBridge(where: Where, accounts: 1 | 2): void {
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
      get: () => Promise.resolve(settings()),
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }),
    providers: section({ snapshots: async () => snapshots(accounts) }),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    threads: section({
      setModel: async (id: string, selection: Thread['modelOverride']) => {
        record('setModel', id, selection)
        return write(id, { modelOverride: selection })
      },
      // Made with the model it is given, else the first account's, as the profile's last-used one.
      create: async (_name: unknown, projectId: string, opts: { model?: Thread['modelOverride']; node?: string; started?: boolean }) => {
        record('create', projectId, opts)
        const id = opts.node ? `${opts.node}:thread-made` : 'thread-made'
        const made = { id, name: 'New Chat', projectId, createdAt: now, updatedAt: now, settingsRevision: 0, modelOverride: opts.model ?? FIRST_MODEL, ...(opts.node ? { node: opts.node } : {}), ...(opts.started ? { startedAt: now, firstSendPending: true } : {}) } as unknown as Thread
        daemon.set(id, made)
        return made
      },
      get: async (id: string) => daemon.get(id) ?? null,
      select: async () => undefined,
      applySettings: async (id: string, setup: { model?: Thread['modelOverride']; permissionMode?: Thread['permissionMode'] }, ifRevision: number) => {
        record('applySettings', id, setup, ifRevision)
        const thread = daemon.get(id)!
        if ((thread.settingsRevision ?? 0) !== ifRevision) return { ok: false, code: 'thread_settings_changed', message: 'changed', thread }
        return { ok: true, thread: write(id, { ...(setup.model ? { modelOverride: setup.model } : {}), ...(setup.permissionMode ? { permissionMode: setup.permissionMode } : {}) }) }
      }
    }),
    orchestrator: section({
      isTurnActive: async () => false,
      // Admitted only on the instance the thread runs on, as the daemon's `expect` check does (`sameSelection`).
      sendToThread: async (id: string, request: { expect?: { model?: { instanceId?: string; model: string } } }) => {
        const runsOn = daemon.get(id)?.modelOverride
        record('send', id, request.expect?.model ?? null, runsOn)
        const bound = request.expect?.model
        if (bound && (bound.instanceId !== runsOn?.instanceId || bound.model !== runsOn?.model)) return { requestAcknowledged: false, error: { code: 'thread_settings_changed', message: 'changed' } }
        return { message: '', actions: [] }
      }
    }),
    platformRequest: section({
      request: async (method: string) => method === 'bridge.hub.composerOptions'
        ? { providers: studioProviders().slice(0, accounts), defaultModel: null, permission: { defaultMode: 'ask' } }
        : pending()
    })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}
/** Waits, a frame at a time, until `done` holds or two seconds pass: a new chat's Send waits a frame before it makes the chat. */
async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + 2000
  while (!done() && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)) })
}

/** An existing thread on the first account, here or on the studio. */
const existing = (where: Where): Thread => ({
  id: where === 'another computer' ? `${STUDIO}:thread-a` : 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0,
  settingsRevision: 3, modelOverride: FIRST_MODEL, ...(where === 'another computer' ? { node: STUDIO } : {})
}) as unknown as Thread

async function render(where: Where, accounts: 1 | 2, shown: { thread: Thread } | { newChat: true }): Promise<void> {
  stubBridge(where, accounts)
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  const studio = { node: STUDIO, name: 'Studio', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [STUDIO]: { node: STUDIO, name: 'Studio' } }, devices: [studio] } as never)
  const projectId = where === 'another computer' ? `${STUDIO}:prj-app` : 'prj-app'
  if ('thread' in shown) {
    daemon.set(shown.thread.id, shown.thread)
    useAppStore.setState({
      profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
      activeThreadId: shown.thread.id, threads: [shown.thread], composerDrafts: {}, composerWorkspaceDrafts: {},
      messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }]
    } as never)
  } else {
    useAppStore.setState({
      profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
      activeThreadId: null, threads: [], messages: [], composerDrafts: {}, newThreadPicks: { byComputer: {}, latest: {} },
      projects: [{ id: projectId, name: 'app', path: '/work/app', createdAt: '', order: 0, ...(where === 'another computer' ? { node: STUDIO } : {}) }],
      composerWorkspaceDrafts: { __blank__: { projectId, worktreeEnabled: false, ...(where === 'another computer' ? { node: STUDIO } : {}) } }
    } as never)
  }
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

const modelButton = () => host.querySelector<HTMLButtonElement>('.composer-model-btn')!
/** The words on the model button, as the person reads them. */
const buttonText = () => modelButton().querySelector('.composer-model-btn-label')?.textContent?.replace(/\s+/g, ' ').trim()

/** Opens the picker, shows the account's models (its tab on the rail) and picks Gemini 4 Neon there. */
async function pickNeonOn(account: string): Promise<void> {
  await act(async () => { modelButton().click() })
  const tab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((entry) => entry.getAttribute('aria-label') === account)
  expect(tab, `the rail lists ${account}`).toBeDefined()
  await act(async () => { tab!.click() })
  const row = [...document.querySelectorAll<HTMLElement>('.model-picker-row')].find((entry) => entry.querySelector('.model-picker-row-title')?.textContent === 'Gemini 4 Neon')!
  await act(async () => { row.querySelector<HTMLButtonElement>('.model-picker-row-main')!.click() })
  await settle()
  await act(async () => { modelButton().click() })
  await settle(3)
}

async function send(text: string): Promise<void> {
  const input = host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle(3)
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await until(() => calls.some((call) => call[0] === 'send'))
  await settle()
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  daemon = new Map()
  calls = []
  resetComputerModelsForTest()
  // Each test reads this computer's listing afresh.
  const { useProviderSnapshotsStore } = await import('../../src/renderer/lib/providerSnapshots')
  useProviderSnapshotsStore.setState({ profileId: null, scopes: {}, operations: {}, prompts: {}, operationNodes: {} })
  const { resetRemoteChats } = await import('../../src/renderer/lib/remoteChatPreparation')
  resetRemoteChats()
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

describe.each(WHERE)('the second account picked on a thread of %s', (where) => {
  it('is saved on the thread and named on the model button; the next message goes to that thread as it is', async () => {
    const thread = existing(where)
    await render(where, 2, { thread })
    const before = buttonText()

    await pickNeonOn('Antigravity 2')
    expect(calls.filter((call) => call[0] === 'setModel')).toEqual([['setModel', thread.id, expect.objectContaining({ instanceId: SECOND, model: 'gemini-4-neon' })]])
    expect(daemon.get(thread.id)?.modelOverride?.instanceId).toBe(SECOND)
    // The next turn runs on what the thread now names (the daemon's side: `executionBinding.test.ts`).
    await send('Carry on')
    expect(calls.find((call) => call[0] === 'send')?.[3]).toMatchObject({ instanceId: SECOND, model: 'gemini-4-neon' })

    expect(before).toBe('Gemini 4 Neon · Antigravity')
    expect(buttonText()).toBe('Gemini 4 Neon · Antigravity 2')
    expect(modelButton().getAttribute('aria-label')).toBe('Model: Gemini 4 Neon · Antigravity 2')
  })
})

describe.each(WHERE)('the second account picked for a new chat on %s', (where) => {
  it('makes and sends the chat on it, and its first message is bound to it', async () => {
    await render(where, 2, { newChat: true })
    await pickNeonOn('Antigravity 2')
    const shown = buttonText()

    await send('Fix the build')
    const made = [...daemon.keys()].find((id) => id.endsWith('thread-made'))
    expect(made, 'a thread was made').toBeDefined()
    expect(daemon.get(made!)?.modelOverride).toMatchObject({ instanceId: SECOND, model: 'gemini-4-neon' })
    const sent = calls.find((call) => call[0] === 'send')!
    expect(sent[1]).toBe(made)
    expect(sent[2]).toMatchObject({ instanceId: SECOND, model: 'gemini-4-neon' })
    expect(sent[3]).toMatchObject({ instanceId: SECOND })
    expect(shown).toBe('Gemini 4 Neon · Antigravity 2')
  })
})

describe('the model button', () => {
  it.each(WHERE)("names no account when the provider has one (%s), as before", async (where) => {
    await render(where, 1, { thread: existing(where) })
    expect(buttonText()).toBe('Gemini 4 Neon')
    expect(modelButton().getAttribute('aria-label')).toBe('Model: Gemini 4 Neon')
  })
})
