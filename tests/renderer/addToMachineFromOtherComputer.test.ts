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
