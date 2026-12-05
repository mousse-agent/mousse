// @vitest-environment jsdom
/**
 * The composer of a thread on another computer works with that computer: `/` and `@` list its skills (the thread's
 * project's too, and a new chat's project's before its thread exists), skills it cannot list say so, `/new` starts the
 * new chat there, the model picker's Add provider opens its Providers, the context popover shows where it compacts, the
 * permission chip waits for that computer's rules and answer, and a file or project of this computer is refused in
 * plain words. A thread of this computer keeps this computer's. Mounted over a stubbed bridge; that computer answers
 * `bridge.hub.composerOptions` and `threads.setPermissionMode`.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MOUSSE_REFERENCE_MIME } from '../../src/shared/chatReferences'
import type { SkillDescriptor } from '../../src/shared/integrations'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { ContextUsageSnapshot, Thread } from '../../src/shared/types'
import { setContextRingInComposer } from '../../src/renderer/lib/contextRingSetting'
import { resetComputerModelsForTest } from '../../src/renderer/lib/computerModels'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer and its notices only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const STUDIO = 'nod_0123456789abcdefghjkmnpqrs'
const now = new Date().toISOString()
const thread = (id: string, node?: string): Thread => ({
  id, name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0,
  modelOverride: { llmProvider: 'claude-subscription', model: 'opus' }, ...(node ? { node } : {})
}) as unknown as Thread
const REMOTE = thread(`${STUDIO}:thread-a`, STUDIO)
const LOCAL = thread('thread-a')

const catalog = (): LlmProviderOption[] => [{ id: 'claude-subscription', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] }]
const settings = (): MousseSettings => ({
  provider: { llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'ask' },
  // This computer compacts at 128K; the studio at 300K.
  context: { compactionEnabled: true, compactionTokens: 128_000, idleCompaction: 'suggest' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)
/** A skill of this computer only. */
const localSkill: SkillDescriptor = { id: 'mousse-profile:here-only', name: 'here-only', description: 'Only on this computer', rootPath: '/s', skillPath: '/s/SKILL.md', scope: 'global', source: 'mousse-profile' }

const DEPLOY = { id: 'mousse-project:deploy', name: 'deploy', description: 'Ship the studio build', scope: 'project', source: 'mousse-project' }
const LINT = { id: 'mousse-project:lint', name: 'lint', description: 'Lint the app', scope: 'project', source: 'mousse-project' }
const PERSONAL = { id: 'mousse-profile:personal', name: 'personal', description: 'A personal skill there' }

/**
 * What the studio's composer offers: a new chat there in no project gets its personal skills, its thread (thread-a,
 * in p1) and a new chat drafted in one of its projects that project's too. `studioSkills` stands in for its answer:
 * `unreadable` leaves the skills out, as a computer that could not list them does.
 */
function studioOptions(params: { threadId?: string; projectId?: string }) {
  const project = params.threadId === 'thread-a' ? 'p1' : params.projectId
  const skills = studioSkills === 'none' ? [] : project === 'p1' ? [DEPLOY] : project ? [LINT] : [PERSONAL]
  return {
    providers: studioProviders,
    defaultModel: null,
    permission: studioPermission,
    context: { compactionEnabled: true, compactionTokens: 300_000, idleCompaction: 'suggest' },
    ...(studioSkills === 'unreadable' ? {} : { skills })
  }
}

const usage = (): ContextUsageSnapshot => ({ percent: 12, used: 120_000, limit: 1_000_000, modelName: 'opus', source: 'measured', categories: [{ label: 'Messages', color: '#22c55e', tokens: 120_000 }] })

