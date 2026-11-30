/**
 * Sign-in of a generic ACP agent (agent CLIs plan §3): the ACP 1.5 methods the agent advertises
 * (`agent`, and `terminal` in a fake pseudo-terminal), the client capabilities that let it offer
 * them, terminal methods only where a PTY runs, cancel kills the terminal, and a sign-in counts only
 * once a later `session/new` succeeds.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acpDriver } from '../../src/mms/harness/drivers/acp'
import type { DriverRuntime } from '../../src/mms/harness/driver'
import { instanceEnv } from '../../src/mms/harness/env'
import type { PtyProcess, PtySpawn } from '../../src/mms/harness/pty'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { LoginSession } from '../../src/mms/providers/LoginSession'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'
import type { ProviderLoginEvent } from '../../src/shared/providerAuth'

const dirs: string[] = []
const runtimes: DriverRuntime[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.stop()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface AgentOptions {
  authMethods: unknown[]
  /** `session/new` refuses until this is true. */
  signedIn: () => boolean
  onAuthenticate?: (methodId: string, client: { request: (method: string, params: unknown) => Promise<unknown> }) => Promise<void>
}

function setup(agentOptions: AgentOptions, pty?: { available: () => boolean; spawn?: PtySpawn }) {
  const stateDir = mkdtempSync(join(tmpdir(), 'mousse-acp-auth-'))
  dirs.push(stateDir)
  const initialized: unknown[] = []
  const agent = inProcessAgent((app) => {
    app
      .onRequest(methods.agent.initialize, (c) => {
        initialized.push(c.params)
        return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: agentOptions.authMethods as never }
      })
      .onRequest(methods.agent.authenticate, async (c) => {
        await agentOptions.onAuthenticate?.(c.params.methodId, c.client as never)
        return {}
      })
      .onRequest(methods.agent.session.new, () => {
        if (!agentOptions.signedIn()) throw RequestError.authRequired()
        return { sessionId: 'verify', configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm', options: [{ value: 'm', name: 'M' }] }] }
      })
  })
  const driver = acpDriver({ connect: (_context, request) => agent.connect(request), ...(pty ? { pty } : {}) })
  const config = driver.decodeConfig({ binaryPath: process.execPath, args: ['agent.js'] })
  const create = () => driver.create({
    instanceId: 'acp:fake',
    builtIn: false,
    config,
    env: instanceEnv({ instanceId: 'acp:fake', driver: 'acp', configRevision: 0, searchPath: [] }),
    profileHome: stateDir,
    installationHome: stateDir,
    stateDir,
    questions: new UserQuestionService(),
    findBinary: () => undefined,
    changed: vi.fn()
  })
  const runtime = create()
  runtimes.push(runtime)
  /** A runtime made again over the same state, as after a restart. */
  const recreate = () => {
    const next = create()
    runtimes.push(next)
    return next
  }
  const session = new LoginSession('op')
  const events: ProviderLoginEvent[] = []
  session.on('event', (event: ProviderLoginEvent) => events.push(event))
  return { runtime, recreate, session, events, agent, stateDir, initialized }
}

