// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '../../src/shared/types'
import type { Device } from '../../src/renderer/lib/netDevices'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { AddToMachineDialog } = await import('../../src/renderer/components/AddToMachineDialog')
const { useSourceControl } = await import('../../src/renderer/lib/sourceControl')
const { qualifyId } = await import('../../src/shared/threadRef')
const { newId } = await import('../../src/shared/net')
const { withRows } = await import('../../src/renderer/lib/computerProjects')
const { draftProjectPlaces } = await import('../../src/renderer/lib/addToMachine')
type ComputerProjectList = import('../../src/shared/bridge/computerProjects').ComputerProjectList

/**
 * What the dialog gets from the composer for `of` (a project here, or with `node` of that computer): where the project
 * is and each computer's project list, as the service says them (ready unless `states` says otherwise).
 */
const where = (of: Project, projects: Project[], nodes: string[], states: Record<string, Partial<ComputerProjectList>> = {}) => {
  const lists = {
    service: 'answered' as const,
    byNode: withRows(
      Object.fromEntries(nodes.map((node) => [node, { node, kind: 'ready', revision: 1, live: true, ...states[node] } as ComputerProjectList])),
      projects
    )
  }
  const places = draftProjectPlaces({ projectId: of.id, worktreeEnabled: false, ...(of.node ? { node: of.node } : {}) }, projects, lists)!
  return { places, lists }
}

const project = (id: string, path: string, extra: Partial<Project> = {}): Project => ({ id, name: id.split(':').pop()!, path, createdAt: '2026-10-01T00:00:00.000Z', order: 0, ...extra })
const device = (node: string, name: string, extra: Partial<Device> = {}): Device =>
  ({ node, name, caps: [], keyEpoch: 1, expiresAt: 0, self: false, revoked: false, state: 'open', kind: 'computer', ...extra }) as Device

const MAC = newId('node')
/** Where browsing the Mac mini starts: its home folder and its disk. */
const places = { path: null, parent: null, folders: [{ name: 'Home', path: '/Users/me' }, { name: 'Macintosh HD', path: '/' }] }
const home = { path: '/Users/me', parent: '/Users', folders: [{ name: 'dev', path: '/Users/me/dev' }] }
const dev = { path: '/Users/me/dev', parent: '/Users/me', folders: [{ name: 'api', path: '/Users/me/dev/api' }] }
/** What the Mac mini answers: its GitHub account, its folders, and a clone. */
const mac: { github: Record<string, unknown>; folders: Record<string, unknown>; clone: () => Promise<unknown> } = { github: {}, folders: {}, clone: async () => ({}) }
const platform = vi.fn(async (method: string, params?: { node?: string; path?: string }): Promise<unknown> => {
  if (method === 'sourceControl.projectSource') return { repository: 'acme/web-app', branch: 'feature/login' }
  if (params?.node !== MAC) throw new Error(`unexpected ${method} here`)
  if (method === 'sourceControl.status') return { providers: [mac.github] }
  if (method === 'sourceControl.connect') {
    mac.github = { ...mac.github, operation: { id: 'op1', phase: 'code', code: 'AB12-CD34', url: 'https://github.com/login/device' } }
    return mac.github
  }
  if (method === 'folders.browse') {
    const view = mac.folders[params.path ?? '']
    if (!view) throw Object.assign(new Error('That folder does not exist on this computer.'), { code: 'not_found' })
    return view
  }
  if (method === 'sourceControl.clone') return await mac.clone()
  if (method === 'projects.open') throw Object.assign(new Error('Update Mousse on Mac mini to do this.'), { code: 'computer_outdated' })
  throw new Error(`unexpected ${method}`)
})

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(window, { mousse: { platformRequest: { request: platform } } })
  useSourceControl.setState({ computers: {} })
  mac.github = { id: 'github', name: 'GitHub', state: 'connected', account: 'me' }
  mac.folders = { '': places, '/Users/me': home, '/Users/me/dev': dev }
  mac.clone = async () => ({ project: project('p9', '/Users/me/dev/web-app') })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const local = project('web-app', 'C:\\dev\\web-app')
