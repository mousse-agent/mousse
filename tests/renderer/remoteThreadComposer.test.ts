// @vitest-environment jsdom
/**
 * The composer of a thread on another computer works with that computer: `/` and `@` list its skills (the thread's
 * project's too, and a new chat's project's before its thread exists), skills it cannot list say so, `/new` starts the
 * new chat there, the model picker's Add provider opens its Providers, the context popover shows where it compacts, the
 * permission chip forks the thread into another mode, and a file or project of this computer is refused in
 * plain words. A thread of this computer keeps this computer's. Mounted over a stubbed bridge; that computer answers
 * `bridge.hub.composerOptions` and `threads.fork`.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkillDescriptor } from '../../src/shared/integrations'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { ContextUsageSnapshot, Thread } from '../../src/shared/types'
import { setContextRingInComposer } from '../../src/renderer/lib/contextRingSetting'
import { resetComputerModelsForTest } from '../../src/renderer/lib/computerModels'
import { ToastHost } from '../../src/renderer/components/ui/Toast'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer and its notices only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const STUDIO = 'nod_0123456789abcdefghjkmnpqrs'
const now = new Date().toISOString()
const thread = (id: string, node?: string): Thread => ({
  id, name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0,
  modelOverride: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, ...(node ? { node } : {})
}) as unknown as Thread
const REMOTE = thread(`${STUDIO}:thread-a`, STUDIO)
const LOCAL = thread('thread-a')

const catalog = (): LlmProviderOption[] => [{ id: 'claude-subscription', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] }]
const settings = (): MousseSettings => ({
  provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'ask' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)
/** A skill of this computer only. */
const localSkill: SkillDescriptor = { id: 'mousse-profile:here-only', name: 'here-only', description: 'Only on this computer', rootPath: '/s', skillPath: '/s/SKILL.md', scope: 'global', source: 'mousse-profile' }

const DEPLOY = { id: 'mousse-project:deploy', name: 'deploy', description: 'Ship the studio build', scope: 'project', source: 'mousse-project' }
const LINT = { id: 'mousse-project:lint', name: 'lint', description: 'Lint the app', scope: 'project', source: 'mousse-project' }
const PERSONAL = { id: 'mousse-profile:personal', name: 'personal', description: 'A personal skill there' }

/**
 * What the studio's composer offers: a new chat there in no project gets its personal skills, its thread (thread-a,
 * in p1) and a new chat drafted in one of its projects that project's too. `studioSkills` stands in for its answer:
 * `unreadable` leaves the skills out, as a computer that could not list them does.
 */
function studioOptions(params: { threadId?: string; projectId?: string }) {
  const project = params.threadId === 'thread-a' ? 'p1' : params.projectId
  const skills = studioSkills === 'none' ? [] : project === 'p1' ? [DEPLOY] : project ? [LINT] : [PERSONAL]
  return {
    providers: studioProviders,
    defaultModel: null,
    permission: studioPermission,
    ...(studioSkills === 'unreadable' ? {} : { skills })
  }
}

const usage = (): ContextUsageSnapshot => ({ percent: 12, used: 120_000, limit: 1_000_000, modelName: 'opus', source: 'measured', categories: [{ label: 'Messages', color: '#22c55e', tokens: 120_000 }] })

let root: Root
let host: HTMLElement
let createAndSelect: ReturnType<typeof vi.fn>
/** A new chat's thread being made (it never answers: these tests check what happens before). */
let create: ReturnType<typeof vi.fn>
let composerOptionsCalls: Array<{ target: string; threadId?: string; projectId?: string }>
/** The models the studio offers; none until a provider is added there. */
let studioProviders: LlmProviderOption[]
let studioSkills: 'listed' | 'none' | 'unreadable'
let studioPermission: { defaultMode: string; limit?: string }
/** Holds the studio's answers to `bridge.hub.composerOptions` until it settles, when set. */
let studioAnswers: Promise<void> | undefined
/** The studio's `thread.fork`. */
let fork: ReturnType<typeof vi.fn>

function stubBridge(): void {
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
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: catalog(), agentTypes: [] })
    }),
    skills: section({ list: () => Promise.resolve({ skills: [localSkill] }) }),
    threads: section({
      createAndSelect: (...args: unknown[]) => createAndSelect(...args),
      create: (...args: unknown[]) => create(...args),
      fork: (...args: unknown[]) => fork(...args)
    }),
    orchestrator: section({ getContextUsage: async () => usage(), isTurnActive: async () => false }),
    chatReferences: section({ resolve: async (reference: unknown) => reference }),
    platformRequest: section({
      request: async (method: string, params: { target: string; threadId?: string; projectId?: string }) => {
        if (method !== 'bridge.hub.composerOptions') return pending()
        composerOptionsCalls.push(params)
        await studioAnswers
        return studioOptions(params)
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

/** The chat of `shown`; a new chat (`newChat`) has no messages yet, and `draft` is where it is set to run. */
async function render(shown: Thread, newChat?: { draft: Record<string, unknown>; state?: Record<string, unknown> }): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    activeThreadId: shown.id, threads: [shown], composerDrafts: {}, composerReferences: {},
    composerWorkspaceDrafts: newChat ? { [shown.id]: newChat.draft } : {},
    messages: newChat ? [] : [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }],
    ...newChat?.state
  } as never)
  const studio = { node: STUDIO, name: 'Studio', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [STUDIO]: { node: STUDIO, name: 'Studio' } }, devices: [studio] } as never)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

async function click(element: Element | undefined | null): Promise<void> {
  await act(async () => { (element as HTMLElement).click() })
  await settle(3)
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  createAndSelect = vi.fn(async (_name?: string, _projectId?: string, opts?: { node?: string }) => thread(opts?.node ? `${opts.node}:thread-new` : 'thread-new', opts?.node))
  composerOptionsCalls = []
  create = vi.fn(() => new Promise(() => undefined))
  studioProviders = catalog()
  studioSkills = 'listed'
  studioPermission = { defaultMode: 'ask' }
  studioAnswers = undefined
  fork = vi.fn(() => new Promise(() => undefined))
  // What another computer offers is read afresh in each test.
  resetComputerModelsForTest()
  stubBridge()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  setContextRingInComposer(false)
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const chip = () => host.querySelector<HTMLButtonElement>('.composer-permission-chip')

describe('the permission chip of a thread there', () => {
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.composer-permission-mode')]

  it('forks it into another mode, says what stays, and leaves its own mode as it is when that computer refuses', async () => {
    fork = vi.fn(async () => { throw new Error('Studio lets this device use Ask before acting at most.') })
    await render(REMOTE)
    const toasts = createRoot(document.body.appendChild(document.createElement('div')))
    act(() => toasts.render(createElement(ToastHost)))
    await click(chip())
    expect(rows().map((row) => row.querySelector('.composer-permission-mode-name')?.textContent)).toEqual(['Fork in Auto-accept edits', 'Fork in Full access'])
    expect(document.querySelector('.composer-permission-stays')?.textContent).toBe('Running subagents and the pull request link stay in this thread.')
    await click(rows()[1])
    await settle()
    expect(fork).toHaveBeenCalledWith(REMOTE.id, { permissionMode: 'full' })
    expect(chip()?.getAttribute('aria-label')).toBe('Permissions: Ask before acting')
    expect(document.querySelector('.ui-toast')?.textContent).toContain('Studio lets this device use Ask before acting at most.')
    act(() => toasts.unmount())
  })
})
