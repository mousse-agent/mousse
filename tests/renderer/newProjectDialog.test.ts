// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Project } from '../../src/shared/types'

const actions = vi.hoisted(() => ({
  createAndSelectThread: vi.fn(async () => undefined),
  createAndSelectProjectThread: vi.fn(async () => undefined),
  createAndSelectNoProjectThread: vi.fn(async () => undefined),
  listProjectAndStartThread: vi.fn(async (_project: unknown) => undefined)
}))
const remote = vi.hoisted(() => ({ openRemoteProject: vi.fn() }))
vi.mock('../../src/renderer/lib/threadActions', () => actions)
vi.mock('../../src/renderer/lib/remoteComputers', () => ({ openRemoteProject: remote.openRemoteProject, remoteErrorMessage: (_e: unknown, name: string) => `Could not reach ${name}`, remoteReason: (_e: unknown, name: string) => `Could not reach ${name}` }))
vi.mock('../../src/renderer/components/WindowCaptionButtons', () => ({ WindowCaptionButtons: () => null }))
vi.mock('../../src/renderer/components/TitleBarNav', () => ({ TitleBarNav: () => null }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { TitleBar } = await import('../../src/renderer/components/TitleBar')
const { NewProjectDialog } = await import('../../src/renderer/components/NewProjectDialog')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useComputersStore } = await import('../../src/renderer/lib/computers')
const { qualifyId } = await import('../../src/shared/threadRef')
const { useSourceControl } = await import('../../src/renderer/lib/sourceControl')

const project = (id: string, path: string, extra: Partial<Project> = {}): Project => ({ id, name: id, path, createdAt: '2026-10-01T00:00:00.000Z', order: 0, ...extra })

let host: HTMLDivElement
let root: Root
/** What the daemon answers about GitHub: the account, and its repositories when connected. */
const github: { status: Record<string, unknown>; repositories: { nameWithOwner: string; private: boolean }[] } = { status: {}, repositories: [] }
/** The GitHub account of the Mac mini, and what it answers to a clone or a folder read. */
const mac: { status: Record<string, unknown>; folders: Record<string, unknown> } = { status: {}, folders: {} }
const platform = vi.fn(async (method: string, params?: { node?: string; path?: string }): Promise<unknown> => {
  const there = params?.node === 'nod_mac'
  if (method === 'sourceControl.status') return { providers: [there ? mac.status : github.status] }
  if (method === 'sourceControl.repositories') return { repositories: there ? [] : github.repositories, fetchedAt: Date.now() }
  if (method === 'sourceControl.connect' && there) {
    mac.status = { ...mac.status, operation: { id: 'op1', phase: 'code', code: 'AB12-CD34', url: 'https://github.com/login/device' } }
    return mac.status
  }
  if (method === 'sourceControl.clone' && there) {
    return { project: project('p9', '/Users/me/dev/web-app') }
  }
  if (method === 'folders.browse' && there) return mac.folders[params?.path ?? '']
  throw new Error(`unexpected ${method}`)
})
const api = {
  open: vi.fn(async (_target?: unknown): Promise<Project | null> => null),
  chooseFolder: vi.fn(async (): Promise<string | null> => null),
  cloneRepository: vi.fn(async (_input: unknown): Promise<{ project: { id: string; name: string; path: string } }> => ({ project: { id: 'web-app', name: 'web-app', path: 'C:\\dev\\web-app' } }))
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(window, {
    mousse: {
      app: { setAttentionCount: vi.fn(async () => undefined) },
      projects: { open: api.open, chooseFolder: api.chooseFolder },
      github: { cloneRepository: api.cloneRepository },
      platformRequest: { request: platform }
    }
  })
  useSourceControl.setState({ computers: {} })
  github.status = { id: 'github', name: 'GitHub', state: 'signed-out' }
  mac.status = { id: 'github', name: 'GitHub', state: 'connected', account: 'me' }
  mac.folders = {}
  useComputersStore.setState({ loaded: true, byNode: {} })
  useAppStore.setState({
    sidebarMode: 'threads',
    newProjectOpen: false,
    newProjectParent: null,
    projects: [project('a', 'C:\\dev\\a'), project('b', 'C:\\dev\\b')],
    threads: []
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  act(() => dismissToast())
})

const show = async () => {
  await act(async () => root.render(createElement('div', null, createElement(TitleBar), createElement(NewProjectDialog), createElement(ToastHost))))
}
// New project… in the pencil's menu, opened from the keyboard.
const openDialog = async () => {
  const pencil = host.querySelector<HTMLButtonElement>('button[aria-label="New thread"]')!
  await act(async () => { pencil.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')].find((entry) => entry.textContent?.startsWith('New project…'))!
  await act(async () => item.click())
}
const dialog = () => host.querySelector<HTMLElement>('[role="dialog"][aria-label="New project"]')
const input = () => dialog()!.querySelector<HTMLInputElement>('input')!
const rowTitles = () => [...dialog()!.querySelectorAll('[role="option"] .thread-search-result-title')].map((title) => title.textContent)
const press = async (key: string) => {
  await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
}

const pickMac = async () => {
  useComputersStore.setState({ loaded: true, byNode: { nod_mac: { node: 'nod_mac', name: 'Mac mini', online: true } } })
  await show()
  await openDialog()
  await act(async () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="Computer"]')!.click())
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => !dialog()!.contains(entry) && entry.textContent?.includes('Mac mini'))!
  await act(async () => option.click())
}

it('ends browsing when another computer is picked, so a folder listed by one is never added on another', async () => {
  mac.folders = { '': { path: '/Users/me', parent: null, folders: [] } }
  await pickMac()
  await press('Enter')
  expect(rowTitles()[0]).toBe('Add this folder')
  await act(async () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="Computer"]')!.click())
  const here = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => !dialog()!.contains(entry) && entry.textContent === 'This computer')!
  await act(async () => here.click())
  expect(rowTitles()).not.toContain('Add this folder')
  expect(remote.openRemoteProject).not.toHaveBeenCalled()
})

it('opens straight in clone mode when requested and resets on a plain open', async () => {
  await show()
  await act(async () => useAppStore.getState().setNewProjectOpen(true, 'clone'))
  expect(input().placeholder).toBe('Paste a GitHub URL or owner/name…')
  await act(async () => useAppStore.getState().setNewProjectOpen(false))
  await openDialog()
  expect(input().placeholder).toBe('Paste a GitHub URL or folder path, or name a new project…')
})
