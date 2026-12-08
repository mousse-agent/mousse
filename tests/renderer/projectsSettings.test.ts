// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { newId } from '../../src/shared/net'
import { qualifyId } from '../../src/shared/threadRef'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useComputerModelsStore } from '../../src/renderer/lib/computerModels'
import { groupProjects } from '../../src/renderer/lib/projectGroups'
import { model, snapshot } from '../providerSnapshotFixture'
import { ProjectsSettings } from '../../src/renderer/components/settings/ProjectsSettings'
import { dismissToast, ToastHost } from '../../src/renderer/components/ui/Toast'
import { openProjectSettings, takePendingSettingsSection } from '../../src/renderer/lib/settingsNavigation'
import { useAppStore } from '../../src/renderer/stores/appStore'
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
    // Escape, not an outside click: an outside click never closes while the field holds the repository's name.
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
    takePendingSettingsSection()
    useAppStore.setState(previous)
    Reflect.deleteProperty(window, 'mousse')
    vi.unstubAllGlobals()
  }
})

it('keeps both scope pickers together and saves a shared model using each checkout’s provider', async () => {
  const node = newId('node')
  const localId = 'local'
  const remoteId = qualifyId(node, 'remote')
  const projects: Project[] = [
    { id: localId, name: 'Website', order: 0, path: '/local', createdAt: '', repositories: [] },
    { id: remoteId, node, checkoutOf: localId, name: 'Website', order: 1, path: '/remote', createdAt: '', repositories: [] }
  ]
  const previous = useAppStore.getState()
  const oldComputers = useComputersStore.getState()
  const request = vi.fn(async () => ({}))
  const shared = model('shared', { label: 'Shared model' })
  const snapshots = vi.fn(async () => [snapshot({
    instanceId: 'local-claude',
    models: { entries: [shared, model('local-only', { label: 'Local only' })] }
  })])
  const remote = vi.fn(async () => [snapshot({
    instanceId: 'remote-claude',
    models: { entries: [shared, model('remote-only', { label: 'Remote only' })] }
  })])
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Object.assign(window, { mousse: { providers: { snapshots, remote }, platformRequest: { request } } })
  useAppStore.setState({ projects, profileReady: false })
  useComputersStore.setState({ devices: [{ node, name: 'Studio PC', state: 'open', kind: 'computer' }] as typeof oldComputers.devices })
  openProjectSettings(localId)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(createElement(ProjectsSettings)) })
    expect(host.textContent).not.toContain('Choose one computer')
    expect(host.textContent).not.toContain('Scope')
    expect(host.querySelector('[aria-label="Computer"]')?.textContent).toContain('All computers')
    expect(host.querySelector('[aria-label="Project"]')?.textContent).toContain('Website')
    // The qualified id: the routed call refuses a bare project id sent with `node` ("more than one computer").
    expect(remote).toHaveBeenCalledWith(node, 'providers.snapshots', { scope: { kind: 'project', projectId: remoteId } })

    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label^="Default model:"]')!.click() })
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    const common = options.find((item) => item.textContent?.includes('Shared model'))
    expect(options.map((item) => item.textContent).join(' ')).not.toMatch(/Local only|Remote only/)
    expect(common).toBeDefined()
    await act(async () => { common!.click() })
    expect(request).toHaveBeenCalledWith('projects.setSettings', { projectId: localId, model: expect.objectContaining({ model: 'shared', instanceId: 'local-claude' }) })
    expect(request).toHaveBeenCalledWith('projects.setSettings', { projectId: remoteId, model: expect.objectContaining({ model: 'shared', instanceId: 'remote-claude' }) })
  } finally {
    act(() => root.unmount())
    host.remove()
    takePendingSettingsSection()
    useAppStore.setState(previous)
    useComputersStore.setState(oldComputers)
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
    takePendingSettingsSection()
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

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
const click = (target: Element | null | undefined) => act(async () => { (target as HTMLElement).click() })
const buttonNamed = (within: ParentNode, text: string) =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === text)
const lastDialog = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1)!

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

it("asks for a checkout's new folder from its current one, and shows a refusal as a toast", async () => {
  const project: Project = { id: 'p1', name: 'Mousse', order: 0, path: '/p/Mousse', createdAt: '', repositories: [] }
  const changeFolder = vi.fn(async (): Promise<unknown> => {
    throw new Error("Error invoking remote method 'projects:changeFolder': Error: That folder is already the project Docs.")
  })
  const { host, close } = await showProjects([project], project.id, { platformRequest: { request: vi.fn(async () => ({})) }, projects: { changeFolder } })
  try {
    await click(host.querySelector('[aria-label="Change folder for /p/Mousse"]'))
    await settle()
    expect(changeFolder).toHaveBeenCalledWith('p1', '/p/Mousse')
    expect(document.querySelector('.ui-toast')?.textContent).toContain('Could not change the folder · That folder is already the project Docs.')
  } finally {
    close()
  }
})

it("of another computer's checkout browses that computer's folders and moves it there, saying a refusal in the dialog", async () => {
  const node = newId('node')
  const there: Project = { id: qualifyId(node, 'p2'), node, name: 'Mousse', order: 0, path: '/p/Mousse', createdAt: '', repositories: [] }
  // That computer's folders: /srv holds app.
  const request = vi.fn(async (method: string, params: { path?: string }) => {
    if (method !== 'folders.browse') return {}
    return params.path === '/srv/app'
      ? { path: '/srv/app', parent: '/srv', folders: [] }
      : { path: '/srv', parent: '/', folders: [{ name: 'app', path: '/srv/app' }] }
  })
  const changeFolder = vi.fn(async () => undefined)
  const setFolder = vi.fn(async (): Promise<unknown> => {
    throw new Error("Error invoking remote method 'projects:setFolder': Error: That folder is already the project Docs.")
  })
  const { host, close } = await showProjects([there], there.id, { platformRequest: { request }, projects: { changeFolder, setFolder } })
  try {
    await click(host.querySelector('[aria-label="Change folder for /p/Mousse"]'))
    await settle()
    expect(changeFolder).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledWith('folders.browse', { node })
    const dialog = lastDialog()
    await click(buttonNamed(dialog, 'app'))
    await settle()
    await click(dialog.querySelector('button[type="submit"]'))
    await settle()
    expect(setFolder).toHaveBeenCalledWith(there.id, '/srv/app')
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('That folder is already the project Docs.')
    await settle()
  } finally {
    close()
  }
})