let root: Root
let host: HTMLElement
let createAndSelect: ReturnType<typeof vi.fn>
/** A new chat's thread being made (it never answers: these tests check what happens before). */
let create: ReturnType<typeof vi.fn>
let composerOptionsCalls: Array<{ target: string; threadId?: string; projectId?: string }>
/** The models the studio offers; none until a provider is added there. */
let studioProviders: LlmProviderOption[]
let studioSkills: 'listed' | 'none' | 'unreadable'
let studioPermission: { defaultMode: string; limit?: string }
/** Holds the studio's answers to `bridge.hub.composerOptions` until it settles, when set. */
let studioAnswers: Promise<void> | undefined
/** The studio's `threads.setPermissionMode`. */
let setPermissionMode: ReturnType<typeof vi.fn>

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : (..._args: unknown[]) => pending()
      }
    })
  const sections: Record<string, unknown> = {
    settings: section({
      get: () => Promise.resolve(settings()),
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: catalog(), agentTypes: [] })
    }),
    skills: section({ list: () => Promise.resolve({ skills: [localSkill] }) }),
    threads: section({
      createAndSelect: (...args: unknown[]) => createAndSelect(...args),
      create: (...args: unknown[]) => create(...args),
      setPermissionMode: (...args: unknown[]) => setPermissionMode(...args)
    }),
    orchestrator: section({ getContextUsage: async () => usage(), isTurnActive: async () => false }),
    chatReferences: section({ resolve: async (reference: unknown) => reference }),
    platformRequest: section({
      request: async (method: string, params: { target: string; threadId?: string; projectId?: string }) => {
        if (method !== 'bridge.hub.composerOptions') return pending()
        composerOptionsCalls.push(params)
        await studioAnswers
        return studioOptions(params)
      }
    })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}
/** Waits, in steps a frame long, until `done` holds or two seconds pass: a new chat's Send waits for the next frame before it makes the chat. */
async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + 2000
  while (!done() && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)) })
}

/** The chat of `shown`; a new chat (`newChat`) has no messages yet, and `draft` is where it is set to run. */
async function render(shown: Thread, newChat?: { draft: Record<string, unknown>; state?: Record<string, unknown> }): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    activeThreadId: shown.id, threads: [shown], composerDrafts: {}, composerReferences: {},
    composerWorkspaceDrafts: newChat ? { [shown.id]: newChat.draft } : {},
    messages: newChat ? [] : [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }],
    ...newChat?.state
  } as never)
  const studio = { node: STUDIO, name: 'Studio', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [STUDIO]: { node: STUDIO, name: 'Studio' } }, devices: [studio] } as never)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