/** The Mac mini has another project in ~/dev; the Studio already has web-app; the old laptop is offline. */
const show = async (extra: Project[] = [], states: Record<string, Partial<ComputerProjectList>> = {}, source = local) => {
  const onAdded = vi.fn()
  const onClose = vi.fn()
  const projects = [source, project(`${MAC}:api`, '/Users/me/dev/api', { node: MAC }), project('nod_studio:web', '/home/s/web-app', { node: 'nod_studio', sameAs: source.id }), ...extra]
  await act(async () => root.render(createElement(AddToMachineDialog, {
    project: source,
    projects,
    devices: [device('nod_studio', 'Studio'), device('nod_old', 'Old laptop', { state: 'closed' }), device(MAC, 'Mac mini')],
    ...where(source, projects, ['nod_studio', 'nod_old', MAC], states),
    onAdded,
    onClose
  })))
  await act(async () => { await Promise.resolve() })
  return { onAdded, onClose }
}
const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]')!
const button = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.trim() === label)!
const labelled = (label: string) => dialog().querySelector<HTMLElement>(`[aria-label="${label}"]`)!
const click = async (element: HTMLElement) => { await act(async () => element.click()) }
/** Lets that computer's answers about the folder picked come in. */
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const press = async (input: HTMLElement, key: string) => { await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })) }) }
const hint = () => dialog().querySelector('[role="status"]')?.textContent ?? ''

it('clones the project on a computer without it, on the branch here, into its projects folder; the composer gets that project', async () => {
  const repositoryOrigin = `origin_${'a'.repeat(64)}`
  // A routed clone already names the project by its qualified id.
  mac.clone = async () => ({ project: project(qualifyId(MAC, 'p9'), '/Users/me/dev/web-app', { repositoryOrigin }) })
  const { onAdded } = await show()
  // Only computers without it, the connected one first; the Studio already has it.
  expect(dialog().querySelector('[aria-label="Computer"]')!.textContent).toContain('Mac mini')
  expect(dialog().textContent).toContain('acme/web-app')
  expect(dialog().textContent).toContain('feature/login')
  // The path bar: the folders down to the clone's own, each one to go to.
  expect(button('dev')).toBeTruthy()
  expect(button('web-app')).toBeTruthy()
  expect(dialog().textContent).toContain('Connected · me')
  await click(button('Clone'))
  expect(platform).toHaveBeenCalledWith('sourceControl.clone', { node: MAC, provider: 'github', repository: 'acme/web-app', path: '/Users/me/dev/web-app', branch: 'feature/login' })
  expect(onAdded).toHaveBeenCalledWith(MAC, expect.objectContaining({ id: qualifyId(MAC, 'p9'), node: MAC, repositoryOrigin }))
})

it("offers that computer's checkout of it first, and uses it without cloning", async () => {
  const { onAdded } = await show([project(`${MAC}:old`, '/Users/me/dev/web-app-old', { node: MAC, similarTo: 'web-app' })])
  expect(dialog().textContent).toContain('Its checkout there')
  await click(button('Add'))
  expect(platform).not.toHaveBeenCalledWith('sourceControl.clone', expect.anything())
  expect(onAdded).toHaveBeenCalledWith(MAC, expect.objectContaining({ id: `${MAC}:old` }))
})

it('can still use an existing checkout on a computer that predates project links', async () => {
  const source = { ...local, id: '652b2863-7759-4529-ab46-8dba0579d866' }
  const existing = project(`${MAC}:old`, '/Users/me/dev/web-app-old', { node: MAC, similarTo: source.id })
  const { onAdded } = await show([existing], {}, source)
  await click(button('Add'))
  expect(platform).toHaveBeenCalledWith('projects.open', expect.objectContaining({ path: existing.path }))
  expect(onAdded).toHaveBeenCalledWith(MAC, existing)
})

