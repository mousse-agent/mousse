// @vitest-environment jsdom
/**
 * Picking a new thread's project with two computers whose project lists overlap: the same projects are listed whichever
 * computer is picked, a pick stays on that computer when it has the project and moves to one that does when it does not,
 * the next project the picked computer has goes back to it, and Add to machine has that computer already picked. The chat and the New thread picker are mounted
 * over a stubbed bridge.
 *
 * Inputs: where the project is (picked computer, another, both, none reachable), which computer is picked, the last
 * chat's computer, the last pick, whether the computer picked can still run a chat (connected, offline, removed, not
 * sharing), the models a computer offers and whether they are all read, Private, whether the project can be cloned, and each other computer's list state (ready, loading, failed, refused, offline).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerProjectList } from '../../src/shared/bridge/computerProjects'
import type { Level } from '../../src/shared/people'
import type { MousseSettings } from '../../src/shared/settings'
import type { Project, Thread } from '../../src/shared/types'
import type { ComposerWorkspace } from '../../src/renderer/lib/newThread'
import { model, snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useComputersStore } = await import('../../src/renderer/lib/computers')
const { takeComputerProjects, useComputerProjectsStore } = await import('../../src/renderer/lib/computerProjects')
const { useProviderSnapshotsStore } = await import('../../src/renderer/lib/providerSnapshots')
const { groupProjects } = await import('../../src/renderer/lib/projectGroups')
const { newThreadPlace, workspaceInProject } = await import('../../src/renderer/lib/projectPlace')
const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
const { DeviceSection } = await import('../../src/renderer/components/sideCard/DeviceSection')
const { ActionsSection } = await import('../../src/renderer/components/sideCard/ActionsSection')
const { useQuickActionsStore } = await import('../../src/renderer/stores/quickActionsStore')
const { NewThreadPicker } = await import('../../src/renderer/components/NewThreadPicker')
const { createAndSelectProjectThread, createAndSelectThread } = await import('../../src/renderer/lib/threadActions')

const MINI = 'nod_0123456789abcdefghjkmnpqrs'
/** A third computer, with no projects. */
const TOWER = 'nod_9876543210abcdefghjkmnpqrs'
const now = '2026-12-01T00:00:00.000Z'
const project = (id: string, over: Partial<Project> = {}): Project => ({ id, name: id, path: `/here/${id}`, createdAt: now, order: 0, ...over })
const onMini = (id: string, over: Partial<Project> = {}): Project => project(`${MINI}:${id}`, { name: id, path: `/mini/${id}`, node: MINI, ...over })

// Both computers have `web`; `notes` is only here and `infra` only on the Mac mini.
const web = project('web')
const notes = project('notes')
const miniWeb = onMini('web', { sameAs: 'web' })
const infra = onMini('infra')
const ALL = [web, notes, miniWeb, infra]

const started = (id: string, projectId: string, startedAt: string): Thread =>
  ({ id, name: `Chat ${id}`, titleSource: 'user', projectId, createdAt: startedAt, startedAt, updatedAt: startedAt, order: 0 }) as Thread
const groupOf = (projects: Project[], id: string) => groupProjects(projects).groups.find((group) => group.members.some((member) => member.id === id))!