async function type(value: string): Promise<void> {
  const node = box()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value)
    node.setSelectionRange(value.length, value.length)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle(3)
}
const suggestions = () => [...host.querySelectorAll<HTMLElement>('[role="option"]')].map((row) => row.textContent ?? '')
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent?.trim() === label)
async function click(element: Element | undefined | null): Promise<void> {
  await act(async () => { (element as HTMLElement).click() })
  await settle(3)
}
/** Drops a reference the window drags (a Files row, a sidebar project) on the composer. */
async function drop(reference: Record<string, unknown>): Promise<void> {
  const data = JSON.stringify({ id: `${reference.kind}:${Math.random()}`, ...reference })
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { types: [MOUSSE_REFERENCE_MIME], files: [], getData: (type: string) => (type === MOUSSE_REFERENCE_MIME ? data : '') } })
  await act(async () => { host.querySelector('.composer')!.dispatchEvent(event) })
  await settle(4)
}
const pills = () => [...host.querySelectorAll('.composer-reference-pill')].map((pill) => pill.textContent?.trim())

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  createAndSelect = vi.fn(async (_name?: string, _projectId?: string, opts?: { node?: string }) => thread(opts?.node ? `${opts.node}:thread-new` : 'thread-new', opts?.node))
  composerOptionsCalls = []
  create = vi.fn(() => new Promise(() => undefined))
  studioProviders = catalog()
  studioSkills = 'listed'
  studioPermission = { defaultMode: 'ask' }
  studioAnswers = undefined
  setPermissionMode = vi.fn(() => new Promise(() => undefined))
  // What another computer offers is read afresh in each test.
  resetComputerModelsForTest()
  stubBridge()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  setContextRingInComposer(false)
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('skills in the composer', () => {
  it("lists the other computer's skills for its thread, its project's included, and none of this computer's", async () => {
    await render(REMOTE)
    // Asked for this thread, by its id there.
    expect(composerOptionsCalls).toContainEqual({ target: STUDIO, threadId: 'thread-a' })
    await type('/')
    expect(suggestions().some((row) => row.includes('deploy'))).toBe(true)
    expect(suggestions().some((row) => row.includes('here-only'))).toBe(false)
    expect(suggestions().some((row) => row.includes('personal'))).toBe(false)
    // Skills stay in `/` (mid-message included); `@` lists files and folders only (#2512).
    await type('use /dep')
    expect(suggestions().some((row) => row.includes('deploy'))).toBe(true)
    expect(suggestions().some((row) => row.includes('here-only'))).toBe(false)
    await type('@dep')
    expect(suggestions().some((row) => row.includes('deploy'))).toBe(false)
  })

  it.each([
    ['in the project of the empty thread it was given there', `${STUDIO}:p1`, 'deploy', 'personal'],
    // A send makes a new thread in the other project, which has that project's skills, not the first project's.
    ['moved to another project there', `${STUDIO}:p2`, 'lint', 'deploy']
  ])("lists a new chat's skills on that computer %s", async (_name, projectId, listed, notListed) => {
    const empty = { ...REMOTE, name: 'New Chat', projectId: `${STUDIO}:p1`, startedAt: undefined } as unknown as Thread
    await render(empty, { draft: { node: STUDIO, projectId, worktreeEnabled: false } })
    await type('/')
    expect(suggestions().some((row) => row.includes(listed))).toBe(true)
    expect(suggestions().some((row) => row.includes(notListed))).toBe(false)
  })

  it.each([
    ['cannot list them, it says so', 'unreadable', "The skills on Studio can't be read right now."],
    ['has none, it says No skills', 'none', 'No skills']
  ] as const)("when that computer %s, with no link to this computer's Settings", async (_name, skills, line) => {
    studioSkills = skills
    await render(REMOTE)
    await type('/skills ')
    const list = host.querySelector('[aria-label="Skill suggestions"]')!
    expect(list.textContent).toContain(line)
    expect(list.querySelector('button')).toBeNull()
  })

  it("lists this computer's skills for a thread of this computer", async () => {
    await render(LOCAL)
    await type('/')
    expect(suggestions().some((row) => row.includes('here-only'))).toBe(true)
    expect(suggestions().some((row) => row.includes('deploy'))).toBe(false)
  })
})

describe('/new', () => {
  it('starts the new chat on the computer that runs the thread', async () => {
    await render(REMOTE)
    await type('/new')
    await click(button('Send message'))
    expect(createAndSelect).toHaveBeenCalledWith(undefined, undefined, { node: STUDIO })
  })

  it('starts it on this computer from a thread of this computer', async () => {
    await render(LOCAL)
    await type('/new')
    await click(button('Send message'))
    expect(createAndSelect).toHaveBeenCalledTimes(1)
    expect(createAndSelect.mock.calls[0][2]).toBeUndefined()
  })
})

