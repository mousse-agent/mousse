// @vitest-environment jsdom
/**
 * A clone in Add to machine and in New project, on this computer and on another, over a stubbed bridge: what it shows
 * while it runs, Cancel, why it failed, and that it can be started again. The four go through one implementation.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AddToMachineDialog } from '../../src/renderer/components/AddToMachineDialog'
import { NewProjectDialog } from '../../src/renderer/components/NewProjectDialog'
import { dismissToast, ToastHost } from '../../src/renderer/components/ui/Toast'
import { cloneProblem, describeClone } from '../../src/renderer/lib/clone'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { useSourceControl } from '../../src/renderer/lib/sourceControl'
import { newOperationState } from '../../src/renderer/components/git/gitOperationLogic'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useGitOperationStore } from '../../src/renderer/stores/gitOperationStore'
import type { CloneProgress } from '../../src/shared/cloneProgress'
import type { GitOperationEvent, Project } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MAC = 'nod_mac'
const project = (id: string, path: string, node?: string): Project => ({ id, name: id, path, createdAt: '', order: 0, ...(node ? { node } : {}) })

interface CloneCall { params: Record<string, unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void }
let clones: CloneCall[]
let cancels: unknown[]
let host: HTMLDivElement
let root: Root
const onAdded = vi.fn()
// The store subscribes once, for good: every event goes to what it subscribed.
const listeners: Array<(event: GitOperationEvent) => void> = []

beforeEach(() => {
  clones = []
  cancels = []
  onAdded.mockClear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  const request = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    if (method === 'sourceControl.status') return { providers: [{ id: 'github', name: 'GitHub', state: 'connected', account: 'me' }] }
    if (method === 'sourceControl.repositories') return { repositories: [], fetchedAt: Date.now() }
    if (method === 'sourceControl.projectSource') return { repository: 'acme/web-app', branch: 'main' }
    if (method === 'folders.browse') return { path: '/dev', parent: '/', folders: [] }
    if (method === 'sourceControl.cancelClone') { cancels.push(params); return { cancelled: true } }
    if (method === 'sourceControl.clone') return new Promise((resolve, reject) => clones.push({ params, resolve, reject }))
    throw new Error(`unexpected ${method}`)
  }
  Object.assign(window, { mousse: {
    app: { setAttentionCount: async () => undefined },
    git: { onOperation: (listener: (event: GitOperationEvent) => void) => { listeners.push(listener); return () => undefined } },
    platformRequest: { request }
  } })
  useSourceControl.setState({ computers: {} })
  useGitOperationStore.setState({ operations: {}, waiting: {} })
  useComputersStore.setState({ loaded: true, byNode: { [MAC]: { node: MAC, name: 'Mac mini', online: true } } } as never)
  useAppStore.setState({ sidebarMode: 'threads', newProjectOpen: false, newProjectParent: null, threads: [], projects: [project('here', '/dev/here'), project(`${MAC}:there`, '/dev/there', MAC)] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  // A clone goes on without its dialog: end each, so none runs into the next test.
  await act(async () => { for (const clone of clones) clone.reject({ code: 'git_cancelled', message: '' }) })
  await settle()
  act(() => { root.unmount(); dismissToast() })
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const settle = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const text = () => document.body.textContent ?? ''
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.trim() === label)
const cancelButton = () => button('Cancel') ?? button('Cancel clone')
const bar = () => document.querySelector('[role="progressbar"]')
const alert = () => document.querySelector('[role="alert"]')?.textContent ?? ''
const event = async (patch: Partial<GitOperationEvent> & Pick<GitOperationEvent, 'phase'>) => {
  await act(async () => { for (const listener of listeners) listener({ operationId: clones.at(-1)!.params.operationId as string, kind: 'clone', path: '/dev/web-app', at: 0, ...patch }) })
}
const progress = (value: CloneProgress) => event({ phase: 'progress', progress: value })
const fail = async (error: Record<string, unknown>) => { await act(async () => { clones.at(-1)!.reject(error) }); await settle() }

const addToMachine = (node: string, online = true, initialNode?: string) => async () => {
  const from = node ? project('here', '/dev/here') : project(`${MAC}:there`, '/dev/there', MAC)
  await act(async () => root.render(createElement('div', null, createElement(AddToMachineDialog, {
    project: from,
    projects: useAppStore.getState().projects,
    // Opened for one computer, another comes before it in the list.
    devices: [...(initialNode ? [{ node: 'nod_first', name: 'First', caps: ['read', 'chat', 'write'], kind: 'computer', self: false, revoked: false, state: 'open' }] : []), { node: MAC, name: 'Mac mini', caps: ['read', 'chat', 'write'], kind: 'computer', self: false, revoked: false, state: online ? 'open' : 'offline' }] as never,
    places: { source: from, here: Boolean(node), computers: new Map(node ? [] : [[MAC, 'yes' as const]]), unlisted: 'no' as const },
    lists: { service: 'answered', byNode: { [MAC]: !online ? { kind: 'failed', revision: 1, failure: 'error' } : { kind: 'ready', revision: 1, live: true, projects: useAppStore.getState().projects.filter((entry) => entry.node === MAC) } } } as never,
    ...(node ? {} : { here: 'This Mac' }),
    ...(initialNode ? { initialNode } : {}),
    onAdded,
    onClose: () => undefined
  }), createElement(ToastHost))))
  await settle()
}
const newProject = (node: string) => async () => {
  await act(async () => root.render(createElement('div', null, createElement(NewProjectDialog), createElement(ToastHost))))
  await act(async () => useAppStore.getState().setNewProjectOpen(true))
  await settle()
  if (node) {
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Computer"]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent?.includes('Mac mini'))!.click())
  }
  const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'acme/web-app')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle()
}
const press = {
  add: async () => { await act(async () => button('Clone')!.click()); await settle() },
  make: async () => {
    const row = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent?.includes('acme/web-app'))!
    await act(async () => row.click())
    await settle()
  }
}

describe.each([
  ['Add to machine, on another computer', addToMachine(MAC), press.add, MAC],
  ['Add to machine, opened for another computer from the project menu', addToMachine(MAC, true, MAC), press.add, MAC],
  ['Add to machine, on this computer', addToMachine(''), press.add, ''],
  ['New project, on another computer', newProject(MAC), press.make, MAC],
  ['New project, on this computer', newProject(''), press.make, '']
])('%s', (_name, show, start, node) => {
  const there = node ? 'Mac mini' : ''

  it('shows where the clone is, and Cancel stops it where it runs', async () => {
    await show()
    await start()
    expect(clones).toHaveLength(1)
    expect(clones[0]!.params).toMatchObject({ repository: 'acme/web-app', operationId: expect.any(String), ...(node ? { node } : {}) })
    expect(bar()).toBeNull()
    await event({ phase: 'started', cancellable: true })
    await progress({ stage: 'downloading', percent: 27, receivedBytes: 25.5 * 1024 ** 2, bytesPerSecond: 4.5 * 1024 ** 2 })
    expect(bar()?.getAttribute('aria-valuenow')).toBe('27')
    expect(text()).toContain('Downloading')
    expect(text()).toContain('25.5 MB · 4.5 MB/s')
    // A stage Git gives no percentage for has no bar.
    await progress({ stage: 'files' })
    expect(bar()).toBeNull()

    await act(async () => cancelButton()!.click())
    expect(cancels).toEqual([{ operationId: clones[0]!.params.operationId, ...(node ? { node } : {}) }])
    await fail({ code: 'git_cancelled', message: 'The clone was cancelled.' })
    expect(alert()).toBe('')
    expect(cancelButton()).toBeUndefined()
  })

  it('says why it failed, keeps Git’s output and the choices, and clones again', async () => {
    await show()
    await start()
    await fail({ code: 'clone_failed', message: 'x', details: { reason: 'signed_out', gitOutput: ['gh auth login', 'fatal: no sign-in'] } })
    expect(alert()).toContain('GitHub is not signed in')
    expect(alert()).toContain(there)
    expect(document.querySelector('details pre')?.textContent).toBe('gh auth login\nfatal: no sign-in')
    await start()
    expect(clones).toHaveLength(2)
    const { operationId: _first, ...before } = clones[0]!.params
    const { operationId: _second, ...after } = clones[1]!.params
    expect(after).toEqual(before)
    expect(alert()).toBe('')
  })
})

describe('a computer with an older Mousse', () => {
  it.each([['Add to machine', addToMachine(MAC), press.add], ['New project', newProject(MAC), press.make]])('clones from %s without progress, and says so', async (_name, show, start) => {
    await show()
    await start()
    await fail({ code: 'computer_outdated', message: 'Update Mousse on Mac mini to do this.', details: { method: 'sourceControl.clone' } })
    expect(clones).toHaveLength(2)
    expect(clones[1]!.params).not.toHaveProperty('operationId')
    expect(text()).toContain('older Mousse')
    expect(cancelButton()?.disabled).toBe(true)
    expect(bar()).toBeNull()
    // It sends Git's words alone; the reason is read here.
    await fail({ code: 'clone_failed', message: "GitHub clone failed: Cloning into '/dev/x'..." })
    expect(alert()).toContain('older Mousse that stops a clone')
  })
})

it('keeps the computer, the folder and the progress in Add to machine when that computer goes offline, and clones again once it is back', async () => {
  await addToMachine(MAC)()
  await press.add()
  await progress({ stage: 'downloading', percent: 27 })
  await addToMachine(MAC, false)()
  expect(bar()?.getAttribute('aria-valuenow')).toBe('27')
  await fail({ code: 'outcome_uncertain', message: 'x', details: { node: MAC, offline: true } })
  expect(alert()).toContain('Mac mini went offline during the clone')
  expect(document.querySelector('[aria-label="Computer"]')?.textContent).toContain('Mac mini')
  expect(text()).toContain('Clone into')
  expect(button('Clone')?.disabled).toBe(true)
  await addToMachine(MAC)()
  await press.add()
  expect(clones).toHaveLength(2)
  expect(clones[1]!.params.path).toBe(clones[0]!.params.path)
})

it('goes on when Add to machine closes: the chat stays where it is, and a toast says it is ready', async () => {
  await addToMachine(MAC)()
  await press.add()
  await act(async () => root.render(createElement(ToastHost)))
  await act(async () => clones[0]!.resolve({ project: project('web-app', '/dev/web-app') }))
  await settle()
  expect(onAdded).not.toHaveBeenCalled()
  expect(text()).toContain('web-app')
  expect(text()).toContain('Mac mini')
})

describe('what a clone says', () => {
  const state = { ...newOperationState('op', 'clone', 0), phase: 'running' as const, progress: { stage: 'unpacking' as const, percent: 3 } }
  it('says when nothing was heard for a while, and only then', () => {
    expect(describeClone(state, 9_000, 'Mac mini').note).toBeNull()
    expect(describeClone(state, 14_000, 'Mac mini').note).toContain('14s')
    expect(describeClone({ ...state, heardAt: 13_000 }, 14_000, 'Mac mini').note).toBeNull()
  })
  it.each([
    ['the computer went offline while it cloned', { code: 'outcome_uncertain', message: 'x', details: { node: MAC, offline: true } }, /went offline during the clone.*may still finish/],
    ['it was offline before', { code: 'computer_offline', message: 'Mac mini is offline.' }, /Mac mini is offline/],
    ['the time ran out', { code: 'deadline_exceeded', message: 'x' }, /time limit/],
    ['a folder that is not empty', { code: 'project_refused', message: 'That folder is not empty. Choose a new or empty folder.' }, /not empty/],
    ['another clone runs there', { code: 'clone_failed', message: 'x', details: { reason: 'busy' } }, /already running on Mac mini/],
    ['a reason this Mousse does not know', { code: 'clone_failed', message: 'fatal: new words', details: { reason: 'later' } }, /fatal: new words/]
  ])('%s', (_name, error, words) => {
    expect(cloneProblem(error, 'Mac mini').message).toMatch(words)
  })
})