describe('where a new thread in a picked project runs', () => {
  const offline = { offline: true } as const
  const onMiniLast = [started('a', 'web', '2026-12-02T00:00:00.000Z'), started('b', miniWeb.id, '2026-12-03T00:00:00.000Z')]
  it.each<[string, Project[], string, Partial<ComposerWorkspace>, Thread[], string | undefined]>([
    ['stays here when this computer has it', ALL, 'web', {}, onMiniLast, 'web'],
    ['stays on the picked computer when it has it', ALL, 'web', { node: MINI as never }, [], miniWeb.id],
    ['moves here from a computer without it', ALL, 'notes', { node: MINI as never }, [], 'notes'],
    ['moves from here to the computer that has it', ALL, infra.id, {}, [], infra.id],
    ['goes back to this computer, picked before a move', ALL, 'web', { node: MINI as never, wantedNode: '' }, onMiniLast, 'web'],
    ['goes back to the other computer, picked before a move', ALL, 'web', { wantedNode: MINI }, [], miniWeb.id],
    ['stays where it was moved when the picked one lacks it too', ALL, infra.id, { node: MINI as never, wantedNode: TOWER }, [], infra.id],
    ['is here when private, whatever was picked before', ALL, 'web', { wantedNode: MINI, localOnly: true }, [], 'web'],
    ['leaves a picked computer that is offline', [web, { ...miniWeb, ...offline }], 'web', { node: MINI as never }, [], 'web'],
    ['has nowhere to run while its only computer is offline', [web, { ...infra, ...offline }], infra.id, {}, [], undefined],
    ['has nowhere to run when private and only elsewhere', ALL, infra.id, { localOnly: true }, [], undefined],
    ['is here when private, whatever was used last', ALL, 'web', { localOnly: true }, onMiniLast, 'web']
  ])('%s', (_name, projects, id, picked, threads, expected) => {
    expect(newThreadPlace(groupOf(projects, id), threads, picked)?.id).toBe(expected)
  })

  it('takes the computer last used for it when the picked one lacks it and two others have it', () => {
    const PC = 'nod_pc'
    const pcInfra = project(`${PC}:infra`, { node: PC, checkoutOf: 'link' })
    const projects = [web, { ...infra, checkoutOf: 'link' }, pcInfra]
    const group = groupOf(projects, pcInfra.id)
    expect(newThreadPlace(group, [], {})?.id).toBe(infra.id)
    expect(newThreadPlace(group, [started('a', pcInfra.id, now)], {})?.id).toBe(pcInfra.id)
  })

  it('remembers the computer first picked through several moves, until it runs there again', () => {
    const pick = (workspace: ComposerWorkspace, id: string, projects = ALL) => {
      const group = groupOf(projects, id)
      return workspaceInProject(workspace, group, newThreadPlace(group, [], workspace)!, projects)
    }
    const onTower: ComposerWorkspace = { worktreeEnabled: false, node: TOWER as never }
    const first = pick(onTower, infra.id)
    expect(first).toMatchObject({ projectId: infra.id, node: MINI, wantedNode: TOWER })
    const second = pick(first, 'notes')
    expect(second).toMatchObject({ projectId: 'notes', wantedNode: TOWER })
    expect(second).not.toHaveProperty('node')
    const towerWeb = project(`${TOWER}:web`, { node: TOWER, sameAs: 'web' })
    const back = pick(second, 'web', [...ALL, towerWeb])
    expect(back).toMatchObject({ projectId: towerWeb.id, node: TOWER, localProjectId: 'web' })
    expect(back).not.toHaveProperty('wantedNode')
    // Has the project but cannot run it now: still the one picked.
    expect(pick(second, 'web', [...ALL, { ...towerWeb, offline: true }])).toMatchObject({ projectId: 'web', wantedNode: TOWER })
  })
})

const settings = (): MousseSettings => ({
  provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'ask' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)

let root: Root
let host: HTMLElement
const requests: Array<{ method: string; params: unknown }> = []
const created: unknown[][] = []
/** What a request answers, by method; the others stay pending. */
let answers: Record<string, unknown> = {}

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown => new Proxy(overrides, {
    get: (target, key) => typeof key !== 'string' ? undefined
      : key in target ? target[key]
        : key.startsWith('on') ? () => () => undefined : (..._args: unknown[]) => pending()
  })
  const sections: Record<string, unknown> = {
    settings: section({
      get: () => Promise.resolve(settings()),
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }),
    threads: section({ create: (...args: unknown[]) => { created.push(args); return pending() } }),
    platformRequest: section({
      request: (method: string, params: unknown) => {
        requests.push({ method, params })
        return method in answers ? Promise.resolve(answers[method]) : pending()
      }
    })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => typeof key !== 'string' ? undefined : (target[key] ??= section({}))
  })
}