describe("a new chat in a project of the other computer", () => {
  const PROJECT = `${STUDIO}:prj-app`
  /** This computer's empty thread the new chat shows; each test has its own, as a Send holds the one it sent. */
  let draft: Thread
  let drafts = 0
  /** The chat the studio makes while the first message is typed: empty, in its project. */
  const early = { ...thread(`${STUDIO}:thread-early`, STUDIO), name: 'New Chat', startedAt: undefined, projectId: PROJECT } as unknown as Thread
  async function show(state?: (draftId: string) => Record<string, unknown>): Promise<void> {
    draft = { ...thread(`draft-remote-${++drafts}`), name: 'New Chat', startedAt: undefined } as unknown as Thread
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({ projects: [{ id: PROJECT, name: 'app', path: '/Users/me/app', node: STUDIO }] } as never)
    await render(draft, { draft: { projectId: PROJECT, node: STUDIO, worktreeEnabled: true }, ...(state ? { state: state(draft.id) } : {}) })
  }

  it("lists the project's skills there before its thread is made", async () => {
    await show()
    expect(composerOptionsCalls).toContainEqual({ target: STUDIO, projectId: 'prj-app' })
    await type('/skills ')
    expect(suggestions().some((row) => row.includes('lint'))).toBe(true)
    expect(suggestions().some((row) => row.includes('personal'))).toBe(false)
  })

  it("shows no permission mode and holds Send until that computer's rules are read, then shows its default held to its limit", async () => {
    let answer!: () => void
    studioAnswers = new Promise((resolve) => { answer = resolve })
    studioPermission = { defaultMode: 'full', limit: 'accept_edits' }
    await show()
    await type('Fix the build')
    expect(chip()).toBeNull()
    expect(button('Send message')?.title).toBe('Waiting for your settings to load')
    await act(async () => answer())
    await settle()
    expect(chip()?.getAttribute('aria-label')).toMatch(/^Permissions: Auto-accept edits\./)
    expect(button('Send message')?.title).not.toBe('Waiting for your settings to load')
  })

  it("a first message sent without the Send button (a warm send, as voice chat's) waits for that computer's rules, then goes", async () => {
    const { resetRemoteChats } = await import('../../src/renderer/lib/remoteChatPreparation')
    resetRemoteChats()
    create = vi.fn(async () => early)
    let answer!: () => void
    studioAnswers = new Promise((resolve) => { answer = resolve })
    await show((id) => ({ composerDrafts: { [id]: 'Fix the build' }, warmSendThreadId: id }))
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await settle()
    expect(useAppStore.getState().activeThreadId).toBe(draft.id)
    await act(async () => answer())
    await until(() => useAppStore.getState().activeThreadId !== draft.id)
    expect(useAppStore.getState().activeThreadId).toBe(early.id)
  })

  it('is made there once its first message has text, so its worktree is made while it is typed, and Send uses it', async () => {
    const { resetRemoteChats } = await import('../../src/renderer/lib/remoteChatPreparation')
    resetRemoteChats()
    create = vi.fn(async () => early)
    await show()
    expect(create).not.toHaveBeenCalled()
    await type('Fix the')
    await type('Fix the build')
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(undefined, PROJECT, { worktreeEnabled: true, node: STUDIO, prepare: true })
    await click(button('Send message'))
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await until(() => useAppStore.getState().activeThreadId !== draft.id)
    expect(create).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().activeThreadId).toBe(early.id)
  })

  it('is made again at Send when the chat made early has a message already (sent from elsewhere)', async () => {
    const { resetRemoteChats } = await import('../../src/renderer/lib/remoteChatPreparation')
    resetRemoteChats()
    const atSend = { ...early, id: `${STUDIO}:thread-at-send` } as unknown as Thread
    create = vi.fn(async (_name?: string, _projectId?: string, opts?: { prepare?: boolean }) => opts?.prepare ? early : atSend)
    await show()
    await type('Fix the build')
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => useAppStore.getState().upsertThread({ ...early, startedAt: now } as Thread))
    await click(button('Send message'))
    await until(() => useAppStore.getState().activeThreadId !== draft.id)
    expect(create).toHaveBeenCalledTimes(2)
    expect(useAppStore.getState().activeThreadId).toBe(atSend.id)
  })

  it('is made again at Send, as before, when its checkout changed after it was made', async () => {
    const { resetRemoteChats } = await import('../../src/renderer/lib/remoteChatPreparation')
    resetRemoteChats()
    const atSend = { ...early, id: `${STUDIO}:thread-at-send` } as unknown as Thread
    create = vi.fn(async (_name?: string, _projectId?: string, opts?: { prepare?: boolean }) => opts?.prepare ? early : atSend)
    await show()
    await type('Fix the build')
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => useAppStore.getState().setComposerWorkspaceDraft(draft.id, { projectId: PROJECT, node: STUDIO, worktreeEnabled: false } as never))
    await settle(4)
    await click(button('Send message'))
    await until(() => useAppStore.getState().activeThreadId !== draft.id)
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1][2]).not.toHaveProperty('prepare')
    expect(useAppStore.getState().activeThreadId).toBe(atSend.id)
  })
})

