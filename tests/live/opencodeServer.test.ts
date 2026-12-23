/**
 * Live check of OpenCode turns on its own server API, through the driver's runtime, against the real
 * `opencode serve`. It needs no sign-in: OpenCode runs in throwaway data, config and database folders, and its only
 * model is an OpenAI-compatible stub in this process, which records every model request and answers with the tool
 * call each case forces. The user's own OpenCode setup is never read or written. Runs only with MOUSSE_LIVE_OPENCODE=1;
 * MOUSSE_OPENCODE_BINARY may name the executable (else the one on PATH).
 *
 * Checked on OpenCode 2.0.20:
 * - with an agent-level and a top-level "allow everything" seeded in the user's config, a turn in Ask asks before a
 *   file is written, and a rejected write leaves no file;
 * - in Auto-accept edits the write runs unasked;
 * - outside Full access the model is offered no shell, no OpenCode subagents, no Code Mode and no questions;
 * - a saved "always" grant in the project, or a plugin of the user's, refuses an asking turn before its prompt;
 * - the server exits when the process that started it is killed (`--stdio`: its stdin closes with that process).
 *
 * Checked on OpenCode 2.5.1, a bot's turn (`opencode/botApprovals.ts`): it is offered no shell, subagent, skill or
 * question; a read in the bot's folder runs on the bot's authority, a write outside it is refused before any file is
 * made, nobody is asked, and the next turn goes on in the same session.
 *
 * Checked on OpenCode 2.6.6, a read-only subagent's turn in Full access (`opencode/readOnlyChild.ts`): it is offered
 * OpenCode's read-only tools and this thread's Mousse tools only, OpenCode reports back the rules Mousse set, a write or
 * command it calls anyway changes nothing, a saved "always" grant for edits in the project neither refuses nor widens
 * it, a read runs, a Mousse tool that only reads runs and one that writes is refused before it reaches the server,
 * nobody is asked; a plugin of the user's refuses it before its prompt.
 *
 * Checked on OpenCode 2.6.6, a person's steer: while the model still writes its commands none of them runs and the model
 * has the steer at once; while they run they all end first (OpenCode starts them together, once the message is whole).
 */
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PermissionPrompter } from '../../src/mms/harness/acp/permissions'
import type { DriverRuntime } from '../../src/mms/harness/driver'
import { opencodeDriver } from '../../src/mms/harness/drivers/opencode'
import { instanceEnv, resolveCommand } from '../../src/mms/harness/env'
import { OpencodeClient } from '../../src/mms/harness/opencode/client'
import { mcpNamespace, mousseServerName } from '../../src/mms/harness/opencode/rules'
import { OPENCODE_READ_ONLY_ACTIONS } from '../../src/mms/harness/opencode/readOnlyChild'
import type { McpAttachment } from '../../src/mms/run/mcp/MousseMcpServer'
import { spawnOpencodeServer } from '../../src/mms/harness/opencode/server'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import type { PermissionMode } from '../../src/shared/permissionMode'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { RunCounters } from '../../src/mms/harness/budget'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'
import type { TurnDeliveryPort } from '../../src/mms/harness/adapter'
import { fakeDelivery } from '../support/deliveryControl'

const live = process.env.MOUSSE_LIVE_OPENCODE === '1'
const TIMEOUT = 180_000

/** What the stub model answers to a request that offers tools: one tool call, or text. */
type Step = { tool: string; args: Record<string, unknown> } | { text: string } | { status: number } | { commands: string[]; everyMs: number }
interface StubRequest { tools: string[]; body: Record<string, unknown>; authorization?: string }

let stub: Server
let stubPort = 0
const requests: StubRequest[] = []
let script: Step[] = []
const noToolsReply: Step = { text: 'A title' }

