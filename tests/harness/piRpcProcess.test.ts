import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentToolAccess } from '../../src/mms/agents/WorkspaceAccessPolicy'
import { ToolRegistry, type MousseTool } from '../../src/mms/run/mcp/appTools/registry'
import { AppToolTurns } from '../../src/mms/run/mcp/appTools/turns'
import { appTurn } from '../run/appToolsFixture'
import { isRetriesExhausted } from '../../src/shared/harness/types'
import { harness, script, setup as setupEngine, type SetupOptions } from './piRpcEngineFixture'

// The Pi RPC engine with the real pinned Pi child, Mousse's extension built from source and an
// OpenAI-compatible mock on 127.0.0.1. Fake key only; nothing leaves the machine.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const setup = (options: SetupOptions = {}) => setupEngine(cleanups, options)

describe('Pi RPC engine with the real Pi child', () => {
  it('runs a turn: the guarded request reaches the mock once, the reply and usage reach the sink', async () => {
    const { engine, recorder, commands, project } = await setup()
    recorder.respond(script([{ text: 'Hello from Pi' }]))
    const turn = harness(project)
    const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(result).toMatchObject({ text: 'Hello from Pi', aborted: false, usage: { input: 10, output: 5 } })
    expect(turn.committed).toEqual(['Hello from Pi'])
    expect(recorder.requests).toHaveLength(1)
    expect(recorder.requests[0].headers.authorization).toBe('Bearer fake-mock-key')
    expect(turn.events.filter((event) => event.kind === 'text').at(-1)).toMatchObject({ phase: 'complete', content: 'Hello from Pi' })
    // Mousse never sends Pi's `bash` command.
    expect(commands).not.toContain('bash')
  }, 60_000)

  it('a read-only child gets no write tool, and the gate refuses its read outside its workspace', async () => {
    const { engine, recorder, project } = await setup()
    recorder.respond(script([{ tool: { name: 'write', args: { path: 'denied.txt', content: 'x' } } }, { text: 'done' }]))
    // Read-only built-ins only; Pi has no `write` this turn.
    const reader = harness(project, { threadId: 'reader', child: { readOnly: true } })
    reader.host.tools.toolAccess = createAgentToolAccess({ version: 1, workspace: 'shared', access: 'read-only' }, project)
    expect((await engine.startTurn(reader.input, reader.sink, reader.ctl, reader.host)).text).toBe('done')
    expect(existsSync(join(project, 'denied.txt'))).toBe(false)

    // Its workspace capability checks paths at the gate.
    const outside = join(project, '..', 'outside.txt')
    writeFileSync(outside, 'secret')
    recorder.respond(script([{ tool: { name: 'read', args: { path: outside } } }, { text: 'refused' }]))
    const child = harness(project, { threadId: 'child', child: { readOnly: true } })
    child.host.tools.toolAccess = createAgentToolAccess({ version: 1, workspace: 'shared', access: 'read-only' }, project)
    expect((await engine.startTurn(child.input, child.sink, child.ctl, child.host)).text).toBe('refused')
    const completed = child.events.find((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(completed).toMatchObject({ summary: 'The tool returned an error.' })
    expect(String(completed?.response)).not.toContain('secret')
  }, 60_000)

  it('a read-only child calls the Mousse tools a read-only subagent may, and is refused bash, edit and a tool that changes something', async () => {
    const turns = new AppToolTurns()
    const ran: string[] = []
    const registry = new ToolRegistry({ activeRunId: () => 'r1', turns, readOnlyThread: () => true })
    const declare = (name: string, access: MousseTool['access'], kind: MousseTool['class']) =>
      ({ name, description: name, inputSchema: { type: 'object', properties: {} }, access, class: kind, handler: async () => (ran.push(name), { text: `${name} ran` }) }) as unknown as MousseTool
    const tools = [declare('thread_read', 'readsOthers', 'read'), declare('web_search', 'reads', 'read'), declare('schedule_create', 'managesOthers', 'mutation')]
    for (const tool of tools) registry.register(tool)
    // Pi is sent every tool here, the one that changes something included, so the registry is what refuses it.
    const { engine, recorder, project } = await setup({ mousseTools: () => tools.map(({ name, description, inputSchema, class: kind }) => ({ name, description, inputSchema, class: kind })) })
    turns.register(appTurn({ threadId: 't1', runId: 'r1', turnToken: 'tt', projectPath: project }))
    // The registry lists a read-only subagent only what it may call.
    expect(registry.listForTurn('t1', 'r1').map((tool) => tool.name)).toEqual(['thread_read', 'web_search'])
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const call = JSON.parse(body) as { id: string; params: { name: string; arguments: Record<string, unknown> } }
      const { clientRequestId, ...args } = call.params.arguments
      const outcome = await registry.call(call.params.name, args, {
        credential: { threadId: 't1', runId: 'r1', provider: 'pi', binding: 'per_call', current: () => true },
        toolCallId: `mcp:${String(clientRequestId)}`,
        signal: new AbortController().signal
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text: outcome.text }], isError: outcome.isError } }))
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())))
    writeFileSync(join(project, 'inside.txt'), 'before')
    recorder.respond(script([
      { tool: { name: 'thread_read', args: {} } },
      { tool: { name: 'web_search', args: {} } },
      { tool: { name: 'schedule_create', args: {} } },
      { tool: { name: 'bash', args: { command: 'echo made > made.txt' } } },
      { tool: { name: 'edit', args: { path: 'inside.txt', edits: [{ oldText: 'before', newText: 'after' }] } } },
      { text: 'done' }
    ]))
    const child = harness(project, { child: { readOnly: true } }, {
      bridge: { mcp: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, token: 'fake' }, turnToken: 'tt', sessionInstructions: '', turnPreamble: '', userMcp: 'proxy' }
    })
    child.host.tools.toolAccess = createAgentToolAccess({ version: 1, workspace: 'shared', access: 'read-only' }, project)
    expect((await engine.startTurn(child.input, child.sink, child.ctl, child.host)).text).toBe('done')
    const completed = child.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(completed.map((event) => event.summary)).toEqual([
      'The tool returned successfully.', 'The tool returned successfully.',
      'The tool returned an error.', 'The tool returned an error.', 'The tool returned an error.'
    ])
    expect(String(completed[2].response)).toMatch(/read-only subagent cannot call it/)
    // Only the two reads ran; nothing was made or changed.
    expect(ran).toEqual(['thread_read', 'web_search'])
    expect(existsSync(join(project, 'made.txt'))).toBe(false)
    expect(readFileSync(join(project, 'inside.txt'), 'utf8')).toBe('before')
  }, 90_000)

  it('a read-only child’s reads are checked on the path Pi opens: @, ~, file://, Git Bash and links cannot escape', async () => {
    const { engine, recorder, project, userHome } = await setup()
    const outside = join(project, '..', 'outside.txt')
    writeFileSync(outside, 'outside-secret')
    mkdirSync(join(userHome, '.aws'), { recursive: true })
    writeFileSync(join(userHome, '.aws', 'credentials'), 'aws-secret')
    writeFileSync(join(project, 'inside.txt'), 'inside-content')
    // A link inside the workspace that points outside it.
    symlinkSync(join(project, '..'), join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    const forms = [
      `@${outside}`,
      '~/.aws/credentials',
      pathToFileURL(outside).href,
      join('escape', 'outside.txt'),
      ...(process.platform === 'win32' ? [`/${outside[0].toLowerCase()}/${outside.slice(3).split('\\').join('/')}`] : []),
      join('..', 'outside.txt'),
      '@inside.txt'
    ]
    recorder.respond(script([...forms.map((path) => ({ tool: { name: 'read', args: { path } } })), { text: 'checked' }]))
    const child = harness(project, { threadId: 'child', child: { readOnly: true } })
    child.host.tools.toolAccess = createAgentToolAccess({ version: 1, workspace: 'shared', access: 'read-only' }, project)
    expect((await engine.startTurn(child.input, child.sink, child.ctl, child.host)).text).toBe('checked')
    const completed = child.events.filter((event) => event.kind === 'tool' && event.phase === 'complete')
    expect(completed).toHaveLength(forms.length)
    for (const [index, event] of completed.slice(0, -1).entries()) {
      expect(event.summary, forms[index]).toBe('The tool returned an error.')
      expect(String(event.response), forms[index]).not.toMatch(/secret/)
    }
    // Inside the workspace, Pi reads the path the gate checked (`@` resolved the way Pi resolves it).
    expect(completed.at(-1)).toMatchObject({ summary: 'The tool returned successfully.' })
    expect(String(completed.at(-1)?.response)).toContain('inside-content')
  }, 90_000)

  it('an allowed write runs once, and the thread’s next turn reuses the warm process', async () => {
    const { engine, recorder, project, spawned } = await setup()
    recorder.respond(script([{ tool: { name: 'write', args: { path: 'ok.txt', content: 'hi' } } }, { text: 'written' }, { text: 'again' }]))
    // Full access: the write runs without asking.
    const first = harness(project, { permissionMode: 'full' })
    expect((await engine.startTurn(first.input, first.sink, first.ctl, first.host)).text).toBe('written')
    expect(existsSync(join(project, 'ok.txt'))).toBe(true)
    const second = harness(project, { permissionMode: 'full', nativeHistory: 'user: Say hello\nassistant: written', runId: 'r2' })
    expect((await engine.startTurn(second.input, second.sink, second.ctl, second.host)).text).toBe('again')
    // The same process served both turns.
    expect(spawned).toHaveLength(1)
  }, 60_000)

  it('Pi’s own retry: a 503 then a reply shows the retry status; always 503 ends retriesExhausted', async () => {
    const retry = { enabled: true, maxRetries: 2, baseDelayMs: 10, provider: { maxRetries: 0 } }
    const { engine, recorder, project } = await setup({ retry })
    recorder.respond(script([{ status: 503 }, { text: 'recovered' }]))
    const turn = harness(project)
    expect((await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).text).toBe('recovered')
    expect(turn.events.filter((event) => event.kind === 'retry')).toEqual([{ kind: 'retry', attempt: 1 }])
    expect(recorder.requests).toHaveLength(2)

    recorder.respond(script([{ status: 503 }]))
    const before = recorder.requests.length
    const failing = harness(project, { runId: 'r2', threadId: 't2' })
    const error = await engine.startTurn(failing.input, failing.sink, failing.ctl, failing.host).catch((caught: unknown) => caught)
    expect(isRetriesExhausted(error), JSON.stringify({ error: String(error), details: (error as { details?: unknown }).details, events: failing.events.map((event) => event.kind) })).toBe(true)
    // One plus two retries, each one HTTP request (no SDK retry below the guard).
    expect(recorder.requests.length - before).toBe(3)
  }, 60_000)

  it('Stop ends the turn as aborted and sends no further request', async () => {
    const { engine, recorder, project } = await setup()
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const reply = script([{ text: 'late' }])
    recorder.respond((request, res) => void held.then(() => reply(request, res)))
    const turn = harness(project)
    const running = engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    await expect.poll(() => recorder.requests.length, { timeout: 30_000 }).toBe(1)
    turn.controller.abort()
    const result = await running
    release()
    expect(result.aborted).toBe(true)
    expect(recorder.requests).toHaveLength(1)
  }, 60_000)

  it('Stop while Pi is still in its prompt preflight: the stopped prompt never reaches the provider', async () => {
    let release!: () => void
    let held = false
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { engine, recorder, project, spawned } = await setup({ holdTurn: async () => { held = true; await gate } })
    recorder.respond(script([{ text: 'should never be asked' }]))
    const turn = harness(project)
    const pending = engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    // The extension's `before_agent_start` waits on `/pi/turn`: Pi has not answered the prompt yet.
    await expect.poll(() => held, { timeout: 30_000 }).toBe(true)
    turn.controller.abort()
    await expect(pending).resolves.toMatchObject({ aborted: true })
    release()
    await new Promise((done) => setTimeout(done, 2000))
    expect(recorder.requests).toHaveLength(0)
    expect(recorder.connections()).toBe(0)
    // The tree goes within the kill's own deadline (slower under load).
    await expect.poll(() => spawned.every((pid) => { try { process.kill(pid, 0); return false } catch { return true } }), { timeout: 10_000 }).toBe(true)
  }, 60_000)

  it('a provider registration that fails in the factory ends the start as protocol: no prompt, no request', async () => {
    const { engine, recorder, commands, project } = await setup({ testEnv: { MOUSSE_PI_TEST_FAIL_REGISTRATION: 'factory' } })
    recorder.respond(script([{ text: 'never' }]))
    const turn = harness(project)
    await expect(engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).rejects.toMatchObject({ code: 'protocol' })
    expect(commands).not.toContain('prompt')
    expect(recorder.connections()).toBe(0)
  }, 60_000)

  it('a re-registration on a new catalogue revision that fails kills the process: protocol, no request', async () => {
    const { engine, recorder, project, catalogRevision } = await setup({ testEnv: { MOUSSE_PI_TEST_FAIL_REGISTRATION: 'revision' } })
    recorder.respond(script([{ text: 'first' }, { text: 'never' }]))
    const first = harness(project)
    expect((await engine.startTurn(first.input, first.sink, first.ctl, first.host)).text).toBe('first')
    catalogRevision.value = 2
    const second = harness(project, { runId: 'r2', nativeHistory: 'user: Say hello\nassistant: first' })
    await expect(engine.startTurn(second.input, second.sink, second.ctl, second.host)).rejects.toMatchObject({ code: 'protocol' })
    expect(recorder.requests).toHaveLength(1)
  }, 60_000)

  it('refuses a child whose AWS SDK is not pinned to one attempt (protocol at ready, no prompt)', async () => {
    const { engine, recorder, commands, project } = await setup({
      adjustLaunch: (launch) => ({ ...launch, env: { ...launch.env, AWS_MAX_ATTEMPTS: '3' } })
    })
    const turn = harness(project)
    await expect(engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).rejects.toMatchObject({ code: 'protocol' })
    expect(commands).not.toContain('prompt')
    expect(recorder.connections()).toBe(0)
  }, 60_000)

  it('#368: a steer sent at the turn’s last step is taken once, never both read by Pi and run as the next turn', async () => {
    const { engine, recorder, commands, project } = await setup()
    recorder.respond(script([{ text: 'First answer.' }, { text: 'Second answer.' }, { text: 'Third answer.' }]))
    const turn = harness(project)
    // Pending when the last step ends: the engine sends it as Pi's native steer at that `turn_end`, and Pi has
    // already looked at its queue for the step after it (spike S3 item 11).
    let pending: Array<{ text: string; token: string }> = [{ text: 'late note', token: 'drain-1' }]
    const returned: string[] = []
    const accepted: string[] = []
    const order: string[] = []
    turn.ctl.drainSteerEntry = () => pending.shift()
    turn.ctl.returnSteer = (text) => {
      order.push(`returned:${commands.length}`)
      returned.push(text)
    }
    turn.sink.steerAccepted = (text) => void accepted.push(text)
    const first = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(first.aborted).toBe(false)
    // Exactly once: Pi read it in this turn, or it came back, after Pi's queue was emptied, before the turn settled.
    expect(accepted.length + returned.length).toBe(1)
    if (returned.length) {
      expect(commands.slice(commands.indexOf('steer'))).toContain('clear_queue')
      expect(commands.indexOf('clear_queue')).toBeGreaterThan(commands.indexOf('steer'))
      expect(Number(order[0].split(':')[1])).toBeGreaterThan(commands.indexOf('clear_queue'))
      // The orchestrator runs it as the next turn: the model reads it once, there.
      pending = []
      const next = harness(project, { prompt: 'late note' })
      expect((await engine.startTurn(next.input, next.sink, next.ctl, next.host)).aborted).toBe(false)
    }
    const reads = recorder.requests.map((request) => (JSON.parse(request.body) as { messages: Array<{ role: string; content: unknown }> }).messages.filter((message) => message.role === 'user' && JSON.stringify(message.content).includes('late note')).length)
    expect(reads.at(-1)).toBe(1)
  }, 90_000)

  it('stop() kills a warm process and settles only after it exited (the state dir can then be deleted)', async () => {
    const { engine, recorder, project, stateDir } = await setup()
    recorder.respond(script([{ text: 'warm' }]))
    const turn = harness(project)
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    expect(existsSync(join(stateDir, 'threads.json'))).toBe(true)
    await engine.stop()
    // Nothing holds files under the state dir any more (Windows locks open files).
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    expect(existsSync(stateDir)).toBe(false)
  }, 60_000)
})