describe('files and projects dropped on the composer', () => {
  it("refuses one of this computer in plain words, and takes one of the thread's own folder", async () => {
    await render(REMOTE)
    await drop({ kind: 'file', title: 'notes.md', path: 'C:/work/notes.md' })
    expect(document.body.textContent).toContain("That file is on this computer; Studio can't open it.")
    expect(pills()).toEqual([])
    await drop({ kind: 'project', title: 'mousse', projectId: 'prj-local' })
    expect(document.body.textContent).toContain("That project is on this computer; Studio can't open it.")
    // A file of the thread's own Files panel is the studio's.
    await drop({ kind: 'file', title: 'build.ts', path: '/Users/me/app/build.ts', threadId: REMOTE.id })
    expect(pills()).toEqual(['build.ts'])
  })

  /** An empty thread of this computer that a new chat shows, not started yet. */
  const EMPTY = { ...thread('draft-1'), name: 'New Chat', startedAt: undefined } as unknown as Thread
  /** Moves the new chat to another computer (`node`) or back to this one, as its computer menu does. */
  async function moveTo(node: string | undefined): Promise<void> {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => useAppStore.getState().setComposerWorkspaceDraft(EMPTY.id, { worktreeEnabled: false, ...(node ? { node } : {}) } as never))
    await settle(4)
  }

  it.each([
    ['moved to the other computer', undefined, { kind: 'file', title: 'notes.md', path: 'C:/work/notes.md' }, STUDIO, "That file is on this computer; Studio can't open it."],
    ['moved back to this computer', STUDIO, { kind: 'file', title: 'build.ts', path: '/Users/me/app/build.ts', threadId: REMOTE.id }, undefined, "That file is on Studio; this computer can't open it."]
  ])('refuses at Send a file a new chat took before it was %s, and makes nothing', async (_name, from, reference, to, line) => {
    await render(EMPTY, { draft: { worktreeEnabled: false, ...(from ? { node: from } : {}) } })
    await drop(reference)
    expect(pills()).toEqual([reference.title])
    await moveTo(to)
    await type('Read it')
    await click(button('Send message'))
    expect(document.body.textContent).toContain(line)
    expect(create).not.toHaveBeenCalled()
    expect(pills()).toEqual([reference.title])
  })

  it('takes a file of this computer in a thread of this computer', async () => {
    await render(LOCAL)
    await drop({ kind: 'file', title: 'notes.md', path: 'C:/work/notes.md' })
    expect(pills()).toEqual(['notes.md'])
    expect(document.body.textContent).not.toContain("can't open it")
  })
})

const chip = () => host.querySelector<HTMLButtonElement>('.composer-permission-chip')

