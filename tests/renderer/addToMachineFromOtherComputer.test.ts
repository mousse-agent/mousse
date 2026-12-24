// @vitest-environment jsdom
/**
 * A new chat set to run on another computer, in a project only that computer has: the computer menu lists that computer
 * (not this one, which lacks the project) and offers Add to machine, which can add the project to this computer too.
 * Mounted over a stubbed bridge.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { MousseSettings } from '../../src/shared/settings'
import type { Project, Thread } from '../../src/shared/types'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const PC = 'nod_0123456789abcdefghjkmnpqrs'
const now = new Date().toISOString()
const settings = (): MousseSettings => ({
  provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'ask' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)

let root: Root
let host: HTMLElement
const requests: Array<{ method: string; params: unknown }> = []

function stubBridge(answer: (method: string) => unknown = () => undefined): void {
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
    platformRequest: section({
      request: (method: string, params: unknown) => {
        requests.push({ method, params })
        const result = answer(method)
        if (result !== undefined) return Promise.resolve(result)
        return method === 'sourceControl.projectSource' ? Promise.resolve({ repository: 'acme/web-app', branch: 'main' }) : pending()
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
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  requests.length = 0
  stubBridge()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

it('keeps a clone on its qualified project when the list arrives just before its reply', async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  const { takeComputerProjects } = await import('../../src/renderer/lib/computerProjects')
  const { groupProjects } = await import('../../src/renderer/lib/projectGroups')
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  const repositoryOrigin = `origin_${'a'.repeat(64)}`
  const mine: Project = { id: 'app', name: 'app', path: '/local/app', createdAt: now, order: 0 }
  const other: Project = { id: `${PC}:lib`, name: 'lib', path: '/remote/lib', createdAt: now, order: 0, node: PC }
  const cloned: Project = { id: `${PC}:checkout`, name: 'web-app', path: '/remote/web-app', createdAt: now, order: 1, node: PC }
  const draft: Thread = { id: 'draft-3', name: 'New thread', createdAt: now, updatedAt: now, order: 0 }
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    appInfo: { deviceName: 'Laptop' }, activeThreadId: draft.id, threads: [draft],
    composerDrafts: {}, composerReferences: {}, messages: [], projects: [mine, other],
    composerWorkspaceDrafts: { [draft.id]: { projectId: mine.id, worktreeEnabled: false } }
  } as never)
  const pc = { node: PC, name: 'ANIMATRIX', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [PC]: { node: PC, name: 'ANIMATRIX' } }, devices: [pc] } as never)
  takeComputerProjects([{ node: PC, kind: 'ready', revision: 1, live: true }])
  stubBridge((method) => {
    if (method === 'sourceControl.status') return { providers: [{ id: 'github', state: 'connected' }] }
    if (method === 'sourceControl.projectSource') return { repository: 'acme/web-app', repositoryOrigin }
    if (method === 'folders.browse') return { path: '/remote', parent: '/', folders: [{ name: 'lib', path: other.path }] }
    if (method !== 'sourceControl.clone') return undefined
    useAppStore.getState().setProjects([mine, other, { ...cloned, repositoryOrigin: null }])
    return { project: { ...cloned, repositoryOrigin } }
  })
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
  await act(async () => button('Run on')!.click())
  await act(async () => button('Add to machine')!.click())
  await settle()
  await act(async () => button('Clone')!.click())
  await settle()
  const state = useAppStore.getState()
  expect(state.composerWorkspaceDrafts[draft.id]).toMatchObject({ node: PC, projectId: cloned.id, localProjectId: mine.id })
  expect(state.projects.filter(({ id }) => id === cloned.id)).toHaveLength(1)
  expect(groupProjects(state.projects).groups.find(({ id }) => id === mine.id)?.members.map(({ id }) => id)).toEqual([mine.id, cloned.id])
}, 60_000)
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})
