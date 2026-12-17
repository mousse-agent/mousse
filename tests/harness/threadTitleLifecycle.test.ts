/**
 * When Mousse names a thread: at the first send the title from the message shows at once, dimmed
 * (`provisional`), the title model's title replaces it (`auto`), and after the first finished reply the
 * thread is named once more for good (`final`). A name the person gave is never replaced. The title and the
 * worktree branch are asked for in requests of their own. With no title model chosen, Automatic names them with
 * the best connected model; First line only, or no connected model, names them from the first line alone.
 */
import { describe, expect, it, vi } from 'vitest'
import { UsageLimitTracker } from '../../src/mms/models/usageLimits'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { branchNamingPrompt } from '../../src/mms/workspace/branchNaming'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { type InstanceModel, type ProviderScope } from '../../src/shared/harness/types'
import type { LinkSubject, LinkSubjectQuery } from '../../src/mms/git/CodeHost'
import { getDefaultSettings, normalizeBranchNamingSettings, type MousseSettings } from '../../src/shared/settings'
import type { ChatImageAttachment, ChatMessage, Thread } from '../../src/shared/types'
import { model, snapshot } from '../providerSnapshotFixture'

const MODEL = { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-small' }
const DEVICE: ProviderScope = { kind: 'device' }

type Answer = string | Error | Promise<string>
interface OneShotRequest {
  selection: { instanceId?: string; llmProvider: string; model: string; effort?: string }
  scope?: ProviderScope
  task: string
  system: string
  prompt: string
  images?: readonly ChatImageAttachment[]
  signal?: AbortSignal
}

/** The providers Automatic reads: snapshots that can change, each instance's models, and the scopes an entry is on in. */
interface Providers {
  snapshots: InstanceSnapshot[]
  models?: Record<string, InstanceModel[]>
  enabledIn?: (instanceId: string, scope: ProviderScope) => boolean
}

interface Harness {
  orch: {
    nameThreadOnFirstSend(threadId: string, content: string, images: number | readonly ChatImageAttachment[], restoreSignal?: AbortSignal, namingSignal?: AbortSignal, binding?: { instanceId: string; llmProvider: string; model: string; effort?: string }): void
    nameThreadAfterTurn(threadId: string, completed: boolean): void
    askBranchName(request: { threadId: string; system: string; prompt: string }, signal?: AbortSignal): Promise<string | undefined>
    generateThreadTitle(messages: ChatMessage[], threadId?: string): Promise<string>
    draftPullRequest(params: Record<string, unknown>): Promise<{ source: string }>
    generateCommitMessage(params: Record<string, unknown>): Promise<unknown>
    titleWork: Map<string, Promise<void>>
  }
  thread: () => Thread
  setThread: (next: Partial<Thread>) => void
  rename: (name: string) => void
  oneShot: ReturnType<typeof vi.fn>
  requests: () => OneShotRequest[]
  settings: MousseSettings
  messages: ChatMessage[]
  limits: UsageLimitTracker
  settle: () => Promise<void>
  /** The providers' checks report `next`: the gateway's snapshots event. */
  checked: (next: InstanceSnapshot[]) => void
  probes: ReturnType<typeof vi.fn>
  readLinkSubject?: ReturnType<typeof vi.fn>
}

function setup(options: {
  model?: boolean
  name?: string
  projectName?: string
  modelOverride?: Thread['modelOverride']
  answers?: Answer[]
  answer?: (request: OneShotRequest) => Answer
  localOnly?: boolean
  providers?: Providers
  scope?: ProviderScope
  mode?: 'off'
  /** The thread runs on a local server's `phi3:medium` (stored split, as the picker stores it), in memory or not. */
  local?: { resident: boolean | undefined; via?: 'override' | 'default' | 'send'; images?: boolean }
  linkSubjects?: Record<string, LinkSubject | null>
  /** Whether a model accepts images in `oneShot` (`HarnessGateway.supportsOneShotImages`). */
  supportsImages?: (instanceId: string, model: string, images?: readonly ChatImageAttachment[]) => boolean
} = {}): Harness {
  let thread: Thread = {
    id: 't1',
    name: options.name ?? 'New Chat',
    ...(options.projectName ? { projectId: 'p1' } : {}),
    createdAt: '',
    updatedAt: '',
    ...(options.localOnly ? { localOnly: true as const } : {}),
    ...(options.modelOverride ? { modelOverride: options.modelOverride } : {}),
    ...(options.local && (options.local.via ?? 'override') === 'override' ? { modelOverride: { instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'phi3', effort: 'medium' } } : {})
  }
  const answers = [...(options.answers ?? [])]
  const oneShot = vi.fn(async (request: OneShotRequest) => {
    const next = options.answer ? options.answer(request) : answers.shift() ?? 'Unexpected call'
    if (next instanceof Error) throw next
    return { text: await next }
  })
  const messages: ChatMessage[] = []
  const explicit = options.model ?? !options.providers
  const settings = {
    ...getDefaultSettings(),
    title: explicit ? { ...MODEL } : { ...getDefaultSettings().title, ...(options.mode ? { mode: options.mode } : {}) },
    // A thread with no model of its own runs the default: here a local server's model.
    ...(options.local?.via === 'default' ? { provider: { ...getDefaultSettings().provider, instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'phi3:medium' } } : {})
  } as MousseSettings
  const threadStore = {
    getThread: (id: string) => (id === thread.id ? { ...thread } : null),
    updateThreadMeta: (_id: string, partial: Partial<Thread>) => {
      thread = { ...thread, ...partial }
      return { ...thread }
    }
  }
  const listeners: Array<(event: { type: string; data?: unknown }) => void> = []
  let current = options.providers?.snapshots ?? []
  const probes = vi.fn(async () => current)
  // A test's stub gateway runs single requests only; Automatic's readers come with `providers`.
  const supportsOneShotImages = options.supportsImages
  const harness = options.providers
    ? {
        oneShot,
        ...(supportsOneShotImages ? { supportsOneShotImages } : {}),
        cachedSnapshots: () => current,
        // Admission as the gateway runs it for these models: no hidden, unable or local server's model.
        admitsOneShot: (instanceId: string, id: string) => {
          const listed = (options.providers!.models?.[instanceId] ?? MODELS[instanceId] ?? []).find((each) => each.id === id)
          return Boolean(listed) && !listed!.hidden && listed!.oneShot !== false && !listed!.local
        },
        hasOneShotRoute: () => true,
        isEnabledInScope: (instanceId: string, scope: ProviderScope) => options.providers!.enabledIn?.(instanceId, scope) ?? true,
        catalog: { models: (instanceId: string) => options.providers!.models?.[instanceId] ?? MODELS[instanceId] ?? [] },
        instances: {
          snapshots: probes,
          subscribe: (listener: (event: { type: string; data?: unknown }) => void) => { listeners.push(listener); return () => undefined }
        }
      }
    : { oneShot, ...(supportsOneShotImages ? { supportsOneShotImages } : {}) }
  const limits = new UsageLimitTracker()
  const local = options.local
  const readLinkSubject = options.linkSubjects
    ? vi.fn(async (query: LinkSubjectQuery) => options.linkSubjects![`${query.nameWithOwner}#${query.kind}:${query.number}`] ?? null)
    : undefined
  const orch = Object.assign(Object.create(OrchestratorService.prototype), {
    threadStore,
    settingsStore: { get: () => settings },
    ...(options.projectName ? { projectManager: { getProject: (id: string) => (id === 'p1' ? { id: 'p1', name: options.projectName!, path: 'C:/repo' } : null) } } : {}),
    ...(readLinkSubject ? { gitService: { codeHost: { readLinkSubject } } } : {}),
    harness: local ? { ...harness, instanceMap: { migrate: (selection: unknown) => selection } } : harness,
    ...(local
      ? {
          providerAuth: {
            local: {
              has: (id: string) => id === 'local-ollama',
              facts: (_id: string, modelId: string) => (modelId === 'phi3:medium' ? { tools: 'reported', images: local.images ?? false } : undefined),
              resident: async () => local.resident
            }
          }
        }
      : {}),
    titleWork: new Map(),
    threadScope: () => options.scope,
    getMessages: () => messages
  })
  orch.setUsageLimits(limits)
  const settle = async () => {
    while (orch.titleWork.size) await Promise.all([...orch.titleWork.values()])
  }
  return {
    orch,
    thread: () => thread,
    setThread: (next) => { thread = { ...thread, ...next } },
    rename: (name) => { thread = { ...thread, name, titleSource: 'user' } },
    oneShot,
    requests: () => oneShot.mock.calls.map(([request]) => request as OneShotRequest),
    settings,
    messages,
    limits,
    settle,
    checked: (next) => {
      current = next
      for (const listener of listeners) listener({ type: 'snapshots', data: { scope: DEVICE, snapshots: next } })
    },
    probes,
    ...(readLinkSubject ? { readLinkSubject } : {})
  }
}

const user = (content: string): ChatMessage => ({ id: content, role: 'user', content, timestamp: '' })
const assistant = (content: string): ChatMessage => ({ id: content, role: 'assistant', content, timestamp: '' })
/** The first reply of a thread, then its end. */
const finishTurn = async (h: Harness, request = 'Please fix the OAuth loop', reply = 'The state parameter is lost on the redirect.') => {
  h.messages.push(user(request), assistant(reply))
  h.orch.nameThreadAfterTurn('t1', true)
  await h.settle()
}

const LOW = { efforts: ['low', 'medium', 'high'], images: false }
const MODELS: Record<string, InstanceModel[]> = {
  claude: [model('sonnet', { resolvedId: 'claude-sonnet-5-5', capabilities: LOW }), model('haiku', { resolvedId: 'claude-haiku-5-5', capabilities: LOW })],
  codex: [model('gpt-6-luna', { capabilities: LOW })],
  antigravity: [model('gemini-3.8-flash'), model('gemini-4-hydrogen')]
}
const ready = {
  claude: () => snapshot({ auth: { credential: 'subscription' } }),
  codex: () => snapshot({ instanceId: 'codex', driver: 'codex' }),
  antigravity: () => snapshot({ instanceId: 'antigravity', driver: 'antigravity', auth: { credential: 'subscription' } })
}
/** An entry whose first check has not ended (a daemon that just started). */
const unchecked = (ready: InstanceSnapshot): InstanceSnapshot => ({ ...ready, checkedAt: undefined, runs: { state: 'unknown' }, auth: { state: 'unknown' } } as InstanceSnapshot)
const picked = (h: Harness) => h.requests().map((request) => `${request.selection.instanceId}/${request.selection.model}`)

describe('naming a thread', () => {
  it('skips host GitHub link lookups for routed regenerate calls and remote-origin threads', async () => {
    const h = setup({
      answers: ['Review PR #8588', 'Review PR #8588'],
      linkSubjects: {
        'mousse-agent/mousse#pull:8588': {
          url: 'https://github.com/mousse-agent/mousse/pull/8588',
          kind: 'pull',
          number: 8588,
          title: 'Private incident fix',
          body: 'Internal details'
        }
      }
    })
    const url = 'review https://github.com/mousse-agent/mousse/pull/8588'
    const regenerated = await h.orch.generateThreadTitle([user(url)], 't1', { allowLinkLookup: false })
    expect(regenerated).toBe('Review PR #8588')
    expect(h.readLinkSubject).not.toHaveBeenCalled()
    expect(h.requests()[0]!.prompt).not.toContain('Private incident fix')

    h.setThread({ sentFrom: { node: 'remote-laptop' } })
    h.orch.nameThreadOnFirstSend('t1', url, 0)
    await h.settle()
    expect(h.readLinkSubject).not.toHaveBeenCalled()
    expect(h.requests()[1]!.prompt).not.toContain('Private incident fix')
  })

  it('a rename made while the model works is never overwritten', async () => {
    const h = setup({ answers: ['OAuth callback loop'] })
    h.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0)
    h.rename('Login bug')
    await h.settle()
    await finishTurn(h, 'x', 'y')
    expect(h.thread()).toMatchObject({ name: 'Login bug', titleSource: 'user' })
    expect(h.oneShot).toHaveBeenCalledTimes(1)
  })
})