const settle = async () => { for (let i = 0; i < 12; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const DRAFT = 'draft-1'
const READY: ComputerProjectList = { node: MINI, kind: 'ready', revision: 1, live: true }

function setUp(workspace: ComposerWorkspace, options: { projects?: Project[]; list?: ComputerProjectList; online?: boolean; removed?: boolean; level?: Level } = {}): void {
  const online = options.online ?? true
  const draft: Thread = { id: DRAFT, name: 'New thread', createdAt: now, updatedAt: now, order: 0 }
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    appInfo: { deviceName: 'Studio' }, activeThreadId: DRAFT, threads: [draft], lastNewThreadProjectId: null,
    composerDrafts: {}, composerReferences: {}, messages: [], projects: options.projects ?? ALL,
    composerWorkspaceDrafts: { [DRAFT]: workspace }
  } as never)
  const computer = (node: string, name: string, online: boolean) => ({ node, name, caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: online ? 'open' : 'closed' })
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [MINI]: { node: MINI, name: 'Mac mini', online }, [TOWER]: { node: TOWER, name: 'Tower', online: true } }, devices: [...(options.removed ? [] : [{ ...computer(MINI, 'Mac mini', online), ...(options.level ? { there: { kind: 'level', level: options.level, isMe: false, raise: ['full'], ask: { state: 'none' } } } : {}) }]), computer(TOWER, 'Tower', true)] } as never)
  useProviderSnapshotsStore.setState({ scopes: {} })
  useComputerProjectsStore.setState({ service: 'unknown', lists: {}, byNode: {}, retrying: {} })
  takeComputerProjects([options.list ?? READY, { ...READY, node: TOWER }])
}

