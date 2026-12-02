// @vitest-environment jsdom
/**
 * A new chat set to run on another computer, in a project only that computer has: the computer menu lists this computer
 * and that one, and offers Add to machine, which adds the project to this computer too. Mounted over a stubbed bridge.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MousseSettings } from '../../src/shared/settings'
import type { Thread } from '../../src/shared/types'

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
  provider: { llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'ask' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)

let root: Root
let host: HTMLElement
const requests: Array<{ method: string; params: unknown }> = []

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
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }),
    platformRequest: section({
      request: (method: string, params: unknown) => {
        requests.push({ method, params })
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

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  requests.length = 0
  stubBridge()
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

it("offers Add to machine for another computer's project this computer lacks, with this computer first", async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  const draft = { id: 'draft-1', name: 'New thread', createdAt: now, updatedAt: now, order: 0 } as unknown as Thread
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    appInfo: { deviceName: 'Laptop' },
    activeThreadId: draft.id, threads: [draft], composerDrafts: {}, composerReferences: {}, messages: [],
    projects: [{ id: `${PC}:web-app`, name: 'web-app', path: 'E:\code\web-app', createdAt: now, order: 0, node: PC }],
    composerWorkspaceDrafts: { [draft.id]: { node: PC, projectId: `${PC}:web-app`, worktreeEnabled: false } }
  } as never)
  const pc = { node: PC, name: 'ANIMATRIX', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [PC]: { node: PC, name: 'ANIMATRIX' } }, devices: [pc] } as never)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()

  await act(async () => button('Run on')!.click())
  await settle(3)
  const items = [...document.querySelectorAll('[role="menu"][aria-label="Run on"] button')].map((item) => item.textContent)
  expect(items).toEqual(['Laptop', 'ANIMATRIX', 'Add to machine'])
  await act(async () => button('Add to machine')!.click())
  await settle()
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain('Add web-app to a computer')
  expect(dialog.querySelector('[aria-label="Computer"]')!.textContent).toContain('Laptop')
  // The project is read on the computer that has it.
  expect(requests).toContainEqual({ method: 'sourceControl.projectSource', params: { projectId: `${PC}:web-app` } })
}, 60_000)

it('updates Run on as a computer’s projects load, it goes offline or reconnects, and a failed read offers Retry', async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  const { takeComputerProjects } = await import('../../src/renderer/lib/computerProjects')
  const draft = { id: 'draft-2', name: 'New thread', createdAt: now, updatedAt: now, order: 0 } as unknown as Thread
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    appInfo: { deviceName: 'Laptop' },
    activeThreadId: draft.id, threads: [draft], composerDrafts: {}, composerReferences: {}, messages: [],
    projects: [
      { id: 'app', name: 'app', path: 'C:\code\app', createdAt: now, order: 0 },
      { id: `${PC}:app`, name: 'app', path: 'E:\code\app', createdAt: now, order: 0, node: PC, sameAs: 'app' }
    ],
    composerWorkspaceDrafts: { [draft.id]: { projectId: 'app', worktreeEnabled: false } }
  } as never)
  const pc = { node: PC, name: 'ANIMATRIX', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  const self = { node: 'nod_self', name: 'Laptop', caps: ['settings'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: true, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [PC]: { node: PC, name: 'ANIMATRIX' } }, devices: [self, pc] } as never)
  takeComputerProjects([{ node: PC, kind: 'loading', revision: 1 }])
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()

  const menu = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Run on"] button')]
  await act(async () => button('Run on')!.click())
  await settle(3)
  // Being read: listed, not pickable yet.
  expect(menu().map((item) => item.textContent)).toEqual(['Laptop', 'ANIMATRIX', 'Add to machine'])
  expect(menu()[1]!.disabled).toBe(true)
  // Its list arrives with the project: pickable.
  await act(async () => takeComputerProjects([{ node: PC, kind: 'ready', revision: 2, live: true }]))
  expect(menu()[1]!.disabled).toBe(false)

  // With its last project list still held, an offline computer remains in the menu.
  await act(async () => {
    takeComputerProjects([{ node: PC, kind: 'ready', revision: 3, live: false }])
    useComputersStore.setState({ devices: [self, { ...pc, state: 'closed' }] } as never)
  })
  const offline = menu().find((item) => item.textContent?.includes('ANIMATRIX'))
  expect(offline?.textContent ?? '').toContain('Offline')
  expect(offline?.getAttribute('aria-disabled')).toBe('true')
  await act(async () => offline?.click())
  expect(useAppStore.getState().composerWorkspaceDrafts[draft.id]?.node).toBeUndefined()

  await act(async () => useComputersStore.setState({ devices: [self, pc] } as never))
  const reconnected = menu().find((item) => item.textContent === 'ANIMATRIX')
  expect(reconnected?.disabled).toBe(false)

  // Its read failed: the row offers Retry, which asks the service to read it again.
  await act(async () => takeComputerProjects([{ node: PC, kind: 'failed', revision: 4, failure: 'error', code: 'deadline_exceeded' }]))
  expect(menu()[1]!.getAttribute('aria-label')).toMatch(/couldn’t read animatrix’s projects/i)
  await act(async () => menu()[1]!.click())
  expect(requests).toContainEqual({ method: 'bridge.computerProjects.retry', params: { node: PC } })
}, 60_000)
