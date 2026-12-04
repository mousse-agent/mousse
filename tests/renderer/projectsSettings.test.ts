// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ProjectsSettings } from '../../src/renderer/components/settings/ProjectsSettings'
import { openProjectSettings, takePendingSettingsSection } from '../../src/renderer/lib/settingsNavigation'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Project } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('opens on the chosen project and saves the permission to exactly the selected projects', async () => {
  const projects: Project[] = [
    { id: 'one', name: 'One', order: 0, path: '/one', createdAt: '', repositories: [] },
    { id: 'two', name: 'Two', order: 1, path: '/two', createdAt: '', repositories: [] }
  ]
  const previous = useAppStore.getState()
  const request = vi.fn(async (method: string, params: { projectId: string; permissionMode: 'full' | null }) => {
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
