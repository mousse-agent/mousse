// @vitest-environment jsdom
/**
 * A window holds each other computer's models in one store (stage 8 of #2287). The chat composer of a thread there
 * shows a model added on that computer without being opened again, once that computer's model-list revision moves;
 * it reads them again when that computer comes back online; and it reads nothing for a push that leaves the revision
 * as it was, nor on a timer. Mounted over a stubbed bridge; that computer answers `bridge.hub.composerOptions`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerProjectList } from '../../src/shared/bridge/computerProjects'
import type { ComputerStatus } from '../../src/shared/netEngine/computerStatus'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { Thread } from '../../src/shared/types'
import { nextComputerModels, readsAgain, type ComputerModels, type ComputerModelsEvent } from '../../src/renderer/lib/computerModels'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OPTIONS = { providers: [], defaultModel: null }
const OTHER = { providers: [{ id: 'codex', label: 'Codex', models: [] }], defaultModel: null }

describe("a computer's models", () => {
  const unknown: ComputerModels = { kind: 'unknown' }
  const loading: ComputerModels = { kind: 'loading' }
  const ready: ComputerModels = { kind: 'ready', options: OPTIONS, revision: 'r1' }
  const failed: ComputerModels = { kind: 'failed', failure: 'offline' }
  const read: ComputerModelsEvent = { type: 'read' }
  const answered: ComputerModelsEvent = { type: 'answered', options: OTHER, revision: 'r2' }
  const offline: ComputerModelsEvent = { type: 'failed', failure: 'offline' }
  const denied: ComputerModelsEvent = { type: 'failed', failure: 'denied' }

  it.each<[string, ComputerModels, ComputerModelsEvent, ComputerModels]>([
    ['a first read loads', unknown, read, loading],
    ['a read after a failure loads', failed, read, loading],
    ['a read again keeps the list on screen', ready, read, ready],
    ['an answer is ready, with the revision it was read at', loading, answered, { kind: 'ready', options: OTHER, revision: 'r2' }],
    ['a newer answer replaces the held one', ready, answered, { kind: 'ready', options: OTHER, revision: 'r2' }],
    ['a first read that fails says why', loading, offline, failed],
    ['a read again that fails keeps the held list', ready, offline, ready],
    ['a refusal drops the held list', ready, denied, { kind: 'failed', failure: 'denied' }]
  ])('%s', (_name, state, event, next) => {
    expect(nextComputerModels(state, event)).toEqual(next)
  })

  it.each<[string, ComputerModels, { revision: string | undefined } | 'online', boolean]>([
    ['the revision moved from the held one', ready, { revision: 'r2' }, true],
    ['the revision is the held one', ready, { revision: 'r1' }, false],
    ['an older computer sends none', ready, { revision: undefined }, false],
    ['a failed read, and the revision moved', failed, { revision: 'r2' }, true],
    ['nobody asked for it', unknown, { revision: 'r2' }, false],
    ['a read is on its way (it checks again when it ends)', loading, { revision: 'r2' }, false],
    ['it came online', ready, 'online', true],
    ['it came online after a failed read', failed, 'online', true],
    ['it came online, nobody asked for it', unknown, 'online', false]
  ])('is read again when %s: %s', (_name, state, cause, expected) => {
    expect(readsAgain(state, cause)).toBe(expected)
  })
})

// The transcript is not part of this check: the shell shows the composer only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const STUDIO = 'nod_0123456789abcdefghjkmnpqrs'
const now = new Date().toISOString()
const REMOTE = {
  id: `${STUDIO}:thread-a`, name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0, node: STUDIO,
  modelOverride: { llmProvider: 'claude-subscription', model: 'opus' }
} as unknown as Thread
const OPUS = { id: 'opus', label: 'Opus 5.5' }
const SONNET = { id: 'sonnet', label: 'Sonnet 5.5' }
const claude = (models: Array<{ id: string; label: string }>): LlmProviderOption[] => [{ id: 'claude-subscription', label: 'Claude Code', models }]
const settings = (): MousseSettings => ({
  provider: { llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'ask' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)
const status = (kind: 'online' | 'offline', revision: number): ComputerStatus => ({
  kind,
  since: revision,
  links: { out: kind === 'online' ? 'ready' : 'down', in: kind === 'online' },
  facts: { calls: true, accepted: true },
  revision
})

let root: Root
let host: HTMLElement
/** The models the studio offers now. */
let studioModels: Array<{ id: string; label: string }>
let composerOptionsCalls: number
/** The service's push of each computer's list state (`projects:computers`). */
let pushLists: (computers: ComputerProjectList[]) => void
const lists = (revision: number, models?: string): ComputerProjectList[] => [{ node: STUDIO, kind: 'ready', revision, live: true, ...(models ? { models } : {}) }]