async function mountChat(...args: Parameters<typeof setUp>): Promise<void> {
  setUp(...args)
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

const labelled = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
const byText = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.textContent?.trim() === text)
const menuRows = () => [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Select project"] [role="menuitemradio"]')]
const menuRow = (id: string) => menuRows().find((row) => row.dataset.projectId === id)!
const openMenu = () => act(async () => labelled('Project').click())
const draft = () => useAppStore.getState().composerWorkspaceDrafts[DRAFT]!

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  requests.length = 0
  created.length = 0
  answers = { 'sourceControl.projectSource': { repository: 'acme/infra', branch: 'main' } }
  stubBridge()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('the composer', () => {
  it.each<[string, ComposerWorkspace]>([
    ['this computer', { projectId: 'web', worktreeEnabled: false }],
    ['the other computer', { projectId: miniWeb.id, node: MINI as never, worktreeEnabled: false }]
  ])('lists every computer’s projects with %s picked, one row for a project on both', async (_name, workspace) => {
    await mountChat(workspace)
    await openMenu()
    expect(menuRows().map((row) => row.dataset.projectId)).toEqual(['', 'web', 'notes', infra.id])
    expect(menuRow('web').getAttribute('aria-checked')).toBe('true')
    // Only a row that would move the chat names a computer.
    expect(menuRow('web').textContent).toBe('web')
    expect(menuRow('notes').textContent).toBe(workspace.node ? 'notesStudio' : 'notes')
    expect(menuRow(infra.id).textContent).toBe(workspace.node ? 'infra' : 'infraMac mini')
  }, 60_000)

  it('moves to the computer that has the project, then adds it to the one left with that one already picked', async () => {
    // Neither this computer nor the Tower has `infra`: Add to machine would offer this one first.
    await mountChat({ worktreeEnabled: false, node: TOWER as never })
    expect(labelled('Run on').textContent).toBe('Tower')
    await openMenu()
    await act(async () => menuRow(infra.id).click())
    expect(labelled('Run on').textContent).toBe('Mac mini')
    expect(labelled('Project').textContent).toBe('infra')
    expect(draft()).toMatchObject({ projectId: infra.id, node: MINI })
    await settle()
    await act(async () => byText('Add to Tower')!.click())
    await settle()
    expect(document.querySelector('[role="dialog"] [aria-label="Computer"]')!.textContent).toContain('Tower')
  }, 60_000)

  it.each<[string, string, string]>([
    ['a project it has', 'web', 'webStudio'],
    ['No project', '', 'No projectStudio']
  ])('goes back to the computer picked before a move for %s, which the row says', async (_name, id, text) => {
    await mountChat({ projectId: 'web', worktreeEnabled: false })
    await openMenu()
    await act(async () => menuRow(infra.id).click())
    expect(labelled('Run on').textContent).toBe('Mac mini')
    await openMenu()
    expect(menuRow(id).textContent).toBe(text)
    await act(async () => menuRow(id).click())
    expect(labelled('Run on').textContent).toBe('Studio')
    expect(draft().projectId ?? '').toBe(id)
    expect(draft()).not.toHaveProperty('wantedNode')
    // The next new thread starts there too.
    expect(useAppStore.getState().lastNewThreadProjectId).toBe(id || null)
    expect(useAppStore.getState().lastNewThreadNode).toBeNull()
  }, 60_000)

  it.each<[string, Parameters<typeof setUp>[1]]>([
    ['offline', { projects: [web, notes, { ...miniWeb, offline: true }], online: false }],
    ['removed', { projects: [web, notes], removed: true }],
    ['not sharing', { projects: [web, notes, { ...miniWeb, notShared: true }] }]
  ])('No project stays on the computer a project moved to while the one picked before is %s', async (_name, options) => {
    await mountChat({ worktreeEnabled: false, node: MINI as never }, options)
    await openMenu()
    await act(async () => menuRow('web').click())
    expect(labelled('Run on').textContent).toBe('Studio')
    await openMenu()
    // The row names a computer only when picking it moves the chat.
    expect(menuRow('').textContent).toBe('No project')
    await act(async () => menuRow('').click())
    expect(labelled('Run on').textContent).toBe('Studio')
    expect(draft().projectId).toBeUndefined()
    expect(draft().node).toBeUndefined()
    expect(useAppStore.getState().lastNewThreadNode).toBeNull()
  }, 60_000)

  it.each<[string, () => Promise<void>]>([
    ['the composer', async () => {
      await act(async () => labelled('Run on').click())
      await act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="Run on"] [data-node="${MINI}"]`)!.click())
    }],
    ['the side card', async () => {
      await act(async () => document.querySelector<HTMLButtonElement>('.side-card-device-button')!.click())
      const rows = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Run on and workspace"] [role="menuitemradio"]')]
      await act(async () => rows.find((row) => row.textContent === 'Mac mini')!.click())
    }]
  ])('stays on the computer it was moved to once that one is picked by hand in %s', async (_name, pickMini) => {
    setUp({ projectId: 'web', worktreeEnabled: false })
    await act(async () => root.render(createElement('div', null, createElement(OrchestratorChat), createElement(DeviceSection, { threadId: DRAFT, projectId: null }))))
    await settle()
    await openMenu()
    await act(async () => menuRow(infra.id).click())
    await pickMini()
    expect(byText('Add to Studio')).toBeUndefined()
    await openMenu()
    expect(menuRow('web').textContent).toBe('web')
    await act(async () => menuRow('web').click())
    expect(draft()).toMatchObject({ projectId: miniWeb.id, node: MINI })
  }, 60_000)

  it.each<[string, unknown, Partial<Project>, boolean]>([
    ['has a GitHub remote', { repository: 'acme/infra' }, {}, true],
    ['has no GitHub remote', {}, {}, false],
    ['has none, but a repository set for it', {}, { repositories: ['acme/infra'] }, true]
  ])('offers Add to the computer left when the project %s: %#', async (_name, source, over, offered) => {
    answers['sourceControl.projectSource'] = source
    await mountChat({ projectId: 'web', worktreeEnabled: false }, { projects: [web, miniWeb, { ...infra, ...over }] })
    await openMenu()
    await act(async () => menuRow(infra.id).click())
    await settle()
    expect(requests).toContainEqual({ method: 'sourceControl.projectSource', params: { projectId: infra.id } })
    expect(Boolean(byText('Add to Studio'))).toBe(offered)
  }, 60_000)

  it.each<[string, string, boolean]>([
    ['its model', 'opus', true],
    ['not a model the computer does not offer', 'gone', false]
  ])('keeps the archive time and permission mode of the chat when its project is added, and %s', async (_name, picked, kept) => {
    const cloned = project('infra-here', { name: 'infra', path: '/here/infra' })
    answers = {
      ...answers,
      'sourceControl.status': { providers: [{ id: 'github', state: 'connected' }] },
      'folders.browse': { path: '/here', parent: '/', folders: [] },
      'sourceControl.clone': { project: cloned }
    }
    await mountChat({ projectId: 'web', worktreeEnabled: false, expiryMs: 3_600_000, expiryStopsRun: true })
    await openMenu()
    await act(async () => menuRow(infra.id).click())
    const chosen = { instanceId: 'claude', llmProvider: 'claude-subscription', model: picked }
    const snapshots = [snapshot({ models: { entries: [model('opus')], source: 'live' } })]
    act(() => useProviderSnapshotsStore.setState({ profileId: 'prf_test', scopes: { [`project:${cloned.id}`]: { snapshots, loading: false } } }))
    act(() => useAppStore.getState().setComposerWorkspaceDraft(DRAFT, { ...draft(), model: chosen, permissionMode: 'auto' as never }))
    await settle()
    await act(async () => byText('Add to Studio')!.click())
    await settle()
    await act(async () => byText('Clone')!.click())
    await settle()
    expect(draft()).toMatchObject({ projectId: cloned.id, expiryMs: 3_600_000, expiryStopsRun: true, permissionMode: 'auto' })
    expect(draft().model).toEqual(kept ? chosen : undefined)
    expect(draft().node).toBeUndefined()
  }, 60_000)

  it.each<[string, string, boolean]>([
    ['keeps it when the provider turns out to offer it', 'opus', true],
    ['drops it when the provider turns out not to', 'gone', false]
  ])('waits for the first check of a carried model’s provider, and %s', async (_name, picked, kept) => {
    const chosen = { instanceId: 'claude', llmProvider: 'claude-subscription', model: picked }
    const list = (snapshots: unknown[]) => act(async () => useProviderSnapshotsStore.setState({ profileId: 'prf_test', scopes: { 'project:web': { snapshots, loading: false } } } as never))
    // Another provider's check ended first: the service sends the whole list with this one still unchecked.
    const other = snapshot({ instanceId: 'codex', driver: 'codex', displayName: 'Codex', models: { entries: [model('gpt')], source: 'live' } })
    await mountChat({ projectId: 'web', worktreeEnabled: false, model: chosen, modelCarried: true })
    await list([snapshot({ auth: { state: 'unknown' }, checkedAt: undefined, lastGoodAt: undefined }), other])
    await settle()
    expect(draft().model).toEqual(chosen)
    await list([snapshot({ models: { entries: [model('opus')], source: 'live' } }), other])
    await settle()
    expect(draft().model).toEqual(kept ? chosen : undefined)
  }, 60_000)

  it('keeps the project when the computer changes', async () => {
    await mountChat({ projectId: 'web', worktreeEnabled: false })
    await act(async () => labelled('Run on').click())
    await act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="Run on"] [data-node="${MINI}"]`)!.click())
    expect(labelled('Project').textContent).toBe('web')
    expect(draft()).toMatchObject({ projectId: miniWeb.id, node: MINI })
    // Private brings it back here, still in the project.
    await act(async () => labelled('Make private').click())
    expect(draft()).toMatchObject({ projectId: 'web', localOnly: true })
    expect(draft().node).toBeUndefined()
  }, 60_000)

  it('offers a private chat only what can run here, and does not drop a project that cannot', async () => {
    await mountChat({ projectId: 'web', worktreeEnabled: false, localOnly: true })
    await openMenu()
    expect(menuRows().map((row) => row.dataset.projectId)).toEqual(['', 'web', 'notes'])
    act(() => useAppStore.getState().setComposerWorkspaceDraft(DRAFT, { projectId: infra.id, node: MINI as never, worktreeEnabled: false }))
    expect(labelled('Make private').disabled).toBe(true)
  }, 60_000)

  it('keeps a project whose computer is offline listed, and does not pick it', async () => {
    await mountChat({ projectId: 'web', worktreeEnabled: false }, { projects: [web, { ...miniWeb, offline: true }, { ...infra, offline: true }], list: { ...READY, live: false } as ComputerProjectList, online: false })
    await openMenu()
    expect(menuRow(infra.id).textContent).toBe('infraOffline')
    expect(menuRow('web').textContent).toBe('web')
    await act(async () => menuRow(infra.id).click())
    expect(draft().projectId).toBe('web')
  }, 60_000)

  it.each<[string, ComputerProjectList, boolean, string, boolean]>([
    ['being read', { node: MINI, kind: 'loading', revision: 1 }, true, 'Reading Mac mini’s projects…', false],
    ['unread', { node: MINI, kind: 'failed', revision: 1, failure: 'error' }, true, 'Couldn’t read Mac mini’s projects', true],
    ['refused', { node: MINI, kind: 'failed', revision: 1, failure: 'denied' }, true, 'Mac mini isn’t sharing its projects with this computer', false],
    ['offline and never read', { node: MINI, kind: 'loading', revision: 1 }, false, 'Mac mini is offline', false]
  ])('names a computer whose list is %s', async (_name, list, online, text, retries) => {
    await mountChat({ projectId: 'web', worktreeEnabled: false }, { projects: [web, notes], list, online })
    await openMenu()
    const row = document.querySelector<HTMLButtonElement>(`[data-unread-node="${MINI}"]`)!
    expect(row.textContent).toBe(text)
    requests.length = 0
    await act(async () => row.click())
    expect(requests.some(({ method }) => method === 'bridge.computerProjects.retry')).toBe(retries)
  }, 60_000)

  it('keeps the keyboard in the menu when the row that was read again goes', async () => {
    answers['bridge.computerProjects.retry'] = { computer: { ...READY, revision: 2 } }
    await mountChat({ projectId: 'web', worktreeEnabled: false }, { list: { node: MINI, kind: 'failed', revision: 1, failure: 'error' } })
    await openMenu()
    const row = document.querySelector<HTMLButtonElement>(`[data-unread-node="${MINI}"]`)!
    row.focus()
    await act(async () => row.click())
    await settle()
    expect(row.isConnected).toBe(false)
    expect(document.activeElement).toBe(menuRow('web'))
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(menuRows()).toHaveLength(0)
  }, 60_000)

  it('leaves focus on the page when the row it left is still listed', async () => {
    await mountChat({ projectId: 'web', worktreeEnabled: false })
    await openMenu()
    act(() => menuRow('notes').focus())
    act(() => menuRow('notes').blur())
    await act(async () => useAppStore.setState({ projects: [...ALL, project('later')] }))
    expect(menuRow('later')).toBeDefined()
    expect(document.activeElement).toBe(document.body)
  }, 60_000)
})