it('picks where the clone goes by browsing that computer', async () => {
  mac.folders = {
    ...mac.folders,
    '/Users/me/dev': { path: '/Users/me/dev', parent: '/Users/me', folders: [{ name: 'work', path: '/Users/me/dev/work' }] },
    '/Users/me/dev/work': { path: '/Users/me/dev/work', parent: '/Users/me/dev', folders: [] }
  }
  await show()
  await click(labelled('Browse Mac mini'))
  await settle()
  await click(button('work'))
  await settle()
  expect(hint()).toBe('')
  await click(button('Clone'))
  expect(platform).toHaveBeenCalledWith('sourceControl.clone', expect.objectContaining({ path: '/Users/me/dev/work/web-app' }))
})

it('clones into a typed path, saying which folders the clone makes there', async () => {
  await show()
  await click(labelled('Type a path'))
  const field = labelled('Folder on Mac mini') as HTMLInputElement
  // "~" is that computer's home folder, and a trailing "/" means "in this folder".
  await type(field, '~/code/new/')
  await press(field, 'Enter')
  await settle()
  expect(hint()).toContain('code/new')
  await click(button('Clone'))
  expect(platform).toHaveBeenCalledWith('sourceControl.clone', expect.objectContaining({ path: '/Users/me/code/new/web-app' }))
})

it('makes a new folder while browsing, which the clone creates', async () => {
  mac.folders = { ...mac.folders, '/Users/me/dev': { path: '/Users/me/dev', parent: '/Users/me', folders: [] } }
  await show()
  await click(labelled('Browse Mac mini'))
  await settle()
  await click(button('New folder'))
  const name = labelled('New folder name') as HTMLInputElement
  await type(name, 'scratch')
  await press(name, 'Enter')
  await settle()
  expect(hint()).toContain('scratch')
  await click(button('Clone'))
  expect(platform).toHaveBeenCalledWith('sourceControl.clone', expect.objectContaining({ path: '/Users/me/dev/scratch/web-app' }))
})