function stubBridge(first: ComputerProjectList[]): void {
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
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: claude([OPUS]), agentTypes: [] })
    }),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    orchestrator: section({ isTurnActive: async () => false }),
    projects: section({ onComputers: (listener: typeof pushLists) => { pushLists = listener; return () => undefined } }),
    platformRequest: section({
      request: (method: string) => {
        if (method === 'bridge.computerProjects') return Promise.resolve({ computers: first })
        if (method !== 'bridge.hub.composerOptions') return pending()
        composerOptionsCalls += 1
        return Promise.resolve({ providers: claude(studioModels), defaultModel: null, permission: { defaultMode: 'ask' } })
      }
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

async function render(): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    activeThreadId: REMOTE.id, threads: [REMOTE], composerDrafts: {}, composerReferences: {}, composerWorkspaceDrafts: {},
    messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }]
  } as never)
  const studio = { node: STUDIO, name: 'Studio', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [STUDIO]: { node: STUDIO, name: 'Studio' } }, devices: [studio], statuses: { [STUDIO]: status('online', 1) } } as never)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

/** The models the open model picker lists. */
async function pickerModels(): Promise<string> {
  const picker = host.querySelector<HTMLElement>('.composer-model-btn')!
  await act(async () => { picker.click() })
  await settle(3)
  const text = document.body.textContent ?? ''
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  await settle(3)
  return text
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  studioModels = [OPUS]
  composerOptionsCalls = 0
  pushLists = () => undefined
  const { resetComputerModelsForTest } = await import('../../src/renderer/lib/computerModels')
  resetComputerModelsForTest()
  const { useComputerProjectsStore } = await import('../../src/renderer/lib/computerProjects')
  useComputerProjectsStore.setState({ service: 'unknown', lists: {}, byNode: {}, retrying: {} })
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

describe("the composer of a thread on another computer", () => {
  it('shows a model added there once its model-list revision moves, without being opened again', async () => {
    stubBridge(lists(1, 'r1'))
    await render()
    expect(await pickerModels()).not.toContain('Sonnet 5.5')
    const reads = composerOptionsCalls

    // The studio signs in to a provider that adds a model: its lists carry a new revision.
    studioModels = [OPUS, SONNET]
    await act(async () => pushLists(lists(2, 'r2')))
    await settle()
    expect(composerOptionsCalls).toBe(reads + 1)
    expect(await pickerModels()).toContain('Sonnet 5.5')

    // A push that leaves the revision as it was (its projects changed) reads nothing.
    await act(async () => pushLists(lists(3, 'r2')))
    await settle()
    expect(composerOptionsCalls).toBe(reads + 1)
  })

  it('reads them again when that computer comes back online', async () => {
    stubBridge(lists(1, 'r1'))
    await render()
    expect(await pickerModels()).not.toContain('Sonnet 5.5')
    const { takeComputerStatus } = await import('../../src/renderer/lib/computers')
    await act(async () => takeComputerStatus({ node: STUDIO, status: status('offline', 2) }))
    studioModels = [OPUS, SONNET]
    const reads = composerOptionsCalls
    await act(async () => takeComputerStatus({ node: STUDIO, status: status('online', 3) }))
    await settle()
    expect(composerOptionsCalls).toBeGreaterThan(reads)
    expect(await pickerModels()).toContain('Sonnet 5.5')
  })

  it('reads an older computer, which sends no revision, when the composer opens and not after', async () => {
    stubBridge(lists(1))
    await render()
    const reads = composerOptionsCalls
    expect(reads).toBeGreaterThan(0)
    await act(async () => pushLists(lists(2)))
    await settle()
    expect(composerOptionsCalls).toBe(reads)
  })
})