describe('the New thread picker', () => {
  const cards = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
  const card = (name: string) => cards().find((element) => element.querySelector('.new-thread-picker-name')?.textContent === name)!
  async function mountPicker(options: Parameters<typeof setUp>[1] & { threads?: Thread[]; remembered?: string } = {}): Promise<void> {
    setUp({ worktreeEnabled: false }, options)
    if (options.remembered) useAppStore.setState({ lastNewThreadProjectId: options.remembered })
    if (options.threads) useAppStore.setState({ threads: options.threads })
    await act(async () => root.render(createElement(NewThreadPicker, { open: true, onClose: () => undefined })))
  }

  it('shows a project on both computers once, and starts it where it was last used', async () => {
    await mountPicker({ threads: [started('b', miniWeb.id, now)] })
    expect(cards()).toHaveLength(3)
    expect(card('web').textContent).toContain('Mac mini')
    await act(async () => card('web').click())
    await settle()
    expect(useAppStore.getState().lastNewThreadProjectId).toBe(miniWeb.id)
  })

  it.each<[string, Project[], string]>([
    ['the computer it was last picked on, before any thread there', ALL, 'Mac mini'],
    ['another one while that computer is offline', [web, notes, { ...miniWeb, offline: true }], 'This computer']
  ])('starts highlighted on the last pick, on %s', async (_name, projects, computer) => {
    await mountPicker({ projects, remembered: miniWeb.id, threads: [started('a', 'web', now)] })
    expect(card('web').getAttribute('aria-selected')).toBe('true')
    expect(card('web').textContent).toContain(computer)
  })

  it('starts on the computer searched for', async () => {
    await mountPicker()
    expect(card('web').textContent).toContain('This computer')
    const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'web mini')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(cards()).toHaveLength(1)
    expect(card('web').textContent).toContain('Mac mini')
  })

  it('names a computer whose projects could not be read', async () => {
    await mountPicker({ projects: [web], list: { node: MINI, kind: 'failed', revision: 1, failure: 'error' } })
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Couldn’t read Mac mini’s projects')
  })
})

