import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MousseConfigStore } from '../src/mms/config/MousseConfigStore'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { SettingsStore } from '../src/mms/settings/SettingsStore'
import { migrateWorktreeDefaultSetting } from '../src/mms/data/newThreadChoice'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import type { ModelOverride } from '../src/shared/providerInstances'
import type { Thread } from '../src/shared/types'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mousse-new-thread-choice-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const OPUS: ModelOverride = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'claude-opus-5-5', effort: 'high' }
const LAST_USED = { instanceId: 'codex', llmProvider: 'codex', model: 'gpt-6.1' }

/** A daemon context over a real project store and an in-memory thread store; `usable` decides which instances still work. */
function daemon(options: { clientType?: 'gui' | 'cli' | 'bridge'; bridgeCaller?: object; usable?: (model: ModelOverride) => boolean } = {}) {
  const projects = new ProjectManager(home)
  const threads = new Map<string, Thread>()
  let counter = 0
  const usable = options.usable ?? (() => true)
  const emitEvent = vi.fn()
  const mms = {
    projects,
    threads: {
      createThread: (name: string, projectId?: string, _path?: string, opts: { worktreeEnabled?: boolean } = {}) => {
        const thread = { id: `t${++counter}`, name, projectId, createdAt: '', updatedAt: '', ...(opts.worktreeEnabled !== undefined ? { worktreeEnabled: opts.worktreeEnabled } : {}) } as Thread
        threads.set(thread.id, thread)
        return thread
      },
      getThread: (id: string) => threads.get(id),
      updateThreadMeta: (id: string, patch: Partial<Thread>) => { const next = { ...threads.get(id)!, ...patch }; threads.set(id, next); return next },
      setThreadWorktreeEnabled: (id: string, worktreeEnabled: boolean) => { const next = { ...threads.get(id)!, worktreeEnabled }; threads.set(id, next); return next },
      getThreadDir: (id: string) => join(home, 'threads', id),
      listAllThreads: () => [...threads.values()],
      // Every list a handler returns carries the store's version (#819).
      listAllThreadsVersioned: () => ({ threads: [...threads.values()], version: { epoch: 'test', seq: 0 } })
    },
    orchestrator: {
      setThreadPermissionMode: (id: string, permissionMode: Thread['permissionMode']) => { const next = { ...threads.get(id)!, permissionMode }; threads.set(id, next); return next },
      setThreadModelOverride: (id: string, model: ModelOverride | undefined) => { threads.set(id, { ...threads.get(id)!, modelOverride: model }); return model },
      // A window showing a new thread with a worktree starts its checkout early (#1771).
      isActiveTurnRunning: () => false,
      // An incognito chat has no worktree to turn on (#3169).
      isIncognito: () => false,
      prepareNewThreadWorkspace: vi.fn()
    },
    providerInstances: {
      normalize: (model: ModelOverride) => model,
      overrideFor: (model: ModelOverride) => {
        if (!usable(model)) throw new Error(`Provider instance "${model.instanceId}" is turned off`)
        return { instanceId: model.instanceId!, llmProvider: model.instanceId === 'claude' ? 'claude-subscription' : model.instanceId, model: model.model, ...(model.effort ? { effort: model.effort } : {}) }
      }
    },
    settings: { get: () => ({ provider: LAST_USED }), set: vi.fn() }
  }
  const ctx = {
    mms,
    globalSequence: () => 1,
    emitEvent,
    connection: { clientType: options.clientType ?? 'gui', ...(options.bridgeCaller ? { bridgeCaller: options.bridgeCaller } : {}) }
  } as unknown as HandlerContext
  const project = projects.openProject(join(home, 'app'))
  const call = <T>(method: string, params: Record<string, unknown>) => dispatchMethod(ctx, method, params) as Promise<T>
  // A new chat of the window, as the sidebar's New thread asks for one.
  const create = async (params: Record<string, unknown> = {}) => (await call<{ thread: Thread }>('threads.create', { name: 'New Chat', projectId: project.id, rememberedChoices: true, ...params })).thread
  return { ctx, projects, project, threads, emitEvent, call, create, remembered: () => projects.getProject(project.id)?.newThread }
}