describe('the title and the branch are asked for apart', () => {
  /** The branch request the worktree's naming makes for `text` (`requestBranchName`), under the settings now. */
  const branchRequest = (h: Harness, text = 'Please fix the OAuth loop') => ({ threadId: 't1', ...branchNamingPrompt(text, normalizeBranchNamingSettings(h.settings.branches))! })

  it("a private thread is asked for its title alone, with none of the person's branch instructions", async () => {
    const h = setup({ localOnly: true, answers: ['OAuth callback loop'] })
    h.settings.branches = { mode: 'custom', prefix: 'mousse', instructions: 'Start every branch with ticket ABC-123' }
    h.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0)
    await h.settle()
    expect(h.thread().name).toBe('OAuth callback loop')
    const request = h.oneShot.mock.calls[0]![0]
    expect(request.system).not.toMatch(/branch/i)
    expect(request.system).not.toContain('ABC-123')
    expect(request.prompt).not.toMatch(/branch/i)
  })
})

describe('Automatic naming', () => {
  const connected = (): Providers => ({ snapshots: [ready.antigravity(), ready.codex(), ready.claude()] })

  it('a thread on a local server is named by its own model only while it is in memory; cold, it keeps its first line and no other model is asked', async () => {
    for (const resident of [false, undefined]) {
      const cold = setup({ providers: connected(), local: { resident }, answers: ['Cloud title'] })
      cold.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0)
      await cold.settle()
      expect(cold.oneShot).not.toHaveBeenCalled()
      expect(cold.thread().name).not.toBe('Cloud title')
    }
    const warm = setup({ providers: connected(), local: { resident: true }, answers: ['OAuth callback loop'] })
    warm.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0)
    await warm.settle()
    expect(warm.thread()).toMatchObject({ name: 'OAuth callback loop', titleSource: 'auto' })
    expect(picked(warm)).toEqual(['pi:local-ollama/phi3:medium'])
  })

  it('a local thread is never named by a cloud model: not by a chosen title model, and not when it runs the default model', async () => {
    for (const local of [{ resident: false }, { resident: false, via: 'default' as const }]) {
      for (const model of [true, false]) {
        const h = setup({ model, ...(model ? {} : { providers: connected() }), local, answers: ['Cloud title'] })
        h.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0)
        await h.settle()
        expect(h.oneShot).not.toHaveBeenCalled()
        expect(h.thread().name).not.toBe('Cloud title')
      }
    }
    const warm = setup({ model: true, local: { resident: true }, answers: ['OAuth callback loop'] })
    warm.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0)
    await warm.settle()
    expect(warm.thread()).toMatchObject({ name: 'OAuth callback loop', titleSource: 'auto' })
    expect(picked(warm)).toEqual(['pi:local-ollama/phi3:medium'])
  })

  it("a send whose turn runs on a local model (a per-send choice or a skill's) is named by that model only, whatever the thread's saved override or the default says", async () => {
    const binding = { instanceId: 'pi:local-ollama', llmProvider: 'local-ollama', model: 'phi3', effort: 'medium' }
    // The thread itself names no model and the default is a cloud model: only the send's binding is local.
    const cold = setup({ providers: connected(), local: { resident: false, via: 'send' }, answers: ['Cloud title'] })
    cold.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0, undefined, undefined, binding)
    await cold.settle()
    expect(cold.oneShot).not.toHaveBeenCalled()
    expect(cold.thread().name).toBe('Fix the OAuth loop')
    // Its refinement after the reply reads the same binding.
    await finishTurn(cold)
    expect(cold.oneShot).not.toHaveBeenCalled()
    const warm = setup({ providers: connected(), local: { resident: true, via: 'send' }, answers: ['OAuth callback loop', 'OAuth redirect state'] })
    warm.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0, undefined, undefined, binding)
    await warm.settle()
    await finishTurn(warm)
    expect(picked(warm)).toEqual(['pi:local-ollama/phi3:medium', 'pi:local-ollama/phi3:medium'])
  })

  it('pull request drafts and commit messages use only a title model the person chose', async () => {
    const h = setup({ providers: connected(), answers: ['Title: x\n\nBody'] })
    const draft = await h.orch.draftPullRequest({ root: 'C:/no/such/folder', branch: 'mousse/x', base: 'main', remote: null, originThreadId: null, projectId: null, threadName: 'OAuth loop' })
    expect(draft.source).toBe('heuristic')
    await expect(h.orch.generateCommitMessage({ root: 'C:/no/such/folder', all: true, projectId: null, threadId: null })).rejects.toMatchObject({ code: 'git_suggest_no_model' })
    expect(h.oneShot).not.toHaveBeenCalled()
  })
})

describe('Automatic before the providers were checked', () => {
  it("a project's thread waits for an entry on in that project, not one that is off there", async () => {
    const project: ProviderScope = { kind: 'project', projectId: 'p1' }
    const h = setup({
      scope: project,
      providers: { snapshots: [ready.claude(), unchecked(ready.codex())], enabledIn: (instanceId, scope) => !(instanceId === 'claude' && scope.kind === 'project') },
      answers: ['OAuth redirect state']
    })
    h.orch.nameThreadOnFirstSend('t1', 'Please fix the OAuth loop', 0)
    await finishTurn(h)
    expect(h.thread()).toMatchObject({ titleSource: 'auto' })
    expect(h.oneShot).not.toHaveBeenCalled()
    h.checked([ready.claude(), ready.codex()])
    await vi.waitFor(() => expect(h.thread()).toMatchObject({ name: 'OAuth redirect state', titleSource: 'final' }))
    expect(h.requests()[0]).toMatchObject({ selection: { instanceId: 'codex', model: 'gpt-6-luna' }, scope: project })
  })
})