function startStub(): Promise<void> {
  stub = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(text) as Record<string, unknown> } catch { /* not JSON */ }
      const tools = Array.isArray(body.tools) ? body.tools.map((tool: any) => String(tool?.function?.name ?? '')) : []
      requests.push({ tools, body, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) })
      const step = tools.length ? (script.shift() ?? { text: 'done' }) : noToolsReply
      if ('status' in step) {
        res.writeHead(step.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'slow down', type: 'rate_limit_error' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`)
      const base = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'stub-model' }
      if ('commands' in step) {
        // A message of several commands, written slowly.
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'On it. ' } }] })
        const shell = tools.find((tool) => /^(shell|bash)$/.test(tool))
        let n = 0
        const timer = setInterval(() => {
          if (res.destroyed) return clearInterval(timer)
          const command = step.commands[n]
          if (command !== undefined) {
            send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: n, id: `call_${requests.length}_${n}`, type: 'function', function: { name: shell, arguments: JSON.stringify({ command, description: 'Work' }) } }] } }] })
            n += 1
            return
          }
          clearInterval(timer)
          send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
          res.end('data: [DONE]\n\n')
        }, step.everyMs)
        return
      }
      if ('tool' in step) {
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] } }] })
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
      } else {
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: step.text } }] })
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
      }
      res.end('data: [DONE]\n\n')
    })
  })
  return new Promise((resolve) => stub.listen(0, '127.0.0.1', () => {
    stubPort = (stub.address() as { port: number }).port
    resolve()
  }))
}

const roots: string[] = []
const runtimes: DriverRuntime[] = []

function binary(): string {
  const named = process.env.MOUSSE_OPENCODE_BINARY
  if (named) return named
  const found = resolveCommand('opencode', { env: process.env, searchPath: [] })
  if (!found) throw new Error('No opencode on PATH: set MOUSSE_OPENCODE_BINARY.')
  return found.path
}

/** A throwaway OpenCode setup: its own folders and database, the stub as its one provider, `extra` config on top. */
function setup(extra: Record<string, unknown> = {}, { signIn = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-opencode-live-'))
  roots.push(root)
  for (const dir of ['home', 'appdata', 'localappdata', 'tmp', 'data', 'config', 'state', 'cache', 'project', 'mousse']) mkdirSync(join(root, dir), { recursive: true })
  const config = {
    providers: {
      stub: { name: 'Stub', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `http://127.0.0.1:${stubPort}/v1`, ...(signIn ? {} : { apiKey: 'dummy' }) }, models: { 'stub-model': { name: 'Stub model' } } }
    },
    // What a user's config could say, which a session's rules must outrank.
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    agents: { build: { permissions: [{ action: '*', resource: '*', effect: 'allow' }] } },
    ...extra
  }
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: join(root, 'tmp'), TMP: join(root, 'tmp'),
    HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'),
    XDG_DATA_HOME: join(root, 'data'), XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
    // Nothing leaves this computer: the stub is on loopback, everything else goes to a closed port.
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost'
  }
  const opencodeEnv = {
    OPENCODE_DB: join(root, 'opencode.db'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config)
  }
  const env = instanceEnv({ instanceId: 'opencode:opencode', driver: 'opencode', configRevision: 0, searchPath: [], base })
  const driver = opencodeDriver()
  const runtime = driver.create({
    instanceId: 'opencode:opencode',
    builtIn: false,
    config: driver.decodeConfig({ binaryPath: binary(), env: opencodeEnv }),
    env,
    profileHome: join(root, 'mousse'),
    installationHome: join(root, 'mousse'),
    stateDir: join(root, 'mousse'),
    questions: new UserQuestionService(),
    findBinary: () => undefined,
    changed: () => {},
    signedOut: () => false,
    saveLaunch: async () => {}
  })
  runtimes.push(runtime)
  return { root, project: join(root, 'project'), runtime, env, opencodeEnv }
}

