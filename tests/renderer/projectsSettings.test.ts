// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useComputerModelsStore } from '../../src/renderer/lib/computerModels'
import { groupProjects } from '../../src/renderer/lib/projectGroups'
import { ProjectsSettings } from '../../src/renderer/components/settings/ProjectsSettings'
import { dismissToast, ToastHost } from '../../src/renderer/components/ui/Toast'
import { openProjectSettings, takePendingSettingsRequest } from '../../src/renderer/lib/settingsNavigation'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { describePermissionMode, PERMISSION_MODES } from '../../src/shared/permissionMode'
import { model, snapshot } from '../providerSnapshotFixture'
import type { Project } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('opens on the chosen project and saves the permission to exactly the selected projects', async () => {
  const projects: Project[] = [
    { id: 'one', name: 'One', order: 0, path: '/one', createdAt: '', repositories: [] },
    { id: 'two', name: 'Two', order: 1, path: '/two', createdAt: '', repositories: ['example/two'] }
  ]
  const previous = useAppStore.getState()
  let rejectRepositorySave!: (error: Error) => void
  const request = vi.fn(async (method: string, params: { projectId: string; permissionMode: 'full' | null; repositories?: string[] }) => {
    if (method === 'projects.setSettings' && params.repositories) {
      return new Promise((_resolve, reject) => { rejectRepositorySave = reject })
    }
    if (method === 'projects.setSettings') {
      const updated = useAppStore.getState().projects.map((project) => project.id === params.projectId
        ? { ...project, threadDefaults: { permissionMode: params.permissionMode } } : project)
      useAppStore.getState().setProjects(updated)
      return { projects: updated }
    }
    return {}
  })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('window', Object.assign(window, { mousse: { platformRequest: { request } } }))
  useAppStore.setState({ projects, profileReady: false })
  openProjectSettings('two')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const choose = async (label: string, option: string) => {
    await act(async () => { host.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${label}"]`)!.click() })
    const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === option)
    expect(choice, option).toBeDefined()
    await act(async () => { choice!.click() })
  }
  try {
    await act(async () => { root.render(createElement(ProjectsSettings)) })
    expect(host.querySelector('[aria-label="Project"]')?.textContent).toContain('Two')
    expect(host.querySelector('[aria-label="Default permission mode"]')?.textContent).toContain('Inherit')

    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Edit example/two"]')!.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    await act(async () => { dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click() })
    const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await act(async () => { escape() })
    expect(dialog.isConnected).toBe(true)
    await act(async () => { rejectRepositorySave(new Error('Repository save failed')) })
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Repository save failed')
    await act(async () => { escape() })
    expect(dialog.isConnected).toBe(false)

    await choose('Default permission mode', 'Inherit')
    expect(request).toHaveBeenCalledWith('projects.setSettings', { projectId: 'two', permissionMode: null })
    await choose('Default permission mode', 'Full access')
    expect(useAppStore.getState().projects.map((project) => project.threadDefaults?.permissionMode)).toEqual([undefined, 'full'])
    await choose('Project', 'All projects')
    await choose('Default permission mode', 'Inherit')
    expect(useAppStore.getState().projects.map((project) => project.threadDefaults?.permissionMode)).toEqual([null, null])
  } finally {
    act(() => root.unmount())
    host.remove()
    takePendingSettingsRequest()
    useAppStore.setState(previous)
    Reflect.deleteProperty(window, 'mousse')
    vi.unstubAllGlobals()
  }
})

/** Settings → Projects opened on `projectId` with a toast host, for the Checkouts tests; `close` puts everything back. */
async function showProjects(projects: Project[], projectId: string, mousse: Record<string, unknown>) {
  const previous = useAppStore.getState()
  const previousModels = useComputerModelsStore.getState()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Object.assign(window, { mousse })
  useAppStore.setState({ projects, profileReady: false })
  openProjectSettings(projectId)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const close = () => {
    act(() => dismissToast())
    act(() => root.unmount())
    host.remove()
    // The dialogs float outside the host.
    document.querySelectorAll('[role="dialog"]').forEach((dialog) => dialog.remove())
    takePendingSettingsRequest()
    useAppStore.setState(previous)
    useComputerModelsStore.setState(previousModels, true)
    Reflect.deleteProperty(window, 'mousse')
    vi.unstubAllGlobals()
  }
  try {
    await act(async () => { root.render(createElement('div', null, createElement(ProjectsSettings), createElement(ToastHost))) })
  } catch (error) {
    close()
    throw error
  }
  return { host, close }
}

it('reads models for the selected projects only while choosing a model', async () => {
  const projects = ['one', 'two'].map((id, order) => ({ id, name: id, path: '/' + id, createdAt: '', order, repositories: [] }))
  let projectReads = 0
  let answer!: (entries: ReturnType<typeof snapshot>[]) => void
  const snapshots = async (scope: { kind: string }) => {
    if (scope.kind !== 'project') return []
    projectReads++
    return new Promise<ReturnType<typeof snapshot>[]>((resolve) => { answer = resolve })
  }
  const { host, close } = await showProjects(projects, 'one', { providers: { snapshots } })
  try {
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(projectReads).toBe(0)
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label^="Default model:"]')!
    trigger.focus()
    await click(trigger)
    expect(projectReads).toBe(1)
    await new Promise(requestAnimationFrame)
    await act(async () => { answer([snapshot({ models: { entries: [model('opus')] } })]) })
    await new Promise(requestAnimationFrame)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Search models')
    await click(trigger)
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(projectReads).toBe(1)
  } finally {
    close()
  }
})

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
const click = (target: Element | null | undefined) => act(async () => { (target as HTMLElement).click() })
const buttonNamed = (within: ParentNode, text: string) =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === text)
const lastDialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1)!