describe('a computer this one may not work on', () => {
  const WORDS: Record<'read' | 'off', [note: string, reason: string]> = {
    read: ['Read-only', 'This computer is Read-only on Mac mini'],
    off: ['No access', 'Mac mini hasn’t given this computer access']
  }
  const composer = () => document.querySelector<HTMLTextAreaElement>('textarea')
  const notice = () => document.querySelector('.cannot-write')?.textContent ?? ''
  const here = { projectId: 'web', worktreeEnabled: false }
  const there = { projectId: infra.id, node: MINI as never, worktreeEnabled: false }

  describe.each(['read', 'off'] as const)('at %s', (level) => {
    const [note, reason] = WORDS[level]

    it('is no choice in the project menu, which says why', async () => {
      await mountChat(here, { level })
      await openMenu()
      expect(menuRow(infra.id).textContent).toBe(`infra${note}`)
      expect(menuRow(infra.id).title).toBe(reason)
      await act(async () => menuRow(infra.id).click())
      expect(draft().projectId).toBe('web')
      // A project this computer has too stays one to pick.
      expect(menuRow('web').getAttribute('aria-disabled')).toBeNull()
    }, 60_000)

    it('starts nothing from the New thread picker', async () => {
      setUp(here, { level })
      await act(async () => root.render(createElement(NewThreadPicker, { open: true, onClose: () => {} })))
      const card = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((element) => element.textContent?.includes('infra'))!
      expect(card.getAttribute('aria-disabled')).toBe('true')
      expect(card.textContent).toContain(note)
      expect(card.title).toBe(reason)
      await act(async () => card.click())
      expect(draft()).toEqual(here)
    }, 60_000)

    it('refuses a start by its project’s name, in the same words', async () => {
      setUp(here, { level })
      await expect(createAndSelectProjectThread(infra.id)).rejects.toThrow(reason)
      expect(draft()).toEqual(here)
      expect(useAppStore.getState().lastNewThreadProjectId).toBeNull()
    })

    it.each<[string, Partial<ReturnType<typeof useAppStore.getState>>, string | undefined]>([
      ['its project', { lastNewThreadProjectId: infra.id }, undefined],
      ['a project this computer has too', { lastNewThreadProjectId: miniWeb.id }, 'web'],
      ['the computer alone', { lastNewThreadProjectId: null, lastNewThreadNode: MINI }, undefined]
    ])('is not where the next new thread opens after %s was used last', async (_name, last, projectId) => {
      setUp(here, { level })
      useAppStore.setState({ activeThreadId: null, threads: [], ...last })
      void createAndSelectThread()
      await settle()
      expect(useAppStore.getState().composerWorkspaceDrafts.__blank__).toMatchObject({ worktreeEnabled: expect.any(Boolean) })
      expect(useAppStore.getState().composerWorkspaceDrafts.__blank__?.node).toBeUndefined()
      expect(useAppStore.getState().composerWorkspaceDrafts.__blank__?.projectId).toBe(projectId)
    }, 60_000)

    it('is not where an empty thread set to run there opens again', async () => {
      setUp({ projectId: miniWeb.id, node: MINI as never, worktreeEnabled: false }, { level })
      useAppStore.setState((state) => ({ threads: state.threads.map((thread) => ({ ...thread, projectId: 'web' })), activeThreadId: null, lastNewThreadProjectId: miniWeb.id }))
      void createAndSelectThread()
      await settle()
      expect(useAppStore.getState().openingThreadId ?? useAppStore.getState().activeThreadId).toBe(DRAFT)
      expect(created).toEqual([])
      expect(draft()).toEqual({ projectId: 'web', worktreeEnabled: expect.any(Boolean) })
    }, 60_000)

    it('shows why, and no message box, in a new chat already set to run there', async () => {
      await mountChat(there, { level })
      useAppStore.getState().setComposerDraft(DRAFT, 'typed before')
      await settle()
      expect(composer()).toBeNull()
      expect(notice()).toContain(reason)
      // Nothing is made there for the words that wait.
      expect(created).toEqual([])
      // Another computer is one pick away, and the one it is set to has no tick: it can't be picked.
      expect(labelled('Run on').disabled).toBe(false)
      await act(async () => labelled('Run on').click())
      const row = document.querySelector<HTMLElement>(`[role="menu"] [data-node="${MINI}"]`)!
      expect(row.textContent).toBe(`Mac mini${note}`)
      expect(row.querySelector('.composer-workspace-menu-check')).toBeNull()
      expect(row.getAttribute('role')).toBe('menuitem')
      expect(labelled('Project').disabled).toBe(false)
    }, 60_000)

    it('greys the side card’s actions that would send there, and says why', async () => {
      setUp(there, { level })
      const action = (id: string, kind: string) => ({ id, label: id, kind, payload: 'go', createdAt: now, updatedAt: now })
      useQuickActionsStore.setState({ profileId: 'prf_test', runs: {}, actions: [action('here', 'send-current'), action('new', 'send-new-chat'), action('command', 'bash')] } as never)
      await act(async () => root.render(createElement(ActionsSection, { threadId: DRAFT, projectId: null } as never)))
      const rows = [...document.querySelectorAll<HTMLButtonElement>('.side-card-action-run')]
      // A command from a new chat runs in a terminal here.
      expect(rows.map((row) => [row.getAttribute('aria-disabled'), row.title])).toEqual([['true', reason], ['true', reason], [null, 'command — Run command']])
      await act(async () => rows[0]!.click())
      expect(useQuickActionsStore.getState().runs).toEqual({})
    }, 60_000)

    it('shows why, and no message box, in its threads, which can still be read', async () => {
      const thread = { ...started(`${MINI}:t1`, infra.id, now), node: MINI }
      setUp(here, { level })
      useAppStore.setState({ activeThreadId: thread.id, threads: [thread], messages: [{ id: 'm1', role: 'user', content: 'First', timestamp: now }] } as never)
      await act(async () => root.render(createElement(OrchestratorChat)))
      await settle()
      expect(composer()).toBeNull()
      expect(notice()).toContain(reason)
      // It opens again without a reload.
      await act(async () => useComputersStore.setState((state) => ({
        devices: state.devices.map((device) => ({ ...device, there: { kind: 'level', level: 'full', isMe: false, raise: [], ask: { state: 'none' } } as never }))
      })))
      await settle()
      expect(composer()!.disabled).toBe(false)
      expect(notice()).toBe('')
    }, 60_000)
  })

  it('changes nothing at Full', async () => {
    await mountChat(there, { level: 'full' })
    expect(composer()!.disabled).toBe(false)
    expect(notice()).toBe('')
    await openMenu()
    expect(menuRow(infra.id).getAttribute('aria-disabled')).toBeNull()
  }, 60_000)
})