describe('new threads remember the choices last made in their project', () => {
  it('only a new chat a window asks for gets the remembered choices: the CLI, scripts and other computers get the defaults', async () => {
    const gui = daemon()
    const first = await gui.create()
    await gui.call('threads.setPermissionMode', { threadId: first.id, mode: 'full' })
    await gui.call('threads.setModel', { threadId: first.id, model: OPUS })
    expect(gui.remembered()).toEqual({ permissionMode: 'full', model: OPUS })
    const defaults = (thread: Thread) => {
      expect(thread.permissionMode).toBeUndefined()
      expect(thread.modelOverride).toEqual(LAST_USED)
    }
    // The CLI (or any script on the protocol) never inherits Full access, even when it asks.
    const cli = { ...gui.ctx, connection: { clientType: 'cli' } } as unknown as HandlerContext
    defaults((await dispatchMethod(cli, 'threads.create', { name: 'New Chat', projectId: gui.project.id }) as { thread: Thread }).thread)
    const asked = (await dispatchMethod(cli, 'threads.create', { name: 'New Chat', projectId: gui.project.id, rememberedChoices: true }) as { thread: Thread }).thread
    defaults(asked)
    // It keeps what it passes.
    expect((await dispatchMethod(cli, 'threads.create', { name: 'New Chat', projectId: gui.project.id, worktreeEnabled: true }) as { thread: Thread }).thread.worktreeEnabled).toBe(true)
    // A window's create that does not ask (the composer, which sets what it shows itself) gets the defaults too.
    defaults((await gui.call<{ thread: Thread }>('threads.create', { name: 'New Chat', projectId: gui.project.id })).thread)
    // The CLI's changes are not a person's pick in a window.
    await dispatchMethod(cli, 'threads.setPermissionMode', { threadId: asked.id, mode: 'ask' })
    expect(gui.remembered()).toEqual({ permissionMode: 'full', model: OPUS })
  })

  it('a project another computer or an agent works in neither remembers its picks nor hands them out', async () => {
    const gui = daemon()
    const first = await gui.create()
    await gui.call('threads.setPermissionMode', { threadId: first.id, mode: 'full' })
    expect(gui.remembered()).toEqual({ permissionMode: 'full' })

    // Another computer (a routed call) creates threads on the profile defaults and its picks are not remembered.
    const routed = { ...gui.ctx, connection: { clientType: 'bridge', bridgeCaller: { node: 'n1', user: 'u', maxPermissionMode: 'full' } } } as unknown as HandlerContext
    const remote = (await dispatchMethod(routed, 'threads.create', { name: 'New Chat', projectId: gui.project.id, rememberedChoices: true }) as { thread: Thread }).thread
    expect(remote.permissionMode).toBeUndefined()
    await dispatchMethod(routed, 'threads.setPermissionMode', { threadId: remote.id, mode: 'ask' })
    expect(gui.remembered()).toEqual({ permissionMode: 'full' })

    // A subagent's thread is an agent's, not a person's pick.
    gui.threads.set(first.id, { ...gui.threads.get(first.id)!, lineage: { parentThreadId: 'p' } as Thread['lineage'] })
    await gui.call('threads.setPermissionMode', { threadId: first.id, mode: 'ask' })
    expect(gui.remembered()).toEqual({ permissionMode: 'full' })
  })
})

