/**
 * PR 2c review round 2.
 * - Credential retirement is serialized against starts and forks: a start or fork that comes
 *   while it cleans up waits, so the new credential's `auth.json`, branch and session survive it.
 * - What a credential change retires depends on what changed: an OAuth sign-in, sign-out or account
 *   change retires every process; a key or ambient change only idle ones; an unchanged credential
 *   (a re-verify, a cancelled prompt, a failed sign-in) nothing.
 * - A verified Bedrock or Vertex sign-in's `<authenticated>` marker is no key: the identity comes
 *   from the environment, and Pi is never handed it.
 * - A native fork whose first turn failed works on the resend: the orchestrator forks again and the
 *   new branch is resumed although the thread's history now holds the failed turn's message.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverContext } from '../../src/mms/harness/driver'
import { createRpcRuntime } from '../../src/mms/harness/drivers/pi/engines/rpc'
import { piCredentialSubject, piRpcProfileOptions, type PiProfileAuth } from '../../src/mms/harness/drivers/pi/profile'
import { PiRpcEngine } from '../../src/mms/harness/pi/engine'
import { piRuntimePaths } from '../../src/mms/harness/pi/launch'
import { writePiAuth, type PiOAuthSource } from '../../src/mms/harness/pi/oauthBroker'
import { phase6Daemon, piAdapter, PI } from '../run/phase6Fixture'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
  vi.restoreAllMocks()
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-pi-retire-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const unused = () => { throw new Error('must not spawn or reach a provider') }
const grant = (id: string) => ({ access: `fake-${id}`, expires: Date.now() + 3_600_000, fields: {}, subject: `credential:${id}` })

/**
 * An empty catalogue: reading a model id checks it for an exact listed id first (a local server's `phi3:medium`),
 * which reads the catalogue but neither spawns nor reaches a provider. The launch input (`runtime`) still throws.
 */
const emptyCatalog = () => ({ revision: 1, provider: { id: 'openrouter', builtin: true, models: [] } })

/** An engine whose processes are never spawned (the launch input throws), over a fake vault. */
function fixture() {
  const dir = scratch()
  const home = join(dir, 'home')
  mkdirSync(home)
  let current = grant('A')
  const oauth: PiOAuthSource = { credential: async () => current, refresh: async () => current }
  const engine = new PiRpcEngine({ instanceId: 'pi:openrouter', provider: 'openrouter', label: 'OpenRouter', capabilities: {} as never, env: () => ({ home, env: {} }) as never, stateDir: dir, runtime: unused, catalog: emptyCatalog, oauth })
  cleanups.push(() => engine.stop())
  const internals = engine as unknown as {
    bridge: { start(): Promise<void>; register(handlers: unknown): unknown }
    closing: Set<{ closed: Promise<unknown> }>
    threads: Map<string, unknown>
    start(thread: unknown): Promise<void>
    send(thread: unknown, command: { type: string }): Promise<unknown>
    processFor(...args: unknown[]): Promise<unknown>
    runTurn(...args: unknown[]): Promise<unknown>
  }
  return { dir, home, engine, internals, replace: (id: string) => { current = grant(id) } }
}

function session(dir: string, id: string, cwd: string): string {
  mkdirSync(join(dir, 'sessions'), { recursive: true })
  const file = join(dir, 'sessions', `2026-10-27T00-00-00-000Z_${id}.jsonl`)
  writeFileSync(file, `${JSON.stringify({ type: 'session', id, cwd })}\n`)
  return file
}

/** Holds the old processes' cleanup until `release`. */
function heldCleanup(internals: ReturnType<typeof fixture>['internals']) {
  let release!: () => void
  const old = { closed: new Promise<void>((resolve) => (release = resolve)) }
  internals.closing.add(old)
  return () => {
    release()
    internals.closing.delete(old)
  }
}