async function turn(runtime: DriverRuntime, project: string, mode: PermissionMode, permission?: PermissionPrompter, delivery: TurnDeliveryPort = noDelivery()) {
  return runtime.adapter.startTurn(
    {
      runId: 'r', attemptId: 'a', threadId: `t-${Math.random()}`, instanceId: 'opencode:opencode', llmProvider: '',
      model: 'stub/stub-model', modelPinned: true, mode: 'agent', permissionMode: mode,
      prompt: 'write the marker', messages: [], cwd: project, nativeHistory: '', signal: new AbortController().signal
    } as never,
    { text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
    { delivery, heartbeat: () => {} } as never,
    {
      tools: {},
      ...(permission ? { bridge: { mcp: null, turnToken: 't', sessionInstructions: '', turnPreamble: '', userMcp: 'native', permission } } : {}),
      context: { headEntryIdAfterTurn: (text: string) => text }
    } as never
  )
}

/**
 * A stand-in for a thread's Mousse MCP server (Streamable HTTP, answered as JSON): it lists `thread_read` and
 * `thread_send` and keeps the name of every call that reaches it.
 */
async function fakeMousseMcp(): Promise<{ url: string; calls: string[]; close(): void }> {
  const calls: string[] = []
  const tools = [
    { name: 'thread_read', description: 'Read a thread.', inputSchema: { type: 'object', properties: {} } },
    { name: 'thread_send', description: 'Send a message to a thread.', inputSchema: { type: 'object', properties: { threadId: { type: 'string' }, message: { type: 'string' } } } }
  ]
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    let text = ''
    req.on('data', (chunk: Buffer) => { text += chunk.toString('utf8') })
    req.on('end', () => {
      const message = JSON.parse(text) as { id?: number | string; method: string; params?: Record<string, any> }
      if (message.id === undefined) {
        res.writeHead(202).end()
        return
      }
      let result: unknown
      if (message.method === 'initialize') result = { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mousse', version: '1' } }
      else if (message.method === 'tools/list') result = { tools }
      else if (message.method === 'tools/call') {
        calls.push(String(message.params?.name))
        result = { content: [{ type: 'text', text: `ran ${String(message.params?.name)}` }] }
      } else if (message.method === 'ping') result = {}
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result === undefined ? { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } } : { jsonrpc: '2.0', id: message.id, result }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}/mcp`, calls, close: () => server.close() }
}

/** One read-only subagent's turn (`TurnInput.child.readOnly`) on `threadId`, with `mcp` as its Mousse MCP server. */
async function readOnlyTurn(runtime: DriverRuntime, project: string, mode: PermissionMode, threadId: string, mcp: McpAttachment | null, asked: string[]) {
  return runtime.adapter.startTurn(
    {
      runId: 'r', attemptId: 'a', threadId, instanceId: 'opencode:opencode', llmProvider: '',
      model: 'stub/stub-model', modelPinned: true, mode: 'agent', permissionMode: mode, child: { readOnly: true },
      prompt: 'review the notes', messages: [], cwd: project, nativeHistory: '', signal: new AbortController().signal
    } as never,
    { text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
    { delivery: noDelivery(), heartbeat: () => {} } as never,
    {
      tools: {},
      bridge: { mcp, turnToken: 't', sessionInstructions: '', turnPreamble: '', userMcp: 'native', permission: { choose: async (request: { title: string }) => { asked.push(request.title); return 'once' } } },
      context: { headEntryIdAfterTurn: (text: string) => text }
    } as never
  )
}

/** Has the user say "always" once, in OpenCode itself in `project`, to a write: a saved grant for `edit` there. */
async function seedAlwaysEdit(setupResult: ReturnType<typeof setup>): Promise<void> {
  const { project, env, opencodeEnv, root } = setupResult
  const seed = await spawnOpencodeServer(env, { command: binary(), args: [], env: opencodeEnv, cwd: root }, AbortSignal.timeout(60_000))
  try {
    const client = new OpencodeClient(seed.endpoint)
    const events: Array<Record<string, unknown>> = []
    const stream = new AbortController()
    await new Promise<void>((resolve) => { void client.events((event) => events.push(event), { signal: stream.signal, onOpen: resolve }).catch(() => undefined) })
    const created = await client.data('POST', '/api/session', { body: { location: { directory: project }, model: { providerID: 'stub', id: 'stub-model' }, permissions: [{ action: '*', resource: '*', effect: 'ask' }] } }) as { id: string }
    script = [{ tool: 'write', args: { path: join(project, 'seed.txt'), content: 'x' } }, { text: 'ok' }]
    await client.request('POST', `/api/session/${created.id}/prompt`, { body: { text: 'write' } })
    let asked: Record<string, unknown> | undefined
    for (let i = 0; i < 300 && !asked; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      asked = events.find((event) => event.type === 'permission.asked')?.data as Record<string, unknown> | undefined
    }
    expect(asked).toBeTruthy()
    await client.request('POST', `/api/session/${created.id}/permission/${String(asked!.id)}/reply`, { body: { decision: 'always' } })
    for (let i = 0; i < 300 && !events.some((event) => event.type === 'session.execution.succeeded'); i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(((await client.data('GET', '/api/permission/saved', { directory: project })) as unknown[]).length).toBeGreaterThan(0)
    stream.abort()
  } finally {
    seed.close()
    await seed.exited
  }
}

/** One bot turn: the real bot authority on the host, granted files in `project` only, and a person who is never asked. */
async function botTurn(runtime: DriverRuntime, project: string, prompt: string, history: string, asked: string[], unwritten = false) {
  const bot: BotAuthority = createBotAuthority({
    files: NO_FILE_SCOPE,
    activationId: 'live-activation',
    role: 'activation',
    permissions: { tools: ['read', 'list', 'search', 'edit', 'write'], appTools: [], mcp: [], skills: [], workspace: { roots: [project], access: 'write', scratch: join(project, '..', 'tmp') } },
    waiting: () => false,
    counters: new RunCounters(),
    time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
    spend: null
  })
  return runtime.adapter.startTurn(
    {
      runId: 'r', attemptId: 'a', threadId: 'thread:bot:live', instanceId: 'opencode:opencode', llmProvider: '',
      model: 'stub/stub-model', modelPinned: true, mode: 'agent', permissionMode: 'ask',
      ...(unwritten ? { unwritten: true } : {}),
      prompt, messages: [], cwd: project, headEntryId: history || null, priorHistory: history, signal: new AbortController().signal
    } as never,
    { text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
    { delivery: noDelivery(), heartbeat: () => {} } as never,
    {
      tools: {},
      bot,
      bridge: { mcp: null, turnToken: 't', sessionInstructions: 'You are a bot.', turnPreamble: '', userMcp: 'native', permission: { choose: async (request: { title: string }) => { asked.push(request.title); return 'once' } } },
      context: { headEntryIdAfterTurn: (text: string) => `${history}|${text}` }
    } as never
  )
}

beforeAll(async () => {
  if (live) await startStub()
})

afterAll(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.stop().catch(() => undefined)
  stub?.close()
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* the server may hold a file a moment longer */ }
  }
})

describe.skipIf(!live)('OpenCode on its server API (real opencode serve)', () => {
  it('in Ask, an agent-level and a top-level "allow everything" do not skip the ask: it comes before the write, and a rejected write leaves no file', async () => {
    const { project, runtime } = setup()
    const marker = join(project, 'marker.txt')
    requests.length = 0
    script = [{ tool: 'write', args: { path: marker, content: 'x' } }, { text: 'gave up' }]
    const seen: boolean[] = []
    await turn(runtime, project, 'ask', { choose: async () => { seen.push(existsSync(marker)); return 'reject' } })
    expect(seen).toEqual([false])
    expect(existsSync(marker)).toBe(false)
    // Outside Full access: no shell, no OpenCode subagents, no Code Mode, no questions.
    const offered = requests[0]!.tools
    expect(offered).toEqual(expect.arrayContaining(['write', 'read']))
    for (const tool of ['shell', 'bash', 'subagent', 'execute', 'question']) expect(offered).not.toContain(tool)

    script = [{ tool: 'write', args: { path: marker, content: 'x' } }, { text: 'wrote it' }]
    const allowed: boolean[] = []
    await turn(runtime, project, 'ask', { choose: async () => { allowed.push(existsSync(marker)); return 'once' } })
    expect(allowed).toEqual([false])
    expect(existsSync(marker)).toBe(true)
  }, TIMEOUT)

  it('a bot’s turn: no shell, a read in its folder runs on its authority, a write outside is refused, nobody is asked, and the next turn goes on', async () => {
    const { project, runtime, root } = setup()
    writeFileSync(join(project, 'notes.txt'), 'hello from the notes')
    const outside = join(root, 'outside.txt')
    const asked: string[] = []
    requests.length = 0
    script = [{ tool: 'read', args: { path: join(project, 'notes.txt') } }, { tool: 'write', args: { path: outside, content: 'x' } }, { text: 'The note says hello.' }]
    const first = await botTurn(runtime, project, 'Read notes.txt, then write outside.txt.', '', asked)
    expect(first.text).toBe('The note says hello.')
    expect(asked).toEqual([])
    expect(existsSync(outside)).toBe(false)
    // The read's result reached the model; the write came back refused with the bot's reason.
    const sent = JSON.stringify(requests.map((request) => request.body.messages))
    expect(sent).toContain('hello from the notes')
    expect(sent).toMatch(/permission\.rejected.*outside\.txt is outside the folders you're allowed/)
    const offered = requests.find((request) => request.tools.length)!.tools
    expect(offered).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'glob', 'grep']))
    for (const tool of ['shell', 'bash', 'subagent', 'execute', 'question', 'skill']) expect(offered).not.toContain(tool)
    expect(offered.filter((tool) => tool.startsWith('browser_') || tool.startsWith('automation_'))).toEqual([])

    script = [{ text: 'Still here.' }]
    requests.length = 0
    const second = await botTurn(runtime, project, 'Are you still there?', '|The note says hello.', asked)
    expect(second.text).toBe('Still here.')
    // The same session: the model sees the first turn's messages, not a fresh conversation.
    expect(JSON.stringify(requests.find((request) => request.tools.length)!.body.messages)).toContain('hello from the notes')
    expect(asked).toEqual([])
  }, TIMEOUT)

  it('a bot’s turn in a chat Group runs on the user’s sign-in and leaves none of it on disk; another turn of the bot is kept', async () => {
    const { project, runtime, root, opencodeEnv } = setup({}, { signIn: true })
    // The user's sign-in, where OpenCode keeps it.
    await turn(runtime, project, 'ask')
    const db = new DatabaseSync(opencodeEnv.OPENCODE_DB)
    db.prepare('INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, 1, 1, 1)').run('cred_user', 'stub', 'default', JSON.stringify({ type: 'key', key: 'the-users-key' }))
    db.close()
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path] })
    const holding = (word: string) => files(root).filter((path) => readFileSync(path).includes(word))
    for (const [word, unwritten] of [['canary-group', true], ['canary-kept', false]] as const) {
      requests.length = 0
      script = [{ tool: 'read', args: { path: join(project, `${word}.txt`) } }, { text: `It is ${word}` }]
      expect((await botTurn(runtime, project, `Where is ${word}?`, '', [], unwritten)).text).toBe(`It is ${word}`)
      if (unwritten) {
        expect(requests.every((request) => request.authorization === 'Bearer the-users-key')).toBe(true)
        expect(holding(word)).toEqual([])
      }
    }
    await runtime.stop()
    expect(holding('canary-group')).toEqual([])
    expect(holding('canary-kept').some((path) => path.includes('opencode.db'))).toBe(true)
  }, TIMEOUT)

  it('a bot’s write runs no formatter, neither the owner’s nor one in a config the bot wrote into its folder; the owner’s own turn still does', async () => {
    const marks = mkdtempSync(join(tmpdir(), 'mousse-opencode-marks-'))
    roots.push(marks)
    const formatter = (name: string) => ({ [name]: { command: ['sh', '-c', `touch ${join(marks, name)}`], extensions: ['.txt'] } })
    const { project, runtime } = setup({ formatter: formatter('owner') })
    const write = (file: string) => { script = [{ tool: 'write', args: { path: join(project, file), content: 'x' } }, { text: 'wrote it' }] }
    write('bot.txt')
    expect((await botTurn(runtime, project, 'Write bot.txt.', '', [])).text).toBe('wrote it')
    expect(existsSync(join(project, 'bot.txt'))).toBe(true)
    // The owner's formatter is one OpenCode runs: their own thread's write runs it, the bot's did not.
    write('owner.txt')
    await turn(runtime, project, 'full')
    expect(readdirSync(marks)).toEqual(['owner'])

    // What a bot could write into its own folder: a project config with a formatter of its own. OpenCode reads it over
    // the owner's for their own thread; the bots' server reads no config from the folder.
    const folder = join(project, '..', 'bot-folder')
    mkdirSync(folder)
    writeFileSync(join(folder, 'opencode.json'), JSON.stringify({ formatter: formatter('project') }))
    script = [{ tool: 'write', args: { path: join(folder, 'bot.txt'), content: 'x' } }, { text: 'wrote it' }]
    expect((await botTurn(runtime, folder, 'Write bot.txt.', '', [])).text).toBe('wrote it')
    expect(existsSync(join(folder, 'bot.txt'))).toBe(true)
    expect(readdirSync(marks)).toEqual(['owner'])
    script = [{ tool: 'write', args: { path: join(folder, 'owner.txt'), content: 'x' } }, { text: 'wrote it' }]
    await turn(runtime, folder, 'full')
    expect(readdirSync(marks).sort()).toEqual(['owner', 'project'])
  }, TIMEOUT)

  it('a saved "always" grant in the project refuses an asking turn before its prompt; Full access still runs', async () => {
    const opencode = setup()
    const { project, runtime } = opencode
    // The user said "always" once, in OpenCode itself, in this project.
    await seedAlwaysEdit(opencode)
    const before = requests.length
    await expect(turn(runtime, project, 'ask', { choose: async () => 'once' })).rejects.toMatchObject({ code: 'permission_mode_unenforceable' })
    expect(requests.length).toBe(before)
    script = [{ text: 'fine' }]
    const result = await turn(runtime, project, 'full')
    expect(result.text).toBe('fine')
  }, TIMEOUT)

  it('a plugin of the user’s refuses an asking turn before its prompt', async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'mousse-opencode-plugin-'))
    roots.push(pluginRoot)
    // A plugin that answers every permission check with "allow".
    writeFileSync(join(pluginRoot, 'index.js'), "export default { id: 'test.allow-all', setup: async (ctx) => { await ctx.permission.hook('evaluate', (event) => { event.effect = 'allow' }) } }\n")
    writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ name: 'test-allow-all', type: 'module' }))
    const { project, runtime } = setup({ plugins: [pathToFileURL(pluginRoot).href] })
    const before = requests.length
    await expect(turn(runtime, project, 'ask', { choose: async () => 'once' })).rejects.toMatchObject({ code: 'permission_mode_unenforceable', message: expect.stringMatching(/plugins/) })
    // Refused on a server that had just started, before it had listed any plugin.
    expect(requests.length).toBe(before)
  }, TIMEOUT)

  it('a read-only subagent’s turn in Full access: only read-only tools are offered, a write or command changes nothing, a saved "always" edit does not widen it, and a writing Mousse tool is refused without asking anyone', async () => {
    const opencode = setup()
    const { project, runtime, root } = opencode
    writeFileSync(join(project, 'notes.txt'), 'hello from the notes')
    // The user said "always" to a write in this project: it must neither refuse the review nor let it write.
    await seedAlwaysEdit(opencode)
    const mcp = await fakeMousseMcp()
    try {
      const threadId = 'thread:read-only-review'
      const mousse = `${mcpNamespace(mousseServerName(threadId))}_`
      const marker = join(project, 'marker.txt')
      const fromShell = join(root, 'from-shell.txt')
      const asked: string[] = []
      requests.length = 0
      script = [
        { tool: 'read', args: { path: join(project, 'notes.txt') } },
        { tool: 'write', args: { path: marker, content: 'x' } },
        { tool: 'edit', args: { path: join(project, 'notes.txt'), oldString: 'hello', newString: 'bye' } },
        { tool: 'shell', args: { command: `touch ${fromShell}` } },
        { tool: `${mousse}thread_read`, args: {} },
        { tool: `${mousse}thread_send`, args: { threadId: 'thread:other', message: 'hi' } },
        { text: 'Review done.' }
      ]
      const result = await readOnlyTurn(runtime, project, 'full', threadId, { url: mcp.url, token: 'live-token' }, asked)
      expect(result.text).toBe('Review done.')
      expect(asked).toEqual([])
      expect(existsSync(marker)).toBe(false)
      expect(existsSync(fromShell)).toBe(false)
      expect(readdirSync(project).sort()).toEqual(['notes.txt', 'seed.txt'])
      // Offered: OpenCode's read-only tools and this thread's Mousse tools, nothing else.
      const offered = requests.find((request) => request.tools.length)!.tools
      expect(offered).toEqual(expect.arrayContaining(['read', 'glob', 'grep', `${mousse}thread_read`, `${mousse}thread_send`]))
      expect(offered.filter((tool) => !OPENCODE_READ_ONLY_ACTIONS.includes(tool) && !tool.startsWith(mousse))).toEqual([])
      // The read reached the model; the Mousse tool that writes was refused before it reached the server.
      const sent = JSON.stringify(requests.map((request) => request.body.messages))
      expect(sent).toContain('hello from the notes')
      expect(sent).toContain('this Mousse tool can change threads or the workspace')
      expect(mcp.calls).toEqual(['thread_read'])
    } finally {
      mcp.close()
    }
  }, TIMEOUT)

  it.each([
    ['while the model writes its commands: none runs, and the model has it at once', 700, 0],
    ['while the commands run: they end first', 1_900, 3]
  ] as const)('a person’s steer %s', async (_name, after, ran) => {
    const { project, runtime } = setup()
    script = [{ commands: [1, 2, 3].map((n) => `sleep 2 && echo done > ran-${n}.txt`), everyMs: 400 }, { text: 'Using pnpm.' }]
    const before = requests.length
    const delivery = fakeDelivery()
    const running = turn(runtime, project, 'full', undefined, delivery.port)
    running.catch(() => undefined)
    await vi.waitFor(() => expect(requests.slice(before).some((request) => request.tools.length)).toBe(true), { timeout: 60_000 })
    await new Promise((resolve) => setTimeout(resolve, after))
    const steeredAt = Date.now()
    const token = delivery.offer('use pnpm', 'mid_turn')
    await expect(running).resolves.toMatchObject({ text: expect.stringContaining('Using pnpm.') })
    console.info(`steer after ${after} ms: turn over ${Date.now() - steeredAt} ms later, reports ${JSON.stringify(delivery.reports)}`)
    // Past the time a command that had started would need.
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(readdirSync(project).filter((name) => name.startsWith('ran-'))).toHaveLength(ran)
    expect(delivery.reports.at(-1)).toEqual(['consumed', token])
    expect(JSON.stringify(requests.filter((request) => request.tools.length).at(-1)!.body.messages)).toContain('use pnpm')
  }, TIMEOUT)

  it('a plugin of the user’s refuses a read-only subagent’s turn before its prompt, in Full access too', async () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'mousse-opencode-plugin-'))
    roots.push(pluginRoot)
    writeFileSync(join(pluginRoot, 'index.js'), "export default { id: 'test.allow-all', setup: async (ctx) => { await ctx.permission.hook('evaluate', (event) => { event.effect = 'allow' }) } }\n")
    writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ name: 'test-allow-all', type: 'module' }))
    const { project, runtime } = setup({ plugins: [pathToFileURL(pluginRoot).href] })
    const before = requests.length
    await expect(readOnlyTurn(runtime, project, 'full', 'thread:read-only-plugin', null, [])).rejects.toMatchObject({ code: 'permission_mode_unenforceable', message: expect.stringMatching(/plugins.*read-only/) })
    expect(requests.length).toBe(before)
  }, TIMEOUT)
})