describe('the permission default saved in Project settings', () => {
  it('wins over the last pick, preserves a one-thread override, and can reset to the profile default', async () => {
    const { call, create, project } = daemon()
    const old = await create({ permissionMode: 'full', picked: ['permissionMode'] })
    await call('projects.setSettings', { projectId: project.id, permissionMode: 'auto' })
    const afterSave = await create()
    expect(afterSave.permissionMode).toBe('auto')
    expect((await create({ permissionMode: 'ask', picked: ['permissionMode'] })).permissionMode).toBe('ask')
    expect((await create()).permissionMode).toBe('auto')
    expect(new ProjectManager(home).getProject(project.id)?.threadDefaults?.permissionMode).toBe('auto')

    await call('projects.setSettings', { projectId: project.id, permissionMode: null })
    expect((await create()).permissionMode).toBeUndefined()
    expect(old.permissionMode).toBe('full')
    await expect(call('projects.setSettings', { projectId: project.id, permissionMode: 'unknown' })).rejects.toThrow(/permissionMode/)
  })
})

describe('a new thread made with the model and mode its creator names', () => {
  const SONNET: ModelOverride = { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'claude-sonnet-5-5' }

  it('refuses a model it cannot use, or a mode above the device limit, before any thread is made', async () => {
    const { call, project, threads, ctx } = daemon({ usable: (model) => model.instanceId !== 'claude' })
    await expect(call('threads.create', { name: 'New Chat', projectId: project.id, model: SONNET })).rejects.toThrow(/turned off/)
    await expect(call('threads.create', { name: 'New Chat', projectId: project.id, permissionMode: 'root' })).rejects.toThrow(/permissionMode/)
    const routed = { ...ctx, connection: { clientType: 'bridge', bridgeCaller: { node: 'n1', user: 'u', maxPermissionMode: 'ask' } } } as unknown as HandlerContext
    await expect(dispatchMethod(routed, 'threads.create', { name: 'New Chat', projectId: project.id, permissionMode: 'full' })).rejects.toThrow(/at most/)
    expect(threads.size).toBe(0)
  })
})

describe('the removed "Start new threads in a worktree" setting', () => {
  const stored = () => (JSON.parse(readFileSync(join(home, 'mousse.conf'), 'utf-8')) as { settings?: { runs?: Record<string, unknown> } }).settings?.runs

  it('turned off on disk, becomes the default checkout of every project with no choice, later ones too, and is removed', () => {
    // As an older build left it in mousse.conf.
    const config = MousseConfigStore.load(home)
    config.updateSettingsSection({ runs: { resumeAfterUsageLimit: true, worktreeByDefault: false } as never })
    const fromDisk = MousseConfigStore.load(home)
    migrateWorktreeDefaultSetting(fromDisk)
    expect(stored()).not.toHaveProperty('worktreeByDefault')
    expect(stored()).toMatchObject({ resumeAfterUsageLimit: true, newThreadWorktree: false })
    expect(new SettingsStore(MousseConfigStore.load(home)).get().runs.newThreadWorktree).toBe(false)
    // No project is written: a project added after the migration takes the same default.
    expect(new ProjectManager(home).listProjects()).toEqual([])
  })

  it('is safe to run again when the key could not be removed, and left on it changes nothing', () => {
    const config = MousseConfigStore.load(home)
    config.updateSettingsSection({ runs: { worktreeByDefault: false } as never })
    const stuck = Object.assign(MousseConfigStore.load(home), { removeRunsKey: () => { throw new Error('read-only') } })
    expect(() => migrateWorktreeDefaultSetting(stuck)).toThrow('read-only')
    expect(stored()).toMatchObject({ worktreeByDefault: false, newThreadWorktree: false })
    migrateWorktreeDefaultSetting(MousseConfigStore.load(home))
    expect(stored()).toMatchObject({ newThreadWorktree: false })
    expect(stored()).not.toHaveProperty('worktreeByDefault')

    rmSync(join(home, 'mousse.conf'), { force: true })
    const on = MousseConfigStore.load(home)
    on.updateSettingsSection({ runs: { worktreeByDefault: true } as never })
    migrateWorktreeDefaultSetting(MousseConfigStore.load(home))
    expect(stored()).not.toHaveProperty('worktreeByDefault')
    expect(new SettingsStore(MousseConfigStore.load(home)).get().runs.newThreadWorktree).toBe(true)
  })
})
