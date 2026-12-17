// @vitest-environment jsdom
/**
 * Sidebar rows show their state: an empty project offers New thread, project rows have a disclosure chevron and a
 * tooltip with their folder, pinned threads list first, pinned cards carry the pin on their meta line, threads
 * of no project form "No project", the Projects tree's last group, thread titles keep their full text, and the project menu holds every project action, the rare Git one in a submenu. While a menu is open
 * the sidebar is marked so other rows do not light their actions.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditorInfo, Project, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const actions = vi.hoisted(() => ({
  selectThread: vi.fn(async () => undefined),
  createAndSelectThread: vi.fn(async () => undefined),
  createAndSelectNoProjectThread: vi.fn(async () => undefined),
  createAndSelectProjectThread: vi.fn(async () => undefined)
}))
vi.mock('../../src/renderer/lib/threadActions', () => actions)
vi.mock('../../src/renderer/components/StartFromPullRequestDialog', () => ({ StartFromPullRequestDialog: () => null }))
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useSidebarOpenStore } = await import('../../src/renderer/lib/sidebarOpen')
const { useEditorsStore } = await import('../../src/renderer/stores/editorsStore')

const at = '2026-11-05T10:00:00.000Z'
const project = (id: string, name: string, over: Partial<Project> = {}): Project => ({ id, name, path: `/p/${name}`, createdAt: at, order: 0, ...over })

const EDITORS: EditorInfo[] = [
  { id: 'cursor', label: 'Cursor', kind: 'editor' },
  { id: 'files', label: 'Finder', kind: 'files' }
]

const editorsApi = { open: vi.fn(async () => undefined), list: vi.fn(async () => EDITORS) }
const writeText = vi.fn(async () => undefined)

function preload(): unknown {
  const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => undefined)
  const group = (known: Record<string, unknown> = {}) => new Proxy(known, { get: (target, key: string) => target[key] ?? call(key) })
  return new Proxy({ editors: group(editorsApi) } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? group()
  })
}

const appKeys = ['projects', 'threads', 'threadActivity', 'activeThreadId', 'threadsSidebarView', 'sidebarMode'] as const
const appInitial = useAppStore.getInitialState()
const appOriginal = Object.fromEntries(appKeys.map((key) => [key, appInitial[key]]))

let root: Root
let host: HTMLElement

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = preload()
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  useEditorsStore.setState({ editors: EDITORS })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  useSidebarOpenStore.setState({ groups: new Set(), archived: false })
  act(() => root.unmount())
  host.remove()
  act(() => dismissToast())
  document.body.innerHTML = ''
  useAppStore.setState(appOriginal)
  useEditorsStore.setState({ editors: null })
  vi.clearAllMocks()
})

function show(threads: Thread[], options: { view?: 'projects' | 'threads'; projects?: Project[] } = {}) {
  useAppStore.setState({
    projects: options.projects ?? [project('p1', 'Mousse')],
    threads,
    threadActivity: {},
    activeThreadId: null,
    threadsSidebarView: options.view ?? 'projects',
    sidebarMode: 'projects'
  })
  act(() => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost))))
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const click = (target: Element) => act(() => { (target as HTMLElement).click() })
const key = (target: Element, init: KeyboardEventInit) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!
const openMenu = (name = 'Mousse') => click(host.querySelector(`[aria-label="More actions for ${name}"]`)!)

describe('the project menu', () => {
  it('runs "Trust this repository\'s Git settings" for the project, from the Git submenu opened by pointer', async () => {
    const trustGitSettings = vi.fn(async () => ({ filters: [] }))
    ;(window as unknown as { mousse: Record<string, unknown> }).mousse = new Proxy({ projects: { trustGitSettings } } as Record<string, unknown>, {
      get: (target, name: string) => target[name] ?? (preload() as Record<string, unknown>)[name]
    })
    show([])
    openMenu()
    act(() => { menuItem('Git').parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })) })
    click(menuItem('Trust this repository\'s Git settings'))
    await flush()
    expect(trustGitSettings).toHaveBeenCalledWith('p1')
    expect(menu()).toBeNull()
  })

  it('offers Trust this repository\'s Git settings on a project of another computer, and asks that computer', async () => {
    const trustGitSettings = vi.fn(async () => ({ filters: [] }))
    ;(window as unknown as { mousse: Record<string, unknown> }).mousse = new Proxy({ projects: { trustGitSettings } } as Record<string, unknown>, {
      get: (target, name: string) => target[name] ?? (preload() as Record<string, unknown>)[name]
    })
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    show([], { projects: [project(`${node}:p2`, 'Mousse', { node })] })
    openMenu()
    act(() => { menuItem('Git').parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })) })
    click(menuItem('Trust this repository\'s Git settings'))
    await flush()
    expect(trustGitSettings).toHaveBeenCalledWith(`${node}:p2`)
  })
})