describe('credential retirement against starts and forks', () => {
  it('keeps the auth.json a start of the new credential writes while old processes still close', async () => {
    const s = fixture()
    const release = heldCleanup(s.internals)
    const retiring = s.engine.retireCredentials()
    s.replace('B')
    vi.spyOn(s.internals.bridge, 'start').mockResolvedValue(undefined)
    vi.spyOn(s.internals.bridge, 'register').mockReturnValue({ address: {}, close: () => {} })
    // The start waits for the retirement, then writes B's credential (and fails at the launch seam).
    const start = s.internals.start({ model: 'm', thinking: 'off', threadId: 'new', cancelled: false })
    release()
    await retiring
    await expect(start).rejects.toThrow('must not spawn')
    expect(JSON.parse(readFileSync(join(s.home, 'auth.json'), 'utf8')).openrouter.access).toBe('fake-B')
  })

  it('keeps a fork made while old processes still close, with its session', async () => {
    const s = fixture()
    const file = join(s.dir, 'threads.json')
    session(s.dir, 'parent', s.dir)
    const branchFile = session(s.dir, 'branch', s.dir)
    writeFileSync(file, JSON.stringify({ source: { sessionId: 'parent', turnLeaves: { sourceTurn: 'leaf' } } }))
    const release = heldCleanup(s.internals)
    const retiring = s.engine.retireCredentials()
    vi.spyOn(s.internals, 'start').mockResolvedValue(undefined)
    vi.spyOn(s.internals, 'send').mockImplementation(async (_thread, command) => (command.type === 'get_entries' ? { entries: [] } : command.type === 'clone' ? { cancelled: false } : { sessionId: 'branch' }))
    const forking = s.engine.forkSession({ provider: 'openrouter', sessionId: 'parent', nativeTurnId: 'sourceTurn', model: 'm' }, 1, { threadId: 'fork' })
    release()
    await retiring
    expect((await forking)?.sessionId).toBe('branch')
    expect(JSON.parse(readFileSync(file, 'utf8')).fork).toMatchObject({ sessionId: 'branch', pendingFork: true })
    expect(existsSync(branchFile)).toBe(true)
    // The fork's first turn resumes the branch, not an empty session.
    const processFor = vi.spyOn(s.internals, 'processFor').mockResolvedValue({ thread: {}, resumed: true })
    vi.spyOn(s.internals, 'runTurn').mockResolvedValue({ text: 'with parent context', aborted: false })
    const input = { threadId: 'fork', instanceId: 'pi:openrouter', llmProvider: 'openrouter', model: 'm', mode: 'agent', prompt: 'Continue', messages: [], priorHistory: '', cwd: s.dir, signal: new AbortController().signal }
    await expect(s.engine.startTurn(input as never, { providerRef: () => {} } as never, {} as never, {} as never)).resolves.toMatchObject({ text: 'with parent context' })
    expect(processFor.mock.calls[0]?.[2]).toBe('branch')
  })
})

describe('what a credential change retires', () => {
  function runtimeWith(subjects: Array<string | undefined>, signIn = vi.fn(async () => ({ success: true }))) {
    const dir = scratch()
    const home = join(dir, 'home')
    mkdirSync(home)
    let index = 0
    const identity = () => subjects[Math.min(index++, subjects.length - 1)]
    const context = { instanceId: 'pi:openrouter', builtIn: true, config: { home: 'default', engine: 'rpc' }, env: { home, env: {} }, profileHome: dir, installationHome: dir, stateDir: dir, questions: {}, findBinary: () => undefined, changed: () => {} } as unknown as DriverContext
    const runtime = createRpcRuntime(context, 'openrouter', 'OpenRouter', () => ({ logout: async () => {}, runOAuthLogin: signIn, runApiKeyLogin: signIn }) as never, { runtime: unused, catalog: unused, identity })
    cleanups.push(() => runtime.stop())
    const retire = vi.spyOn(runtime.adapter as unknown as { retireCredentials(): Promise<void> }, 'retireCredentials').mockResolvedValue(undefined)
    const idle = vi.spyOn(runtime.adapter as unknown as { releaseIdle(): void }, 'releaseIdle')
    return { runtime, retire, idle, dir }
  }

  it('retires every process for an OAuth sign-out or another account', async () => {
    const out = runtimeWith(['oauth:a', undefined])
    await out.runtime.signOut!()
    expect(out.retire).toHaveBeenCalledTimes(1)
    const other = runtimeWith(['oauth:a', 'oauth:b'])
    await other.runtime.signIn!({} as never, other.dir, 'oauth')
    expect(other.retire).toHaveBeenCalledTimes(1)
  })
})

describe('a verified ambient sign-in', () => {
  it('names the environment’s account, not the stored marker, and hands Pi no key', () => {
    const marker = { type: 'api_key', key: '<authenticated>' }
    const one = piCredentialSubject('amazon-bedrock', marker, { AWS_PROFILE: 'one' })
    expect(one).toMatch(/^ambient:/)
    expect(piCredentialSubject('amazon-bedrock', marker, { AWS_PROFILE: 'two' })).not.toBe(one)
    const auth = { has: () => true, storedApiKey: () => '<authenticated>', models: { getModels: () => [] }, credentials: { get: () => marker } } as unknown as PiProfileAuth
    expect(piRpcProfileOptions({ auth: () => auth, runtime: piRuntimePaths(process.platform === 'win32' ? 'C:\\mousse' : '/mousse') })!.apiKey!('amazon-bedrock')).toBeUndefined()
  })
})