describe('ACP agent sign-in', () => {
  it('reads "not required" for an agent without methods, and "unknown" before its first check', async () => {
    const { runtime } = setup({ authMethods: [], signedIn: () => true })
    expect((await runtime.auth({ force: true })).state).toBe('unknown')
    await runtime.handshake!(new AbortController().signal)
    expect((await runtime.auth({ force: true })).state).toBe('not_required')
    expect(runtime.runtimeFacts?.()).toMatchObject({ source: 'handshake', authMethods: [] })
  })

  it('agent method: authenticates, forwards the link it sends, and counts only after session/new works', async () => {
    let signedIn = false
    const { runtime, session, events } = setup({
      authMethods: [{ id: 'browser', name: 'Sign in with your account' }],
      signedIn: () => signedIn,
      onAuthenticate: async (_id, client) => {
        await client.request('elicitation/create', { mode: 'url', elicitationId: 'e1', url: 'https://example.test/device?code=1', message: 'Open', sessionId: 'x' })
        signedIn = true
      }
    })
    await runtime.handshake!(new AbortController().signal)
    expect(await runtime.signIn!(session, process.cwd())).toEqual({ success: true, sessionId: 'op' })
    expect(events).toContainEqual(expect.objectContaining({ type: 'auth_url', url: 'https://example.test/device?code=1' }))
    expect(await runtime.auth({ force: true })).toMatchObject({ state: 'signed_in', methodLabel: 'Sign in with your account' })
    expect(runtime.models().map((model) => model.id)).toEqual(['default', 'm'])
  })

  it('agent method: a sign-in the verification refuses is a failure', async () => {
    const { runtime, session } = setup({ authMethods: [{ id: 'browser', name: 'Browser' }], signedIn: () => false })
    const result = await runtime.signIn!(session, process.cwd())
    expect(result.success).toBe(false)
    expect((await runtime.auth({ force: true })).state).not.toBe('signed_in')
  })

  it.each([true, false])('advertises URL and form elicitation, and terminal sign-in only where a PTY runs (PTY: %s)', async (ptyRuns) => {
    const { runtime, initialized } = setup({ authMethods: [], signedIn: () => true }, { available: () => ptyRuns })
    await runtime.handshake!(new AbortController().signal)
    expect(initialized[0]).toMatchObject({ clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: ptyRuns }, elicitation: { url: {}, form: {} } } })
  })

  it('drops methods that are not ACP (env_var drafts) and keeps no account subject', async () => {
    const { runtime, session } = setup({
      authMethods: [{ id: 'key', name: 'API key', type: 'env_var', vars: [{ name: 'FAKE_API_KEY' }] }, { id: 'browser', name: 'Browser' }],
      signedIn: () => true
    })
    await runtime.handshake!(new AbortController().signal)
    expect(runtime.runtimeFacts?.()?.authMethods).toEqual([{ id: 'browser', name: 'Browser', type: 'agent' }])
    expect(await runtime.signIn!(session, process.cwd())).toEqual({ success: true, sessionId: 'op' })
    const reading = await runtime.auth({ force: true })
    expect(reading).toMatchObject({ state: 'signed_in', methodLabel: 'Browser', ownedByMousse: true })
    expect(reading.subject).toBeUndefined()
    expect(await runtime.identity!(new AbortController().signal)).toBeUndefined()
  })

  it('terminal method: runs the command in a PTY, shows its device code, and succeeds on exit 0', async () => {
    let exit: ((code: number) => void) | undefined
    let output: ((data: string) => void) | undefined
    const spawned: string[][] = []
    const spawn: PtySpawn = (command, args) => {
      spawned.push([command, ...args])
      const terminal: PtyProcess = {
        pid: 0,
        onData: (listener) => { output = listener; return { dispose: () => {} } },
        onExit: (listener) => { exit = (code) => listener({ exitCode: code }); return { dispose: () => {} } },
        kill: () => {}
      }
      return terminal
    }
    const { runtime, session, events } = setup({ authMethods: [{ id: 'login', name: 'Terminal sign-in', type: 'terminal', args: ['login', '--device'] }], signedIn: () => true }, { available: () => true, spawn })
    const result = runtime.signIn!(session, process.cwd())
    await vi.waitFor(() => expect(output).toBeDefined())
    output!('\x1b[1mOpen https://accounts.example.test/device and enter code ABCD-EFGH\x1b[0m\r\n')
    exit!(0)
    expect(await result).toEqual({ success: true, sessionId: 'op' })
    expect(spawned[0]).toEqual([process.execPath, 'agent.js', 'login', '--device'])
    expect(events).toContainEqual(expect.objectContaining({ type: 'device_code', userCode: 'ABCD-EFGH', verificationUri: 'https://accounts.example.test/device' }))
  })

  it('after a restart, asks the agent again before signing in, so a terminal method keeps its arguments', async () => {
    let exit: ((code: number) => void) | undefined
    const spawned: string[][] = []
    const spawn: PtySpawn = (command, args) => {
      spawned.push([command, ...args])
      return { pid: 0, onData: () => ({ dispose: () => {} }), onExit: (listener) => { exit = (code) => listener({ exitCode: code }); return { dispose: () => {} } }, kill: () => {} }
    }
    const methodsSent = [{ id: 'login', name: 'Terminal sign-in', type: 'terminal', args: ['login', '--device'], env: { AGENT_LOGIN_MODE: 'device' } }]
    const { runtime, recreate, session, initialized } = setup({ authMethods: methodsSent, signedIn: () => true }, { available: () => true, spawn })
    await runtime.handshake!(new AbortController().signal)
    runtime.stop()
    const restarted = recreate()
    // Status still names the method from what was stored, before any new check.
    expect((await restarted.auth({ force: true })).methodLabel).toBe('Terminal sign-in')
    const result = restarted.signIn!(session, process.cwd())
    await vi.waitFor(() => expect(exit).toBeDefined())
    exit!(0)
    expect(await result).toEqual({ success: true, sessionId: 'op' })
    expect(initialized).toHaveLength(3) // first check, the check before sign-in, the verification
    expect(spawned).toEqual([[process.execPath, 'agent.js', 'login', '--device']])
  })

  it('terminal method: cancelling kills the terminal and never counts a late success', async () => {
    let exit: ((code: number) => void) | undefined
    const kill = vi.fn()
    const spawn: PtySpawn = () => ({
      pid: 0,
      onData: () => ({ dispose: () => {} }),
      onExit: (listener) => { exit = (code) => listener({ exitCode: code }); return { dispose: () => {} } },
      kill
    })
    const { runtime, session } = setup({ authMethods: [{ id: 'login', name: 'Terminal', type: 'terminal' }], signedIn: () => true }, { available: () => true, spawn })
    const result = runtime.signIn!(session, process.cwd())
    await vi.waitFor(() => expect(exit).toBeDefined())
    session.respond({ sessionId: 'op', kind: 'cancel' })
    exit!(0)
    expect(await result).toEqual({ success: false, sessionId: 'op', error: 'Login cancelled' })
    expect(kill).toHaveBeenCalled()
    expect((await runtime.auth({ force: true })).state).not.toBe('signed_in')
  })

  it('offers no terminal method where no PTY runs, and asks which of the rest to use', async () => {
    const { runtime, session, events } = setup({
      authMethods: [
        { id: 'login', name: 'Terminal', type: 'terminal' },
        { id: 'browser', name: 'Browser' },
        { id: 'device', name: 'Device code', type: 'agent' }
      ],
      signedIn: () => true
    }, { available: () => false })
    session.on('event', (event: ProviderLoginEvent) => {
      if (event.type === 'select') queueMicrotask(() => session.respond({ sessionId: 'op', kind: 'select', value: 'browser' }))
    })
    expect(await runtime.signIn!(session, process.cwd())).toEqual({ success: true, sessionId: 'op' })
    const select = events.find((event) => event.type === 'select') as Extract<ProviderLoginEvent, { type: 'select' }>
    expect(select.options.map((option) => option.id)).toEqual(['browser', 'device'])
  })

  describe('started from another computer', () => {
    const remoteSession = () => {
      const session = new LoginSession('op', { remote: true })
      const events: ProviderLoginEvent[] = []
      session.on('event', (event: ProviderLoginEvent) => events.push(event))
      return { session, events }
    }
    const terminal = () => {
      const state = { written: [] as string[], kills: 0, output: undefined as ((data: string) => void) | undefined, exit: undefined as ((code: number) => void) | undefined }
      const spawn: PtySpawn = () => ({
        pid: 0,
        onData: (listener) => { state.output = listener; return { dispose: () => {} } },
        onExit: (listener) => { state.exit = (code) => listener({ exitCode: code }); return { dispose: () => {} } },
        kill: () => { state.kills += 1; queueMicrotask(() => state.exit?.(1)) },
        write: (data: string) => void state.written.push(data)
      })
      return { state, spawn }
    }

    it('never hands out a link that returns to the computer the agent runs on, and says which sign-in to choose instead', async () => {
      const { spawn } = terminal()
      const { runtime } = setup({
        authMethods: [{ id: 'browser', name: 'Browser' }, { id: 'login', name: 'Terminal sign-in', type: 'terminal' }],
        signedIn: () => false,
        onAuthenticate: async (_id, client) => {
          await client.request('elicitation/create', { mode: 'url', elicitationId: 'e1', url: 'https://accounts.example/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A8085%2Fcallback&state=s', message: 'Open', sessionId: 'x' })
        }
      }, { available: () => true, spawn })
      const { session, events } = remoteSession()
      const result = await runtime.signIn!(session, process.cwd(), 'browser')
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/returns to the computer it runs on.*“Terminal sign-in”/) })
      expect(events.some((event) => event.type === 'auth_url')).toBe(false)
    })

    it("offers the agent's terminal sign-in first, shows its link, and types nothing into it, whatever is answered", async () => {
      const methods = [{ id: 'browser', name: 'Browser' }, { id: 'login', name: 'Terminal sign-in', type: 'terminal' }]
      const run = terminal()
      const { runtime } = setup({ authMethods: methods, signedIn: () => true }, { available: () => true, spawn: run.spawn })
      const { session, events } = remoteSession()
      session.on('event', (event: ProviderLoginEvent) => {
        if (event.type === 'select') queueMicrotask(() => session.respond({ sessionId: 'op', kind: 'select', value: 'login' }))
      })
      const result = runtime.signIn!(session, process.cwd())
      await vi.waitFor(() => expect(run.state.output).toBeDefined())
      expect((events.find((event) => event.type === 'select') as Extract<ProviderLoginEvent, { type: 'select' }>).options.map((option) => option.id)).toEqual(['login', 'browser'])
      run.state.output!('Open this link in a browser: https://agent.example/oauth?redirect_uri=https%3A%2F%2Fagent.example%2Fcode\r\nThen paste the code:\r\n')
      await vi.waitFor(() => expect(events.some((event) => event.type === 'auth_url')).toBe(true))
      expect(events.find((event) => event.type === 'auth_url')).toMatchObject({ usesCallbackServer: false })
      // No paste field is offered, and an answer sent anyway (control characters included) reaches no terminal.
      expect(events.some((event) => event.type === 'manual_code' || event.type === 'prompt')).toBe(false)
      for (const kind of ['manual_code', 'prompt'] as const) session.respond({ sessionId: 'op', kind, value: 'code\r\u0003rm -rf ~\n' })
      run.state.exit!(0)
      expect(await result).toEqual({ success: true, sessionId: 'op' })
      expect(run.state.written).toEqual([])
    })

    it.each([
      ['a sign-in link', 'Open https://accounts.example/auth?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcallback&state=s\r\n'],
      ['a device page', 'Open https://accounts.example/device?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2F and enter code ABCD-EFGH\r\n']
    ])("refuses the terminal sign-in's %s when it returns to this computer, before it is shown", async (_name, printed) => {
      const run = terminal()
      const { runtime } = setup({ authMethods: [{ id: 'login', name: 'Terminal sign-in', type: 'terminal' }], signedIn: () => true }, { available: () => true, spawn: run.spawn })
      const { session, events } = remoteSession()
      const refused = runtime.signIn!(session, process.cwd())
      await vi.waitFor(() => expect(run.state.output).toBeDefined())
      run.state.output!(printed)
      expect(await refused).toMatchObject({ success: false, error: expect.stringMatching(/returns to the computer it runs on.*Sign in on that computer/) })
      expect(run.state.kills).toBeGreaterThan(0)
      expect(events.some((event) => event.type === 'auth_url' || event.type === 'device_code')).toBe(false)
    })
  })
})