it('holds Clone back while the typed path is not a full one, keeps it on leaving the field, and Escape goes back', async () => {
  const { onClose } = await show()
  await click(labelled('Type a path'))
  const field = labelled('Folder on Mac mini') as HTMLInputElement
  await type(field, 'code/web-app')
  expect(button('Clone').disabled).toBe(true)
  // Leaving the field (as pressing Clone does) keeps the text to be fixed, and Clone held back.
  await act(async () => { field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
  expect((labelled('Folder on Mac mini') as HTMLInputElement).value).toBe('code/web-app')
  expect(button('Clone').disabled).toBe(true)
  await press(field, 'Escape')
  expect(dialog().querySelector('input[aria-label="Folder on Mac mini"]')).toBeNull()
  expect(onClose).not.toHaveBeenCalled()
  await click(button('Clone'))
  expect(platform).toHaveBeenCalledWith('sourceControl.clone', expect.objectContaining({ path: '/Users/me/dev/web-app' }))
})

it('connects GitHub on that computer from here when it is not, showing the code it relays, before Add is possible', async () => {
  mac.github = { id: 'github', name: 'GitHub', state: 'signed-out' }
  await show()
  expect(button('Clone').disabled).toBe(true)
  await click(button('Connect'))
  expect(platform).toHaveBeenCalledWith('sourceControl.connect', { node: MAC, provider: 'github' })
  expect(dialog().querySelector('[aria-label="One-time code"]')!.textContent).toBe('AB12-CD34')
})

it("shows that computer's refusal and changes nothing; Close does nothing else", async () => {
  mac.clone = async () => { throw Object.assign(new Error('That folder is not empty. Choose a new or empty folder.'), { code: 'project_refused' }) }
  const { onAdded, onClose } = await show()
  await click(button('Clone'))
  expect(dialog().querySelector('[role="alert"]')!.textContent).toBe('That folder is not empty. Choose a new or empty folder.')
  expect(onAdded).not.toHaveBeenCalled()
  await click(dialog().querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(onAdded).not.toHaveBeenCalled()
})

it("says when that computer's GitHub could not be checked, instead of checking forever", async () => {
  const usual = platform.getMockImplementation()!
  platform.mockImplementation(async (method: string) => {
    if (method === 'sourceControl.projectSource') return { repository: 'acme/web-app', branch: 'main' }
    throw Object.assign(new Error('Mac mini is offline.'), { code: 'peer_offline' })
  })
  try {
    await show()
    expect(dialog().textContent).toContain('Could not check')
    expect(dialog().textContent).not.toContain('Checking…')
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull()
  } finally {
    platform.mockImplementation(usual)
  }
})

describe('a project of another computer, from a computer without it', () => {
  /** This laptop has no projects; the Mac mini has web-app. What this laptop answers itself: its GitHub, folders, a clone. */
  const theirs = project(`${MAC}:web-app`, '/Users/me/dev/web-app', { node: MAC })
  const laptopFolders: Record<string, unknown> = {
    '': { path: null, parent: null, folders: [{ name: 'Home', path: '/home/me' }] },
    '/home/me': { path: '/home/me', parent: '/home', folders: [{ name: 'code', path: '/home/me/code' }] },
    '/home/me/code': { path: '/home/me/code', parent: '/home/me', folders: [] }
  }
  let read: () => Promise<unknown>
  beforeEach(() => {
    read = async () => ({ repository: 'acme/web-app', branch: 'main' })
    platform.mockImplementation(async (method: string, params?: { node?: string; path?: string; projectId?: string }) => {
      if (method === 'sourceControl.projectSource') return await read()
      if (params?.node !== undefined) throw new Error(`unexpected ${method} on ${params.node}`)
      if (method === 'sourceControl.status') return { providers: [{ id: 'github', name: 'GitHub', state: 'connected', account: 'me' }] }
      if (method === 'folders.browse') {
        const view = laptopFolders[params?.path ?? '']
        if (!view) throw Object.assign(new Error('That folder does not exist on this computer.'), { code: 'not_found' })
        return view
      }
      if (method === 'sourceControl.clone') return { project: project('cloned', '/home/me/code/web-app') }
      throw new Error(`unexpected ${method}`)
    })
  })
  afterEach(() => { platform.mockReset() })

  const showTheirs = async (devices = [device(MAC, 'Mac mini')]) => {
    const onAdded = vi.fn()
    const projects = [theirs, project('notes', '/home/me/code/notes')]
    const props = { project: theirs, projects, ...where(theirs, projects, [MAC]), here: 'Laptop', onAdded, onClose: vi.fn() }
    await act(async () => root.render(createElement(AddToMachineDialog, { ...props, devices })))
    await settle()
    return { onAdded, rerender: async (next: Device[]) => { await act(async () => root.render(createElement(AddToMachineDialog, { ...props, devices: next }))); await settle() } }
  }

  it('reads the project on the computer that has it, and clones it here; the composer gets this computer\'s project', async () => {
    const { onAdded } = await showTheirs()
    expect(platform).toHaveBeenCalledWith('sourceControl.projectSource', { projectId: `${MAC}:web-app` })
    expect(labelled('Computer').textContent).toContain('Laptop')
    expect(dialog().textContent).toContain('Clone into')
    await click(button('Clone'))
    expect(platform).toHaveBeenCalledWith('sourceControl.clone', { provider: 'github', repository: 'acme/web-app', path: '/home/me/code/web-app', branch: 'main' })
    expect(onAdded).toHaveBeenCalledWith('', expect.objectContaining({ id: 'cloned' }))
    expect(onAdded.mock.calls[0]![1].node).toBeUndefined()
  })

  it('says a failed read failed, with Retry, instead of "No GitHub remote"', async () => {
    let answer: (value: unknown) => void = () => undefined
    read = () => Promise.reject(Object.assign(new Error('Mac mini is not connected.'), { code: 'peer_offline' }))
    await showTheirs()
    expect(dialog().textContent).toContain('not connected')
    expect(dialog().textContent).not.toContain('No GitHub remote')
    expect(dialog().textContent).not.toContain('Clone into')
    read = () => new Promise((resolve) => { answer = resolve })
    await click(button('Retry'))
    // While it reads again, the dialog says so.
    expect(dialog().textContent).toContain('Reading the project on Mac mini')
    await act(async () => answer({ repository: 'acme/web-app' }))
    await settle()
    expect(dialog().textContent).toContain('Clone into')
  })
})

it('picks a computer that comes online while the dialog is open, without a click', async () => {
  const onAdded = vi.fn()
  const props = { project: local, projects: [local], ...where(local, [local], [MAC]), onAdded, onClose: vi.fn() }
  await act(async () => root.render(createElement(AddToMachineDialog, { ...props, devices: [device(MAC, 'Mac mini', { state: 'closed' })] })))
  await settle()
  expect(dialog().textContent).not.toContain('Clone into')
  await act(async () => root.render(createElement(AddToMachineDialog, { ...props, devices: [device(MAC, 'Mac mini')] })))
  await settle()
  expect(labelled('Computer').textContent).toContain('Mac mini')
  expect(dialog().textContent).toContain('Clone into')
})

it("waits for that computer's projects before offering where the clone goes, and says when they could not be read, with Retry", async () => {
  await show([], { [MAC]: { kind: 'loading' } })
  // The Mac mini is offered (it is not known to have the project), and the dialog says what it waits for.
  expect(labelled('Computer').textContent).toContain('Mac mini')
  expect(dialog().textContent).toContain('Reading Mac mini’s projects')
  expect(dialog().textContent).not.toContain('Clone into')
  // Its button waits too, saying why.
  const action = document.querySelector<HTMLButtonElement>('.settings-btn.primary')!
  expect(action.disabled).toBe(true)
  expect(action.title).toBe('Reading Mac mini’s projects…')

  await show([], { [MAC]: { kind: 'failed', failure: 'error', code: 'timeout' } })
  expect(dialog().textContent).toContain('Couldn’t read Mac mini’s projects')
  expect(dialog().textContent).not.toContain('Clone into')
  await click(labelled('Retry'))
  expect(platform).toHaveBeenCalledWith('bridge.computerProjects.retry', { node: MAC })
})

describe('the folders of a computer with no projects yet (#2124)', () => {
  /** The Mac mini has no projects, so browsing starts at its places. */
  const showEmpty = async () => {
    const projects = [local]
    await act(async () => root.render(createElement(AddToMachineDialog, {
      project: local, projects, devices: [device(MAC, 'Mac mini')], ...where(local, projects, [MAC]), onAdded: vi.fn(), onClose: vi.fn()
    })))
    await settle()
  }
  const list = () => dialog().querySelector<HTMLElement>('.clone-folder-list')!

  it('shows a spinner while its places load, and no New folder', async () => {
    let answer: (value: unknown) => void = () => undefined
    mac.folders = { ...mac.folders, '': undefined as never }
    const base = platform.getMockImplementation()!
    platform.mockImplementation(async (method, params) =>
      method === 'folders.browse' && !params?.path ? await new Promise((resolve) => { answer = resolve }) : await base(method, params))
    await showEmpty()
    expect(list().getAttribute('aria-busy')).toBe('true')
    expect(button('New folder')).toBeUndefined()
    await act(async () => answer(places))
    await settle()
    expect(list().textContent).toContain('Home')
    // Its places are disks and its home folder: a folder is made in one of them, not among them.
    expect(button('New folder')).toBeUndefined()
    platform.mockImplementation(base)
  })

  it('says when its places could not be read, with Retry that reads them again', async () => {
    mac.folders = { ...mac.folders, '': undefined as never }
    const base = platform.getMockImplementation()!
    platform.mockImplementation(async (method, params) =>
      method === 'folders.browse' && !params?.path ? Promise.reject(Object.assign(new Error('Mac mini did not answer.'), { code: 'timeout' })) : await base(method, params))
    await showEmpty()
    expect(list().textContent).toContain('Couldn’t read Mac mini’s folders')
    expect(button('New folder')).toBeUndefined()
    platform.mockImplementation(base)
    mac.folders = { ...mac.folders, '': places }
    await click(labelled('Retry'))
    await settle()
    expect(list().textContent).toContain('Home')
    // In a folder it has read, New folder is offered.
    await click([...list().querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.includes('Home'))!)
    await settle()
    expect(button('New folder')).toBeTruthy()
  })
})