describe('the permission chip of a thread there', () => {
  /** Picks `mode` from the chip's menu. */
  async function pick(mode: string): Promise<void> {
    await click(chip())
    await click([...document.querySelectorAll<HTMLButtonElement>('.composer-permission-mode')].find((row) => row.textContent?.includes(mode)))
  }

  it("shows no mode until that computer's rules are read", async () => {
    let answer!: () => void
    studioAnswers = new Promise((resolve) => { answer = resolve })
    await render(REMOTE)
    expect(chip()).toBeNull()
    await act(async () => answer())
    await settle()
    expect(chip()?.getAttribute('aria-label')).toBe('Permissions: Ask before acting')
  })

  it("shows a pick as waiting while that computer applies it, then that computer's answer", async () => {
    let applied!: (thread: Thread) => void
    setPermissionMode = vi.fn(() => new Promise((resolve) => { applied = resolve }))
    await render(REMOTE)
    await pick('Full access')
    expect(setPermissionMode).toHaveBeenCalledWith(REMOTE.id, 'full')
    expect(chip()?.getAttribute('aria-label')).toBe('Permissions: Full access')
    expect(chip()?.getAttribute('aria-busy')).toBe('true')
    expect(chip()?.disabled).toBe(true)
    // That computer applied a narrower mode than picked.
    await act(async () => applied({ ...REMOTE, permissionMode: 'accept_edits' } as Thread))
    await settle()
    expect(chip()?.getAttribute('aria-label')).toBe('Permissions: Auto-accept edits')
    expect(chip()?.hasAttribute('aria-busy')).toBe(false)
  })

  it('keeps each thread waiting for its own answer when the window moves to another thread meanwhile', async () => {
    const other = { ...REMOTE, id: `${STUDIO}:thread-b` } as Thread
    const answers = new Map<string, (thread: Thread) => void>()
    setPermissionMode = vi.fn((threadId: string) => new Promise((resolve) => { answers.set(threadId, resolve) }))
    await render(REMOTE)
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => useAppStore.setState({ threads: [REMOTE, other] } as never))
    await pick('Full access')
    await act(async () => useAppStore.setState({ activeThreadId: other.id } as never))
    await settle()
    await pick('Auto-accept edits')
    await act(async () => answers.get(other.id)!({ ...other, permissionMode: 'accept_edits' } as Thread))
    await settle()
    await act(async () => useAppStore.setState({ activeThreadId: REMOTE.id } as never))
    await settle()
    // The first thread still waits, and takes no second pick meanwhile.
    expect(chip()?.getAttribute('aria-label')).toBe('Permissions: Full access')
    expect(chip()?.getAttribute('aria-busy')).toBe('true')
    expect(chip()?.disabled).toBe(true)
    await act(async () => answers.get(REMOTE.id)!({ ...REMOTE, permissionMode: 'full' } as Thread))
    await settle()
    expect(chip()?.getAttribute('aria-label')).toBe('Permissions: Full access')
    expect(chip()?.hasAttribute('aria-busy')).toBe(false)
    expect(setPermissionMode.mock.calls.map((call) => call[0])).toEqual([REMOTE.id, other.id])
  })

  it('puts the mode back and says why when that computer refuses the pick', async () => {
    let refuse!: (error: Error) => void
    setPermissionMode = vi.fn(() => new Promise((_resolve, reject) => { refuse = reject }))
    await render(REMOTE)
    await pick('Full access')
    await act(async () => refuse(new Error('Studio lets this device use Ask before acting at most.')))
    await settle()
    expect(chip()?.getAttribute('aria-label')).toBe('Permissions: Ask before acting')
    expect(document.body.textContent).toContain('Studio lets this device use Ask before acting at most.')
  })
})

describe('the model picker and the context popover', () => {
  it("opens that computer's Providers from the model picker's Add provider", async () => {
    studioProviders = []
    await render(REMOTE)
    await click(host.querySelector('.composer-model-btn'))
    await click(button('Add provider'))
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    expect(useAppStore.getState().settingsOpen).toBe(true)
    const { takePendingProvidersComputer } = await import('../../src/renderer/lib/settingsNavigation')
    expect(takePendingProvidersComputer()).toBe(STUDIO)
  })

  it.each([
    ['a thread of another computer', REMOTE, 'Compacts at 300K'],
    ['a thread of this computer', LOCAL, 'Compacts at 128K']
  ])('shows where %s compacts, from the computer that runs it', async (_name, shown, line) => {
    setContextRingInComposer(true)
    await render(shown)
    // The meter reads the usage after a short debounce.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)) })
    await settle()
    await click(host.querySelector('button[aria-label^="Context usage"]'))
    expect(document.querySelector('.context-usage-compaction-text')?.textContent).toBe(line)
  })
})