it('offers every permission mode for a project on another computer', async () => {
  const there: Project = { id: 'nod_b:one', node: 'nod_b', name: 'There', order: 0, path: '/p/there', createdAt: '', repositories: [] }
  const { host, close } = await showProjects([there], there.id, { platformRequest: { request: vi.fn(async () => ({})) } })
  try {
    await click(host.querySelector('[role="combobox"][aria-label="Default permission mode"]'))
    const options = [...document.querySelectorAll('[role="option"]')]
    expect(options.map((option) => option.textContent?.trim())).toEqual(['Inherit', ...PERMISSION_MODES.map(describePermissionMode)])
    expect(options.filter((option) => option.getAttribute('aria-disabled') === 'true')).toEqual([])
  } finally {
    close()
  }
})

it('adds a checkout to the project without changing its first folder', async () => {
  const first: Project = { id: '652b2863-7759-4529-ab46-8dba0579d866', name: 'Mousse', order: 0, path: '/p/Mousse', createdAt: '', repositories: [] }
  const second: Project = { ...first, id: 'a654fff4-0c08-4e30-afaf-98db0ac2964f', order: 1, path: '/p/mousse-next', checkoutOf: first.id }
  const request = vi.fn(async (method: string, params: { path?: string }) => {
    if (method === 'projects.open') return { project: second }
    if (method === 'folders.browse') return params.path === second.path
      ? { path: second.path, parent: '/p', folders: [] }
      : { path: '/p', parent: '/', folders: [{ name: 'mousse-next', path: second.path }] }
    return {}
  })
  const { host, close } = await showProjects([first], first.id, { platformRequest: { request } })
  try {
    await click(buttonNamed(host, 'Add checkout'))
    await settle()
    await click(buttonNamed(lastDialog(), 'mousse-next'))
    await settle()
    await click(lastDialog().querySelector('button[type="submit"]'))
    await settle()
    expect(request).toHaveBeenCalledWith('projects.open', { path: second.path, checkoutLink: { id: first.id, name: first.name, repositories: [] } })
    expect(useAppStore.getState().projects.map((project) => project.path)).toEqual(['/p/Mousse', '/p/mousse-next'])
    // A checkout of the same project, so the sidebar still lists one Mousse.
    expect(groupProjects(useAppStore.getState().projects).groups.map((group) => group.members.map((member) => member.id))).toEqual([[first.id, second.id]])
    expect(host.querySelector('[aria-label="Change folder for /p/Mousse"]')).toBeTruthy()
    expect(host.querySelector('[aria-label="Change folder for /p/mousse-next"]')).toBeTruthy()
  } finally {
    close()
  }
})
