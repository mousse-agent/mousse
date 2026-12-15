/**
 * What each agent CLI keeps of a thread's sessions outside Mousse's folders goes when the thread is deleted for good
 * (issue #683), and an incognito chat's turns write none of it where the CLI can avoid it (issue #3164).
 *
 * Inputs, as rows below:
 * - which agent: Claude Code (its home's `projects/`, `session-env/`, `file-history/`), Codex (`thread/delete`, or its
 *   `sessions/` and `archived_sessions/` files when Codex cannot be asked), Pi (its entry's `sessions/`);
 * - which session: the thread's current one, an earlier one Mousse recorded for its runs, one another thread names
 *   too (a fork's source), another thread's, an archived thread's that is not deleted;
 * - a turn of an incognito chat against an ordinary one;
 * - the purge: a person's Delete takes the sessions Mousse recorded for the thread's runs.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClaudeSubscriptionProviderService } from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import type { ModelCatalog } from '../src/shared/modelCatalog'
import { removeCodexRollouts } from '../src/mms/harness/sessionFiles'
import { setup } from './harness/piRpcEngineFixture'
import { lifecycleHarness } from './fixtures/resource-lifecycle-harness'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../src/mms/harness/drivers/claudeCode/adapter'
import { phase6Daemon, ScriptedAdapter, type Phase6Daemon } from './run/phase6Fixture'

const NO_CATALOG: ModelCatalog = { format: 1, revision: 0, models: [] }
const scratch: string[] = []
const folder = (prefix: string): string => {
  const path = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(path)
  return path
}
const write = (path: string, text = 'what the person wrote'): void => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}
let claudeHome: string
beforeEach(() => {
  claudeHome = folder('claude-home-')
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

/** Claude Code's files of one session, as it writes them: its transcript, the folder beside it, and its own folders. */
function claudeSession(project: string, sessionId: string): string[] {
  const files = [
    join(claudeHome, 'projects', project, `${sessionId}.jsonl`),
    join(claudeHome, 'projects', project, sessionId, 'subagents', 'agent-1.jsonl'),
    join(claudeHome, 'session-env', sessionId, 'env'),
    join(claudeHome, 'file-history', sessionId, 'notes.md@v1')
  ]
  for (const file of files) write(file)
  return files
}

function fakeQuery(events: unknown[]): Query {
  const generator = (async function* () {
    for (const event of events) yield event
  })()
  return Object.assign(generator, {
    close: vi.fn(),
    interrupt: vi.fn(async () => {}),
    setMcpServers: vi.fn(async (servers: Record<string, unknown>) => ({ added: Object.keys(servers), removed: [], errors: {} })),
    supportedModels: vi.fn(async () => [{ value: 'sonnet', displayName: 'Sonnet', description: 'model' }])
  }) as unknown as Query
}
const result = { type: 'result', subtype: 'success', is_error: false, result: 'hello', session_id: 'vendor-session' }

/** The profile's own Claude service, on `settings` as `settings.json` holds them, with turns answered by `query`. */
function claudeService(query: (input: { options: Options; prompt: unknown }) => Query, settings: Record<string, unknown> = {}) {
  const home = folder('claude-service-')
  const binary = join(home, 'claude')
  write(binary, 'fixture')
  chmodSync(binary, 0o755)
  const directory = join(home, 'providers', 'claude-subscription')
  write(join(directory, 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }], ...settings }))
  const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    query,
    runAuth: vi.fn(async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })),
    live: false,
    launchConfig: () => ({ binaryPath: binary }),
    modelCatalog: () => NO_CATALOG
  })
  return { service, home, settingsText: () => readFileSync(join(directory, 'settings.json'), 'utf8') }
}
const chatInput = (cwd: string) => ({ threadId: 'thread', cwd, model: 'sonnet', prompt: 'hello', permissionMode: 'full' as const, onText: vi.fn() })