describe('review round 3', () => {
  const turnInput = (threadId: string, priorHistory = '', cwd?: string) => ({ runId: 'r', attemptId: 'a', threadId, instanceId: 'pi:openrouter', llmProvider: 'openrouter', model: 'm', mode: 'agent', prompt: 'hello', messages: [], priorHistory, ...(cwd ? { cwd } : {}), signal: new AbortController().signal }) as never

  it('retires an OAuth turn when a turn’s identity read sees the change before the notification', async () => {
    const dir = scratch()
    const home = join(dir, 'home')
    mkdirSync(home)
    let subject = 'oauth:account-A'
    const context = { instanceId: 'pi:openrouter', builtIn: true, config: { home: 'default', engine: 'rpc' }, env: { home, env: {} }, profileHome: dir, installationHome: dir, stateDir: dir, questions: {}, findBinary: () => undefined, changed: () => {} } as unknown as DriverContext
    const runtime = createRpcRuntime(context, 'openrouter', 'OpenRouter', () => ({}) as never, { runtime: unused, catalog: unused, identity: () => subject, oauth: { credential: async () => undefined, refresh: async () => undefined } })
    cleanups.push(() => runtime.stop())
    const engine = runtime.adapter as unknown as { threads: Map<string, { cancelled?: boolean }> }
    await runtime.identity!(new AbortController().signal)
    const old = { threadId: 'old', turn: {}, cancelled: false }
    engine.threads.set('old', old)
    writePiAuth(home, 'openrouter', { type: 'oauth', access: 'fake-account-A', refresh: 'fake-handle', expires: Date.now() + 3_600_000 })
    // `providers.setApiKey` wrote the key and awaits a model refresh; a bind reads the identity meanwhile.
    subject = 'apikey:account-B'
    await runtime.identity!(new AbortController().signal)
    await runtime.credentialsChanged!()
    await vi.waitFor(() => expect(existsSync(join(home, 'auth.json'))).toBe(false))
    expect(old.cancelled).toBe(true)
    expect(engine.threads.has('old')).toBe(false)
  })

  it('lets a start that comes during a retirement wait for it instead of being killed by it', async () => {
    const s = fixture()
    vi.spyOn(s.internals.bridge, 'start').mockResolvedValue(undefined)
    vi.spyOn(s.internals.bridge, 'register').mockReturnValue({ address: {}, close: () => {} })
    const release = heldCleanup(s.internals)
    const retiring = s.engine.retireCredentials()
    const start = s.engine.startTurn(turnInput('new'), { providerRef: () => {} } as never, {} as never, {} as never)
    const outcome = start.then(() => 'resolved', (error: Error) => error.message)
    await Promise.resolve()
    release()
    await retiring
    // It reached the launch (the test seam throws there), not "is stopping".
    expect(await outcome).toContain('must not spawn')
  })

  it('drops a fork branch when the orchestrator hands the history over in the prompt', async () => {
    const s = fixture()
    session(s.dir, 'stale-branch', s.dir)
    writeFileSync(join(s.dir, 'threads.json'), JSON.stringify({ fork: { sessionId: 'stale-branch', headEntryId: null, pendingFork: true } }))
    const processFor = vi.spyOn(s.internals, 'processFor').mockResolvedValue({ thread: {}, resumed: false })
    vi.spyOn(s.internals, 'runTurn').mockResolvedValue({ text: 'handed over', aborted: false })
    // The re-fork did not happen, so the fork's plan is portable: the parent's history is in the prompt.
    await s.engine.startTurn({ ...(turnInput('fork', 'user: Continue', s.dir) as object), historyHandedOver: true } as never, { providerRef: () => {} } as never, {} as never, {} as never)
    expect(processFor).toHaveBeenCalledTimes(1)
    expect(processFor.mock.calls[0]?.[2]).toBeUndefined()
    expect(JSON.parse(readFileSync(join(s.dir, 'threads.json'), 'utf8')).fork).toBeUndefined()
  })

  it('stops idle processes for a key change, and a started process is no longer “starting”', async () => {
    const s = fixture()
    vi.spyOn(s.internals, 'start').mockResolvedValue(undefined)
    const started = await s.internals.processFor(turnInput('t1', '', s.dir), s.dir, undefined, { threadId: 't1', cancelled: false }) as { thread: { starting?: unknown; warm?: unknown } }
    expect(started.thread.starting).toBeUndefined()
    // Idle in its warm period, and one running a turn.
    started.thread.warm = setTimeout(() => {}, 60_000)
    const busy = { threadId: 'busy', turn: {}, cancelled: false }
    s.internals.threads.set('busy', busy)
    s.engine.releaseIdle()
    expect(s.internals.threads.has('t1')).toBe(false)
    expect(s.internals.threads.get('busy')).toBe(busy)
    s.internals.threads.delete('busy')
  })

  it('runs a retirement after a failed one, and retires processes even when the thread list cannot be written', async () => {
    const s = fixture()
    const internals = s.internals as unknown as { retire(): Promise<void>; save(...args: unknown[]): void }
    const retire = vi.spyOn(internals, 'retire').mockRejectedValueOnce(new Error('first failed'))
    const first = s.engine.retireCredentials()
    const second = s.engine.retireCredentials()
    await expect(first).rejects.toThrow('first failed')
    await second
    expect(retire).toHaveBeenCalledTimes(2)
    retire.mockRestore()
    writeFileSync(join(s.dir, 'threads.json'), JSON.stringify({ fork: { sessionId: 'b', pendingFork: true } }))
    writePiAuth(s.home, 'openrouter', { type: 'oauth', access: 'fake-A', refresh: 'h', expires: Date.now() + 3_600_000 })
    const old = { threadId: 'old', turn: {}, cancelled: false }
    s.internals.threads.set('old', old)
    vi.spyOn(internals, 'save').mockImplementation(() => { throw new Error('disk full') })
    await s.engine.retireCredentials()
    expect(old.cancelled).toBe(true)
    expect(existsSync(join(s.home, 'auth.json'))).toBe(false)
  })
})

function createHashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

describe('a re-forked branch the thread moved past', () => {
  it('resumes a re-forked branch whatever the failed or stopped turns left, unless the history was handed over', async () => {
    const s = fixture()
    session(s.dir, 'parent', s.dir)
    writeFileSync(join(s.dir, 'threads.json'), JSON.stringify({ source: { sessionId: 'parent', turnLeaves: { sourceTurn: 'leaf' } } }))
    vi.spyOn(s.internals, 'start').mockResolvedValue(undefined)
    let branches = 0
    vi.spyOn(s.internals, 'send').mockImplementation(async (_thread, command) => {
      if (command.type === 'get_entries') return { entries: [] }
      if (command.type === 'clone') return { cancelled: false }
      const id = `branch-${++branches}`
      session(s.dir, id, s.dir)
      return { sessionId: id }
    })
    const processFor = vi.spyOn(s.internals, 'processFor').mockResolvedValue({ thread: {}, resumed: true })
    vi.spyOn(s.internals, 'runTurn').mockResolvedValue({ text: 'ok', aborted: false })
    const ref = { provider: 'openrouter', sessionId: 'parent', nativeTurnId: 'sourceTurn', model: 'm' }
    const history = (roles: string[]) => JSON.stringify({ messages: roles.map((role) => ({ role, content: role })) })
    const run = (priorHistory: string, historyHandedOver = false) => s.engine.startTurn({ threadId: 'fork', instanceId: 'pi:openrouter', llmProvider: 'openrouter', model: 'm', mode: 'agent', prompt: 'Continue', messages: [], priorHistory, cwd: s.dir, signal: new AbortController().signal, ...(historyHandedOver ? { historyHandedOver } : {}) } as never, { providerRef: () => {} } as never, {} as never, {} as never)
    // The resend after a failed first turn: its message.
    await s.engine.forkSession(ref, 1, { threadId: 'fork' })
    await run(history(['user']))
    expect(processFor.mock.calls.at(-1)?.[2]).toBe('branch-1')
    // The resend after a stopped first turn: its message and the partial reply.
    await s.engine.forkSession(ref, 1, { threadId: 'fork' })
    await run(history(['user', 'assistant']))
    expect(processFor.mock.calls.at(-1)?.[2]).toBe('branch-2')
    // The history handed over in the prompt (a switch back, or a portable fork plan): dropped.
    await s.engine.forkSession(ref, 1, { threadId: 'fork' })
    await run(history(['user', 'assistant', 'user']), true)
    expect(processFor.mock.calls.at(-1)?.[2]).toBeUndefined()
    expect(JSON.parse(readFileSync(join(s.dir, 'threads.json'), 'utf8')).fork?.sessionId).not.toBe('branch-3')
  })
})

