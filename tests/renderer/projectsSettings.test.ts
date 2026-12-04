// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { newId } from '../../src/shared/net'
import { qualifyId } from '../../src/shared/threadRef'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { model, snapshot } from '../providerSnapshotFixture'
import { ProjectsSettings } from '../../src/renderer/components/settings/ProjectsSettings'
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
    await act(async () => { dialog.click() })
    expect(dialog.isConnected).toBe(true)
    await act(async () => { rejectRepositorySave(new Error('Repository save failed')) })
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Repository save failed')
    await act(async () => { dialog.click() })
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
    expect(remote).toHaveBeenCalledWith(node, 'providers.snapshots', { scope: { kind: 'project', projectId: 'remote' } })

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