describe('Claude Code', () => {
  const gone = '11111111-1111-4111-8111-111111111111'
  const older = '22222222-2222-4222-8222-222222222222'
  const other = '33333333-3333-4333-8333-333333333333'
  const source = '44444444-4444-4444-8444-444444444444'

  it('a deleted thread\'s sessions go from Claude Code\'s home, with Mousse\'s record of its prompts; no other session goes', async () => {
    const goneFiles = [...claudeSession('-work-a', gone), ...claudeSession('-work-b', older)]
    const kept = [...claudeSession('-work-a', other), ...claudeSession('-work-a', source)]
    const { service, settingsText } = claudeService(() => fakeQuery([result]), {
      sessions: {
        gone: { sessionId: gone, cwd: '/work/a', turns: [{ prompt: 'what the person wrote' }] },
        other: { sessionId: other, cwd: '/work/a' },
        // A fork made from a session the deleted thread recorded: that session is not only the deleted thread's.
        fork: { sessionId: '55555555-5555-4555-8555-555555555555', cwd: '/work/a', fork: { from: source, at: 'entry-1' } }
      }
    })
    await service.forgetThread('gone', [older, source])
    for (const file of goneFiles) expect(existsSync(file), file).toBe(false)
    for (const file of kept) expect(readFileSync(file, 'utf8'), file).toBe('what the person wrote')
    // The project folders other sessions share stay.
    expect(readdirSync(join(claudeHome, 'projects')).sort()).toEqual(['-work-a', '-work-b'])
    const saved = JSON.parse(settingsText()) as { sessions: Record<string, unknown> }
    expect(Object.keys(saved.sessions).sort()).toEqual(['fork', 'other'])
    expect(settingsText()).not.toContain('what the person wrote')
  })

  it('an incognito chat\'s stopped turn keeps its session record in memory only too, and nothing compacts it from a file', async () => {
    const stop = new AbortController()
    const inputs: Array<{ options: Options }> = []
    const { service, home, settingsText } = claudeService((input) => {
      inputs.push(input)
      const events = (async function* () {
        yield { type: 'stream_event', session_id: 'vendor-session', parent_tool_use_id: null, event: { type: 'message_start' } }
        stop.abort()
        yield { type: 'stream_event', session_id: 'vendor-session', parent_tool_use_id: null, event: { type: 'message_stop' } }
      })()
      return Object.assign(events, { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query
    })
    await expect(service.chat({ ...chatInput(home), persist: false, signal: stop.signal })).rejects.toThrow()
    service.commitInterrupted('thread', 'what the stopped turn left')
    expect(settingsText()).not.toContain('vendor-session')
    expect(await service.compactConversation('thread', 'what the stopped turn left', undefined, undefined, new AbortController().signal)).toBe(false)
    expect(inputs).toHaveLength(1)
  })

  it.each([
    ['an ordinary', undefined, { persistSession: undefined, resume: 'vendor-session', saved: true }],
    ['an incognito', false as const, { persistSession: false, resume: undefined, saved: false }]
  ])('%s chat\'s turn: what Claude Code and Mousse write, and what the next turn without its process resumes', async (_kind, persist, expected) => {
    const inputs: Array<{ options: Options }> = []
    const { service, home, settingsText } = claudeService((input) => {
      inputs.push(input)
      return fakeQuery([result])
    })
    await service.chat({ ...chatInput(home), ...(persist === false ? { persist } : {}) })
    expect(inputs[0]!.options.persistSession).toBe(expected.persistSession)
    expect(settingsText().includes('vendor-session')).toBe(expected.saved)
    service.commitConversation('thread', 'history')
    // No live process (`live: false`): a session Claude Code kept no file of cannot be resumed.
    await service.chat({ ...chatInput(home), history: 'history', ...(persist === false ? { persist } : {}) })
    expect(inputs[1]!.options.resume).toBe(expected.resume)
  })
})

describe('Codex', () => {
  const id = (n: number) => `0199aaaa-0000-7000-8000-00000000000${n}`
  const rollout = (home: string, n: number, where = join('sessions', '2026', '12', '15')) => join(home, where, `rollout-2026-12-15T10-00-0${n}-${id(n)}.jsonl`)

  it('without Codex to ask, a deleted thread\'s session files go from its sessions and archived sessions; another thread\'s stay', async () => {
    const home = folder('codex-home-')
    const goneFiles = [rollout(home, 1), rollout(home, 2, join('sessions', '2026', '11', '30')), rollout(home, 3, 'archived_sessions')]
    const kept = [rollout(home, 4), rollout(home, 5, 'archived_sessions'), join(home, 'history.jsonl'), join(home, 'session_index.jsonl')]
    for (const file of [...goneFiles, ...kept]) write(file)
    await removeCodexRollouts(home, [id(1), id(2), id(3), '../../history'])
    for (const file of goneFiles) expect(existsSync(file), file).toBe(false)
    for (const file of kept) expect(readFileSync(file, 'utf8'), file).toBe('what the person wrote')
  })
})

describe('Pi', () => {
  const cleanups: Array<() => unknown> = []
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

  it('a deleted thread\'s sessions go from its entry\'s sessions folder, with its record; another thread\'s stay', async () => {
    const { engine, stateDir } = await setup(cleanups)
    const session = (name: string) => join(stateDir, 'sessions', `2026-12-15T10-00-00-000Z_${name}.jsonl`)
    for (const name of ['gone-now', 'gone-before', 'kept-now', 'shared']) write(session(name))
    write(join(stateDir, 'threads.json'), JSON.stringify({
      gone: { sessionId: 'gone-now', historyFingerprint: 'x' },
      kept: { sessionId: 'kept-now', historyFingerprint: 'y' },
      // A session another thread names stays, whoever else recorded it.
      fork: { sessionId: 'shared', historyFingerprint: 'z', pendingFork: true }
    }))
    await engine.forgetThread('gone', ['gone-before', 'shared'])
    expect(existsSync(session('gone-now'))).toBe(false)
    expect(existsSync(session('gone-before'))).toBe(false)
    expect(existsSync(session('kept-now'))).toBe(true)
    expect(existsSync(session('shared'))).toBe(true)
    expect(Object.keys(JSON.parse(readFileSync(join(stateDir, 'threads.json'), 'utf8')) as object).sort()).toEqual(['fork', 'kept'])
  })
})

describe('a deleted thread\'s agent sessions', () => {
  const purgeDone = (services: MmsProfileServices): Promise<void> => services.storageCleanup.deletesSettled()
  /** A run of `threadId` on Claude Code, as the run engine records it, its attempt naming `sessionId`. */
  const ranOn = (services: MmsProfileServices, threadId: string, sessionId: string): void => {
    const store = services.runEngine.store
    const run = store.createRun({ threadId, source: 'gui' })
    const attempt = store.createAttempt({ runId: run.runId, reason: 'initial' })
    store.setAttemptStatus({ attemptId: attempt.attemptId, status: 'completed', providerRef: { provider: 'claude-subscription', instanceId: 'claude', model: 'sonnet', sessionId } })
    store.casRunStatus({ runId: run.runId, expectedEpoch: run.epoch, status: 'completed', patch: { completedAt: new Date().toISOString() } })
  }

  it('go with a person\'s Delete, by the sessions its runs recorded; another thread\'s and an archived thread\'s stay', async () => {
    const f = await lifecycleHarness()
    try {
      const thread = f.services.threads.createThread('No project')
      const another = f.services.threads.createThread('Another thread')
      const archived = f.services.threads.createThread('Archived, not deleted')
      const ids = { thread: '66666666-6666-4666-8666-666666666666', earlier: '77777777-7777-4777-8777-777777777777', another: '88888888-8888-4888-8888-888888888888', archived: '99999999-9999-4999-8999-999999999999' }
      ranOn(f.services, thread.id, ids.thread)
      ranOn(f.services, thread.id, ids.earlier)
      ranOn(f.services, another.id, ids.another)
      ranOn(f.services, archived.id, ids.archived)
      // A session the runs of another thread name too is not only the deleted thread's: it stays.
      const shared = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      ranOn(f.services, thread.id, shared)
      ranOn(f.services, another.id, shared)
      const goneFiles = [...claudeSession('-work-a', ids.thread), ...claudeSession('-work-b', ids.earlier)]
      const kept = [...claudeSession('-work-a', ids.another), ...claudeSession('-work-b', ids.archived), ...claudeSession('-work-a', shared)]
      await f.rpc.request('threads.archive', { threadId: archived.id, archived: true })
      await f.rpc.request('threads.archive', { threadId: thread.id, archived: true })

      await f.rpc.request('threads.delete', { threadId: thread.id, discard: true })
      await purgeDone(f.services)

      expect(f.services.threads.lifecycleStore.require(thread.id).state).toBe('purged')
      for (const file of goneFiles) expect(existsSync(file), file).toBe(false)
      for (const file of kept) expect(readFileSync(file, 'utf8'), file).toBe('what the person wrote')
    } finally { await f.close() }
  }, 60_000)
})

describe('an incognito chat\'s turns', () => {
  let daemon: Phase6Daemon | undefined
  afterEach(async () => {
    await daemon?.stop().catch(() => undefined)
    daemon = undefined
  })

  it('ask the agent to keep their session in memory only; an ordinary thread\'s do not', async () => {
    const seen: Array<{ threadId: string; persist: unknown }> = []
    const adapter = new ScriptedAdapter('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES, (input) => {
      seen.push({ threadId: input.threadId, persist: input.persist })
      return 'ok'
    })
    const d = phase6Daemon(folder('incognito-turns-'), [adapter])
    daemon = d
    const chat = d.store.createThread('Throwaway', undefined, undefined, { incognito: true, started: true })
    const ordinary = d.store.createThread('Ordinary', undefined, undefined, { started: true })
    for (const thread of [chat, ordinary]) d.orch.setThreadModelOverride(thread.id, { llmProvider: 'claude-subscription', model: 'vendor-model' })
    await d.orch.send('hello', false, { threadId: chat.id, clientRequestId: 'incognito', awaitMode: 'ack' })
    await d.orch.send('hello', false, { threadId: ordinary.id, clientRequestId: 'ordinary', awaitMode: 'ack' })
    await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 30_000 })
    expect(seen.find((turn) => turn.threadId === chat.id)?.persist).toBe(false)
    expect(seen.find((turn) => turn.threadId === ordinary.id)?.persist).toBeUndefined()
  }, 60_000)
})
