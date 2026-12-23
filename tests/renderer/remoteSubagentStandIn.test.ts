// @vitest-environment jsdom
/**
 * A subagent on another computer has a stand-in thread on the computer whose agent started it. Wherever the stand-in
 * shows, it names the computer and the model the subagent really has, and opening the subagent opens its real thread.
 *
 * Here the stand-in is on Laptop and this computer shows it: the subagent runs on this computer, or on Studio.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DeviceSection } from '../../src/renderer/components/sideCard/DeviceSection'
import { SideThreadColumn } from '../../src/renderer/components/sideChats/SideThreadColumn'
import { threadModelOf } from '../../src/renderer/components/ThreadRowDetails'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { openSubagentThread } from '../../src/renderer/lib/sideThreadActions'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { newId } from '../../src/shared/net'
import { getDefaultSettings } from '../../src/shared/settings'
import type { Thread, ThreadRunsOn } from '../../src/shared/types'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A bridge whose every call stays pending and every subscription is a no-op, with `overrides` on top. */
function bridge(overrides: Record<string, Record<string, unknown>>): unknown {
  const pending: Record<string, unknown> = {}
  pending.then = () => pending
  pending.catch = () => pending
  pending.finally = () => pending
  const node = (path: string[]): unknown => new Proxy(() => {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined
      const own = path.length === 1 ? overrides[path[0]]?.[String(key)] : undefined
      return own ?? node([...path, String(key)])
    },
    apply: (_target, _this, args) => (path.at(-1)?.startsWith('on') ? () => {} : (void args, pending))
  })
  return node([])
}

const LAPTOP = newId('node')
const STUDIO = newId('node')
const STAND_IN = `${LAPTOP}:standin-1`
const HERE: ThreadRunsOn = { node: newId('node'), computerName: 'My PC', ref: 'real-1', local: true }
const ON_STUDIO: ThreadRunsOn = { node: STUDIO, computerName: 'studio.local', ref: `${STUDIO}:real-1` }

const standIn = (over: Partial<Thread> = {}): Thread => ({
  id: STAND_IN, name: 'Checker', projectId: null, node: LAPTOP, createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:00.000Z', runsOn: HERE, ...over
}) as Thread

let root: Root
let host: HTMLElement
const initialState = useAppStore.getState()
const initialComputers = useComputersStore.getState()

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    orchestrator: { getMessages: async () => [], pendingQuestions: async () => [] },
    settings: { get: async () => getDefaultSettings(), getOptions: async () => ({ llmProviders: [] }) }
  })
  const online = (node: string, name: string) => ({ node, name, online: true }) as never
  useComputersStore.setState({ loaded: true, byNode: { [LAPTOP]: online(LAPTOP, 'Laptop'), [STUDIO]: online(STUDIO, 'Studio') } })
  useAppStore.setState({ activeThreadId: 'home', profileId: 'p1', profileReady: true, workspaceReady: true, messages: [] })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialState, true)
  useComputersStore.setState(initialComputers, true)
  vi.unstubAllGlobals()
})

const show = async (thread: Thread) => {
  useAppStore.setState({ threads: [thread] })
  await act(async () => { root.render(createElement(SideThreadColumn, { threadId: STAND_IN, kind: 'subagent' })) })
  return {
    badge: host.querySelector('.side-thread-computer')?.textContent,
    line: host.querySelector('.composer-banner')?.textContent,
    opens: Boolean(host.querySelector('button.composer-banner-row')),
    model: host.querySelector('.composer-model-btn')
  }
}

it('names the computer the subagent runs on, the same in the badge and in the line above the composer', async () => {
  expect(await show(standIn())).toMatchObject({
    badge: 'This computer', line: 'This subagent runs on this computer. Open its thread to follow it or write to it.', opens: true
  })
  expect(await show(standIn({ runsOn: ON_STUDIO }))).toMatchObject({
    badge: 'Studio', line: 'This subagent runs on Studio. Open its thread there to follow it or write to it.', opens: true
  })
  // Not connected to it: there is nothing to open, and the line says so.
  expect(await show(standIn({ runsOn: { node: newId('node'), computerName: 'Server', unpaired: true } }))).toMatchObject({
    badge: 'Server', line: expect.stringContaining('runs on Server. This computer isn\'t connected to it'), opens: false
  })
})

it('names that computer at the top of the card beside the thread too, and never as offline for the one that lists it', async () => {
  const card = async (thread: Thread) => {
    useAppStore.setState({ threads: [thread], activeThreadId: STAND_IN, messages: [{ id: 'm1' }] as never })
    await act(async () => { root.render(createElement(DeviceSection, { threadId: STAND_IN, projectId: null })) })
    return host.querySelector('.side-card-header-row')?.textContent
  }
  expect(await card(standIn({ offline: true }))).toBe('This computer')
  expect(await card(standIn({ offline: true, runsOn: ON_STUDIO }))).toBe('Studio')
  useComputersStore.setState({ byNode: { [STUDIO]: { node: STUDIO, name: 'Studio', online: false } as never } })
  expect(await card(standIn({ runsOn: ON_STUDIO }))).toBe('Studiooffline')
  // Any other thread names the computer that lists it, which runs it.
  expect(await card(standIn({ offline: true, runsOn: undefined }))).toContain('offline')
})

it('shows the model the subagent runs on, never one of its own, and none until it is known', async () => {
  expect((await show(standIn())).model).toBeNull()
  expect(threadModelOf(standIn(), 'claude')).toBeNull()
  const model = { instanceId: 'codex', llmProvider: 'codex', model: 'model-there', name: 'Model There' }
  const known = await show(standIn({ modelOverride: model }))
  expect(known.model?.textContent).toContain('Model There')
  // It is that computer's to change, and a pick here would change this computer's default.
  expect((known.model as HTMLButtonElement).disabled).toBe(true)
  expect(threadModelOf(standIn({ modelOverride: model }), 'claude')).toMatchObject({ providerId: 'codex' })
})

it('opens the real thread wherever the subagent is clicked', async () => {
  const row = (computer?: object) => ({ childThreadId: STAND_IN, title: 'Checker', tasks: [], waitingOn: [], ...(computer ? { computer } : {}) }) as never
  const opened = vi.fn()
  useAppStore.setState({ subagentsByParent: { home: [row({ node: HERE.node, name: 'My PC', online: true, ref: 'real-1', local: true })] } })
  await openSubagentThread(STAND_IN, { ctrlKey: true } as never, opened)
  expect(opened).toHaveBeenLastCalledWith('real-1')
  // Nothing to open there yet: its stand-in says why.
  useAppStore.setState({ subagentsByParent: { home: [row()] } })
  await openSubagentThread(STAND_IN, { ctrlKey: true } as never, opened)
  expect(opened).toHaveBeenLastCalledWith(STAND_IN)
})