describe('a fork whose handoff planning fails after its branch was made', () => {
  async function setup() {
    const s = fixture()
    const priorHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = s.dir
    cleanups.push(() => {
      if (priorHome === undefined) delete process.env.MOUSSE_HOME
      else process.env.MOUSSE_HOME = priorHome
    })
    session(s.dir, 'parent', s.dir)
    writeFileSync(join(s.dir, 'threads.json'), JSON.stringify({ source: { sessionId: 'parent', turnLeaves: { sourceTurn: 'leaf' } } }))
    vi.spyOn(s.internals, 'start').mockResolvedValue(undefined)
    let branches = 0
    vi.spyOn(s.internals, 'send').mockImplementation(async (_thread, command) => {
      if (command.type === 'get_entries') return { entries: [] }
      if (command.type === 'clone') return { cancelled: false }
      const id = `branch-${++branches}`
      session(s.dir, id, s.dir)
      return { sessionId: id }
    })
    const resumed: unknown[] = []
    vi.spyOn(s.internals, 'processFor').mockImplementation(async (...args: unknown[]) => {
      resumed.push(args[2])
      return { thread: {}, resumed: true }
    })
    vi.spyOn(s.internals, 'runTurn').mockResolvedValue({ text: 'fork reply', aborted: false, providerRef: { provider: 'openai' } })
    const adapter = piAdapter(() => 'parent answer', { fork: 'native', historyInjection: 'prompt', containment: 'weak' }, 'parent')
    const base = adapter.startTurn.bind(adapter)
    let sourceId = ''
    const received: Array<{ handoffUnplanned?: boolean; priorHistory?: string }> = []
    adapter.startTurn = async (input, sink, ctl, host) => {
      if (input.threadId === sourceId) {
        const result = await base(input, sink, ctl, host)
        result.providerRef = { ...result.providerRef!, nativeTurnId: 'sourceTurn' }
        sink.providerRef(result.providerRef)
        return result
      }
      received.push(input)
      return s.engine.startTurn(input, sink, ctl, host)
    }
    const d = phase6Daemon(s.dir, [adapter])
    cleanups.push(() => d.stop())
    sourceId = d.store.createThread('Source').id
    d.orch.setThreadModelOverride(sourceId, PI)
    expect((await d.orch.send('Parent request', false, { threadId: sourceId, clientRequestId: 'parent' })).error).toBeUndefined()
    const fork = await d.engine.forkThread({ sourceThreadId: sourceId, clientRequestId: 'fork' })
    return { s, d, fork, adapter, resumed, received, branchCount: () => branches }
  }

  it('drops the untrusted branch and hands over inherited history when transfer planning fails, and fails with binding_stale if no history exists', async () => {
    const t = await setup()
    // A branch from an earlier attempt is pending; this turn's re-fork does not happen, and planning fails.
    writeFileSync(join(t.s.dir, 'threads.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(t.s.dir, 'threads.json'), 'utf8')), [t.fork.threadId]: { sessionId: 'old-branch', headEntryId: 'x', pendingFork: true } }))
    session(t.s.dir, 'old-branch', t.s.dir)
    t.adapter.forkSession = async () => null
    vi.spyOn(t.d.engine, 'claimPendingTransfers').mockImplementation(() => { throw new Error('handoff planner unavailable') })
    const result = await t.d.orch.send('Continue', false, { threadId: t.fork.threadId, clientRequestId: 'try-1' })
    expect(t.received[0]?.handoffUnplanned).toBe(true)
    expect(t.received[0]?.priorHistory).toContain('Parent request')
    expect(result.error).toBeUndefined()
    // The untrusted pending branch was dropped, never resumed.
    expect(t.resumed).toEqual([undefined])

    // When a pending fork genuinely has no priorHistory to hand over, Pi refuses with binding_stale.
    writeFileSync(join(t.s.dir, 'threads.json'), JSON.stringify({ emptyFork: { sessionId: 'old-branch', headEntryId: 'x', pendingFork: true } }))
    t.resumed.length = 0
    await expect(t.s.engine.startTurn({
      runId: 'r', attemptId: 'a', threadId: 'emptyFork', instanceId: 'pi:openrouter', llmProvider: 'openrouter',
      model: 'm', mode: 'agent', prompt: 'Continue', messages: [], priorHistory: '', handoffUnplanned: true,
      cwd: t.s.dir, signal: new AbortController().signal
    } as never, { providerRef: () => {} } as never, {} as never, {} as never)).rejects.toMatchObject({ code: 'binding_stale' })
    expect(t.resumed).toEqual([])
  })
})
