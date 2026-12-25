// @vitest-environment jsdom
/**
 * The editor item of a thread that runs on another computer, mounted: what a click on it comes to for each
 * state of the connection, and what asking for more does. The daemon and the main process are replaced by `window.mousse`.
 * Every state is one terse line and one action; longer words are a tooltip or sit behind a link.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteOpenResult } from '../../src/shared/remoteEditor'
import type { EditorInfo } from '../../src/shared/types'

const code: EditorInfo = { id: 'vscode', label: 'VS Code', kind: 'editor', remote: true }
const state = vi.hoisted(() => ({
  route: 'mousse' as 'mousse' | 'ssh' | 'none',
  devices: [] as Array<Record<string, unknown>>,
  openDevice: vi.fn()
}))

vi.mock('../../src/renderer/stores/editorsStore', () => {
  const editors = [{ id: 'vscode', label: 'VS Code', kind: 'editor', remote: true }]
  return {
    useEditorsStore: (select: (value: { editors: unknown[] }) => unknown) => select({ editors }),
    loadEditors: async () => undefined,
    refreshEditors: async () => undefined
  }
})
vi.mock('../../src/renderer/lib/computers', () => ({
  UNKNOWN_COMPUTER_NAME: 'Another computer',
  useComputersStore: Object.assign((select: (value: { devices: unknown[] }) => unknown) => select({ devices: state.devices }), { getState: () => ({ devices: state.devices }) }),
  refreshComputers: async () => undefined,
  useComputers: () => ({ loaded: true, routed: true, byNode: {}, devices: state.devices }),
  useComputer: () => undefined
}))
vi.mock('../../src/renderer/components/sideCard/useRemoteRoute', () => ({
  useRemoteRoute: () => ({ kind: state.route, reload: () => undefined })
}))
vi.mock('../../src/renderer/lib/settingsNavigation', () => ({ openDevice: (node: string) => state.openDevice(node) }))
vi.mock('../../src/renderer/components/sideCard/EditorSshToast', () => ({ EditorSshToast: () => null }))
vi.mock('../../src/renderer/components/devices/ApproveSshRouteDialog', () => ({ ApproveSshRouteDialog: () => null }))

vi.mock('../../src/renderer/hooks/useActiveProjectPath', () => ({
  useActiveProjectLocation: () => ({ projectId: 'project-1', path: null, key: null, workspaceThreadId: null })
}))

const { OpenInEditor, OpenInRemoteEditor } = await import('../../src/renderer/components/sideCard/EditorMenuButton')
const { useAppStore } = await import('../../src/renderer/stores/appStore')

const NODE = 'nod_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const SELF = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const THREAD = `${NODE}:t1`

describe('the editor item when the thread in view changes', () => {
  let host: HTMLDivElement
  let root: Root
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
  }
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('button')].map((item) => item.textContent?.trim())

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    state.route = 'mousse'
    state.devices = [{ node: SELF, self: true, name: 'This computer', state: 'open' }, { node: NODE, name: 'Computer B', state: 'open', platform: 'linux' }]
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it('does not show what an open started in the previous thread came to', async () => {
    let refuse!: () => void
    const openRemote = vi.fn(() => new Promise<RemoteOpenResult>((resolve) => { refuse = () => resolve({ ok: false, reason: 'connection', failure: 'editor_off' }) }))
    ;(window as unknown as { mousse: unknown }).mousse = { editors: { openRemote, list: async () => [code] } }
    const remote = (id: string) => ({ id, node: NODE, projectId: 'project-1' })
    useAppStore.setState({ profileId: 'p1', threads: [remote(THREAD), remote(`${NODE}:t2`)] as never, activeThreadId: THREAD })
    act(() => root.render(createElement(OpenInEditor)))
    await settle()
    const open = [...host.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === 'Open in VS Code')!
    await act(async () => { open.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(host.textContent).toContain('Checking')

    act(() => useAppStore.setState({ activeThreadId: `${NODE}:t2` }))
    await settle()
    refuse()
    await settle()
    expect(host.textContent).not.toContain('Checking')
    expect(buttons()).toContain('Open in VS Code')
    expect(buttons().some((label) => label?.startsWith('Ask'))).toBe(false)
  })

  it('an editor refused for the level there asks for Full, waits, and opens once it is given', async () => {
    const request = vi.fn(async () => ({}))
    const openRemote = vi.fn(async (): Promise<RemoteOpenResult> => ({ ok: false, reason: 'connection', failure: 'editor_off' }))
    ;(window as unknown as { mousse: unknown }).mousse = { platformRequest: { request }, editors: { openRemote, list: async () => [code] } }
    useAppStore.setState({ profileId: 'p1', threads: [{ id: THREAD, node: NODE, projectId: 'project-1' }] as never, activeThreadId: THREAD })
    const there = async (level: string, ask: object = { state: 'none' }) => {
      state.devices = [state.devices[0]!, { ...state.devices[1], there: { kind: 'level', level, isMe: false, raise: level === 'full' ? [] : ['full'], ask } }]
      act(() => root.render(createElement(OpenInEditor, { key: 'same' })))
      await settle()
    }
    const press = async (label: string) => {
      await act(async () => [...host.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === label)!.click())
      await settle()
    }
    await there('read')
    await press('Open in VS Code')
    expect(host.textContent).toContain('Needs Full on')
    await press('Ask for Full')
    expect(request).toHaveBeenCalledWith('netEngine.access.ask', { node: NODE, level: 'full' })
    await there('read', { state: 'waiting', level: 'full' })
    expect(host.textContent).toContain('Asked · waiting')
    expect(buttons()).not.toContain('Ask for Full')
    await there('full')
    await press('Open')
    expect(openRemote).toHaveBeenCalledTimes(2)
  })
})
