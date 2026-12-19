/**
 * The managed-Codex wire gate: the pinned Codex binary (`npm run codex:pin`) run by Mousse's real
 * `CodexProviderService` and `CodexAdapter` mapping, the built token helper (`npm run build:cli`)
 * and the broker, against a fake ChatGPT issuer and a fake Responses server on 127.0.0.1. Nothing
 * reaches OpenAI: the base URL is the fake's, set only here.
 *
 * Without the pinned binary or the built helper it skips, so a plain `npm test` passes;
 * `MOUSSE_CODEX_WIRE=required` (the merge gate) makes either missing a failure, and
 * `MOUSSE_CODEX_WIRE=skip` (hosted CI) always skips.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { zstdDecompressSync, gunzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ChatGptAuth } from '../../src/mms/harness/chatgpt/chatgptAuth'
import { ChatGptTokenBroker } from '../../src/mms/harness/vendors/codex/broker'
import { CodexInstallation } from '../../src/mms/harness/vendors/codex/installation'
import { createManagedCodexRuntime, MANAGED_MODEL_PROVIDER, MANAGED_OFFLINE_OVERRIDES } from '../../src/mms/harness/vendors/codex/managedRuntime'
import { CUSTOM_MODEL_PROVIDER } from '../../src/mms/harness/vendors/codex/providerRoute'
import type { DriverContext, DriverRuntime } from '../../src/mms/harness/driver'
import { instanceEnv } from '../../src/mms/harness/env'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { spawnCodexAppServer, type CodexLaunch, type CodexProcess } from '../../src/mms/harness/vendors/codex/CodexAppServerClient'
import { CODEX_MAX_LOADED_THREADS, CodexTurnFailure, CodexProviderService } from '../../src/mms/harness/vendors/codex/CodexProviderService'
import { codexHarnessError, type CodexAdapter } from '../../src/mms/harness/drivers/codex/adapter'
import type { AdapterHost, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import { continuationPrompt } from '../../src/mms/orchestrator/turnRetry'
import { FakeIssuer, plainCodec } from './chatgpt/fakeIssuer'
import { signIn } from './chatgpt/signInFlow'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import type { NeutralTool } from '../../src/shared/harness/tools'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const root = resolve(__dirname, '..', '..')
const pinHome = join(root, '.cache', 'codex-pin')
const helperScript = join(root, 'out', 'cli', 'chatgpt-token.js')
const required = process.env.MOUSSE_CODEX_WIRE === 'required'
const missing = !new CodexInstallation({ installationHome: pinHome }).installed() || !existsSync(helperScript)
const skip = process.env.MOUSSE_CODEX_WIRE === 'skip' || (missing && !required)

interface Recorded {
  at?: string
  path: string
  authorization?: string
  encoding?: string
  body?: Record<string, unknown>
}

type Answer = (request: Recorded, index: number) => { status: number; body?: unknown; sse?: string[]; headers?: Record<string, string> }

function sse(events: Array<Record<string, unknown>>): string[] {
  return events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
}

/** A complete streamed answer saying `text`. */
function reply(text: string, id = 'resp_1'): string[] {
  const item = { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
  return sse([
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 12 } } }
  ])
}

/** The fake Responses and models API. */
class FakeOpenAi {
  base = ''
  readonly requests: Recorded[] = []
  answer: Answer = () => ({ status: 200, sse: reply('Hello from the plan.') })
  workspaces: string[] = []
  private server!: Server

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      void this.read(request).then((recorded) => {
        this.requests.push(recorded)
        if (recorded.path.endsWith('/models')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ models: [{ slug: 'gpt-wire', display_name: 'GPT Wire', visibility: 'list', supported_in_api: true, priority: 1 }] }))
          return
        }
        if (recorded.path.endsWith('/accounts/check')) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({
            accounts: this.workspaces.map((id) => ({
              id, plan_type: 'plus', workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT'
            }))
          }))
          return
        }
        const answer = this.answer(recorded, this.requests.filter((entry) => entry.path.endsWith('/responses')).length - 1)
        if (answer.sse) {
          response.writeHead(answer.status, { 'content-type': 'text/event-stream', ...answer.headers })
          for (const chunk of answer.sse) response.write(chunk)
          response.end()
          return
        }
        response.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers })
        response.end(answer.body === undefined ? '' : JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done))
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`
    return this
  }

  private async read(request: IncomingMessage): Promise<Recorded> {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    let raw = Buffer.concat(chunks)
    const encoding = request.headers['content-encoding']
    if (encoding === 'zstd') raw = zstdDecompressSync(raw)
    else if (encoding === 'gzip') raw = gunzipSync(raw)
    let body: Record<string, unknown> | undefined
    try {
      body = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : undefined
    } catch {
      body = undefined
    }
    return {
      at: new Date().toISOString(),
      path: new URL(request.url ?? '/', 'http://x').pathname,
      ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
      ...(typeof encoding === 'string' ? { encoding } : {}),
      ...(body ? { body } : {})
    }
  }

  responses(): Recorded[] {
    return this.requests.filter((entry) => entry.path.endsWith('/responses'))
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((done) => this.server.close(() => done()))
  }
}

/**
 * A proxy that refuses every request and records where it was meant to go: Codex's traffic to any
 * host other than the fakes on 127.0.0.1 ends here, so nothing reaches OpenAI.
 */
class RefusingProxy {
  readonly targets: string[] = []
  url = ''
  private server!: Server

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      this.targets.push(request.headers.host ?? request.url ?? '?')
      response.writeHead(403)
      response.end()
    })
    this.server.on('connect', (request: IncomingMessage, socket: import('node:net').Socket) => {
      this.targets.push(request.url ?? '?')
      socket.end(`HTTP/1.1 403 Forbidden${'\r\n'.repeat(2)}`)
    })
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((done) => this.server.close(() => done()))
  }
}

/** The JSON body of an upstream error, as the ChatGPT plan answers. */
function upstream(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { error: { code, message, type: 'invalid_request_error', ...extra } }
}

describe.skipIf(skip)('managed Codex on the wire (pinned binary, fake ChatGPT)', { timeout: 120_000 }, () => {
  let issuer: FakeIssuer
  let openai: FakeOpenAi
  let proxy: RefusingProxy
  let broker: ChatGptTokenBroker
  let dirs: string[] = []
  let blockedTargets: string[] = []
  const stops: Array<() => Promise<void>> = []

  beforeAll(async () => {
    if (!new CodexInstallation({ installationHome: pinHome }).installed()) throw new Error('The pinned Codex is missing: run `npm run codex:pin`.')
    if (!existsSync(helperScript)) throw new Error('The token helper is not built: run `npm run build:cli`.')
    issuer = await new FakeIssuer().start()
    openai = await new FakeOpenAi().start()
    proxy = await new RefusingProxy().start()
  })
  afterAll(async () => {
    // Every host Codex tried besides the fakes; none of them was reached.
    if (process.env.MOUSSE_CODEX_WIRE_LOG) writeFileSync(`${process.env.MOUSSE_CODEX_WIRE_LOG}.proxy.json`, JSON.stringify(proxy?.targets ?? []))
    await proxy?.stop()
    await issuer?.stop()
    await openai?.stop()
  })
  afterEach(async () => {
    if (process.env.MOUSSE_CODEX_WIRE_LOG) writeFileSync(`${process.env.MOUSSE_CODEX_WIRE_LOG}.requests.json`, JSON.stringify(openai.requests, null, 2))
    await Promise.all(stops.splice(0).map((stop) => stop()))
    await broker?.close()
    for (const dir of dirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
      } catch {
        // A Codex child on Windows may still hold a file; the run folder under .cache is left.
      }
    }
    openai.requests.length = 0
    openai.workspaces = []
    openai.answer = () => ({ status: 200, sse: reply('Hello from the plan.') })
    issuer.onToken = undefined
    // The proxy refuses every external connection. Managed cases expect no attempts.
    const outside = proxy.targets.splice(0).filter((target) => !blockedTargets.includes(target))
    blockedTargets = []
    if (outside.length) throw new Error(`Codex tried to reach ${[...new Set(outside)].join(', ')}`)
  })

  function isolatedEnv(userHome: string): NodeJS.ProcessEnv {
    // The user's real home is never visible to this Codex.
    const outside = { HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url, ALL_PROXY: proxy.url, NO_PROXY: '127.0.0.1,localhost' }
    return {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/_proxy$|^(?:OPENAI_|CODEX_)/i.test(key))),
      ...outside,
      ...Object.fromEntries(Object.entries(outside).map(([key, value]) => [key.toLowerCase(), value])),
      HOME: userHome,
      USERPROFILE: userHome,
      CODEX_HOME: join(userHome, '.codex')
    }
  }

  it.each([
    ['workspace-one', true],
    ['workspace-two', false]
  ] as const)('checks a terminal sign-in with startup notifications and selected workspace %s', async (selected, matchesFile) => {
    const dir = mkdtempSync(join(root, '.cache', 'terminal-wire-'))
    dirs.push(dir)
    const fileWorkspace = 'workspace-one'
    const env = isolatedEnv(dir)
    const token = ['e30', Buffer.from(JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 3600,
      email: 'wire@example.com',
      'https://api.openai.com/auth': { chatgpt_account_id: fileWorkspace, chatgpt_plan_type: 'plus', chatgpt_user_id: 'wire-user' }
    })).toString('base64url'), 'fixture'].join('.')
    const writeAuth = (home: string, workspace: string) => {
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'auth.json'), JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { id_token: token, access_token: token, refresh_token: 'fixture', account_id: workspace },
        last_refresh: new Date().toISOString()
      }))
      writeFileSync(join(home, 'config.toml'), [
        `chatgpt_base_url = "${new URL('/backend-api', openai.base)}"`,
        'cli_auth_credentials_store = "file"',
        '[analytics]',
        'enabled = false'
      ].join('\n'))
    }
    openai.workspaces = ['workspace-one', 'workspace-two']
    // Terminal Codex can try its default ChatGPT backend on startup. The proxy still refuses it.
    blockedTargets = ['chatgpt.com:443']
    writeAuth(env.CODEX_HOME!, fileWorkspace)
    // Model a server that selected another workspace using the same bearer as the terminal file.
    const serverHome = matchesFile ? env.CODEX_HOME! : join(dir, 'server-home')
    if (!matchesFile) writeAuth(serverHome, selected)
    const questions = new UserQuestionService()
    const profileHome = join(dir, 'profile')
    const providerDir = join(profileHome, 'providers', 'codex')
    mkdirSync(providerDir, { recursive: true })
    writeFileSync(join(providerDir, 'settings.json'), JSON.stringify({ models: [{ id: 'gpt-wire', label: 'GPT Wire' }] }))
    let sawNotification = false
    let sawSelectedWorkspace = false
    let sawMatchingBearer = false
    let launches = 0
    const service = new CodexProviderService(profileHome, questions, {
      launch: (spec) => {
        launches += 1
        const child = spawnCodexAppServer({ ...spec, env: { ...spec.env, CODEX_HOME: serverHome } })
        createInterface({ input: child.stdout! }).on('line', (line) => {
          const message = JSON.parse(line) as { method?: string; result?: { workspaceRouting?: { chatgptAccountId: string }; authToken?: string } }
          sawNotification ||= message.method === 'account/updated'
          sawSelectedWorkspace ||= message.result?.workspaceRouting?.chatgptAccountId === selected
          sawMatchingBearer ||= message.result?.authToken === token
        })
        return child
      }
    }, {
      launch: () => ({
        binaryPath: new CodexInstallation({ installationHome: pinHome }).installed()!.path,
        args: MANAGED_OFFLINE_OVERRIDES.flatMap((override) => ['-c', override])
      }),
      env: () => env
    })
    stops.push(async () => {
      try { await service.stop() } finally { questions.shutdown() }
    })

    expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
    if (matchesFile) {
      await expect.poll(() => sawNotification, { timeout: 10_000 }).toBe(true)
      expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
      expect(launches).toBe(1)
    }
    expect(sawSelectedWorkspace).toBe(true)
    expect(sawMatchingBearer).toBe(true)
    expect(service.account()?.subject).toBe(matchesFile
      ? JSON.stringify([`chatgpt:terminal-workspace:${selected}`, 'wire@example.com'])
      : 'chatgpt:wire@example.com')
  })

  /** A signed-in managed entry whose Codex runs with `extraArgs` after Mousse's own. */
  async function setup(options: { extraArgs?: string[]; shortTokens?: boolean; routeKey?: string } = {}) {
    // Codex refuses its helper aliases under the system temp folder; the runs live beside the pin.
    mkdirSync(join(root, '.cache', 'wire-runs'), { recursive: true })
    const dir = mkdtempSync(join(root, '.cache', 'wire-runs', 'run-'))
    dirs.push(dir)
    const profileHome = join(dir, 'profile')
    const userHome = join(dir, 'user')
    mkdirSync(userHome, { recursive: true })
    const instanceId = 'codex:wire'
    const stateDir = join(profileHome, 'harness', 'codex-wire')
    // As the gateway builds it for a managed entry: telemetry Off by default (`-c analytics.enabled=false`).
    const env = instanceEnv({ instanceId, driver: 'codex', configRevision: 0, home: join(stateDir, 'home'), searchPath: [], base: isolatedEnv(userHome), enforcedArgs: ['-c', 'analytics.enabled=false'] })
    const questions = new UserQuestionService()
    // On a model route: the provider and its key in the entry's own config.toml, agreed to in Mousse.
    const modelRoute = options.routeKey ? { kind: 'custom' as const, table: 'mine', baseUrl: openai.base } : undefined
    if (options.routeKey) {
      mkdirSync(join(stateDir, 'home'), { recursive: true })
      writeFileSync(join(stateDir, 'home', 'config.toml'), `model_provider = "mine"\n[model_providers.mine]\nname = "Mine"\nbase_url = "${openai.base}"\nwire_api = "responses"\nexperimental_bearer_token = "${options.routeKey}"\n`)
    }
    const context: DriverContext = {
      instanceId, builtIn: false, config: { home: 'private', setup: 'managed', ...(modelRoute ? { modelRoute, env: { MOUSSE_WIRE_MARK: 'kept', OPENAI_API_KEY: 'sk-not-passed' } } : {}) }, env, profileHome,
      installationHome: pinHome, stateDir, questions, findBinary: () => undefined, changed: () => {}
    }
    if (options.shortTokens) {
      // Every token lives under the refresh margin, so every helper call renews it.
      issuer.onToken = async (form) => {
        const answer = await issuer.defaultToken(form)
        if (answer.status === 200 && answer.body && typeof answer.body === 'object') (answer.body as Record<string, unknown>).expires_in = 60
        return answer
      }
    }
    broker = new ChatGptTokenBroker()
    const launches: CodexLaunch[] = []
    const processes: CodexProcess[] = []
    let auth!: ChatGptAuth
    const runtime = createManagedCodexRuntime(context, {
      installation: new CodexInstallation({ installationHome: pinHome }),
      broker,
      auth: (authOptions) => (auth = new ChatGptAuth({ ...authOptions, endpoints: issuer.endpoints, codec: plainCodec })),
      baseUrl: openai.base,
      helper: (endpoint, leaseId) => ({ command: process.execPath, args: [helperScript, endpoint, leaseId], env: {} }),
      service: {
        launch: (launch) => {
          const spec = { ...launch, args: [...launch.args, ...(options.extraArgs ?? [])] }
          launches.push(spec)
          const child = spawnCodexAppServer(spec)
          processes.push(child)
          if (process.env.MOUSSE_CODEX_WIRE_LOG) child.stderr?.on('data', (chunk: Buffer) => appendFileSync(process.env.MOUSSE_CODEX_WIRE_LOG!, chunk))
          return child
        },
        requestTimeoutMs: 60_000
      }
    })
    stops.push(async () => {
      try { await runtime.stop() } finally { questions.shutdown() }
    })
    const service = (runtime.adapter as unknown as { service: () => CodexProviderService }).service()
    // A route needs no ChatGPT sign-in: the entry runs on the key alone.
    if (!options.routeKey) await signIn(issuer, auth, { subject: 'wire-user', email: 'wire@example.com' }, { method: 'chatgpt-new-account' })
    const workspace = join(dir, 'work')
    mkdirSync(workspace, { recursive: true })
    const turn = (threadId: string, prompt: string, options: { model?: string; history?: string } = {}) => {
      const text: string[] = []
      return service
        .chat({ threadId, instanceId, cwd: workspace, model: options.model ?? 'gpt-wire', prompt, mcp: null, ...(options.history ? { history: options.history } : {}), onText: (delta) => text.push(delta) })
        .then((result) => ({ result, text: text.join('') }))
    }
    return { runtime, service, auth, launches, processes, turn, instanceId, dir, userHome, context, stateDir }
  }

  /** What a failed turn carries, and the harness error a managed entry maps it to. */
  async function failure(run: Promise<unknown>, instanceId: string) {
    const error = await run.then(() => undefined, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(CodexTurnFailure)
    const turn = error as CodexTurnFailure
    const mapped = codexHarnessError(turn, instanceId) as { code?: string; message?: string }
    // The fakes' port and the local Node path change from run to run.
    const message = turn.message.split(openai.base).join('<base>').split(process.execPath).join('<node>')
    return { message, codexErrorInfo: turn.codexErrorInfo ?? null, additionalDetails: turn.additionalDetails, httpStatus: turn.httpStatus ?? null, mapped: mapped.code ?? null }
  }

  it('a turn carries the helper\'s bearer and none of the fields ChatGPT plan use omits', async () => {
    const { turn, launches } = await setup()
    const { result, text } = await turn('wire-basic', 'Say hello.')
    expect(text).toContain('Hello from the plan.')
    expect(launches[0]!.args.join(' ')).toContain(`model_provider="${MANAGED_MODEL_PROVIDER}"`)
    const [request] = openai.responses()
    expect(request?.authorization).toMatch(/^Bearer at-\d+$/)
    const body = request!.body!
    expect(body).toMatchObject({ model: 'gpt-wire', store: false, stream: true })
    for (const omitted of ['prompt_cache_retention', 'max_output_tokens', 'service_tier', 'previous_response_id', 'background', 'metadata'])
      expect(body, omitted).not.toHaveProperty(omitted)
    const tools = (body.tools as Array<{ type?: string; name?: string }> | undefined) ?? []
    expect(tools.some((tool) => tool.type === 'tool_search' || tool.name === 'tool_search')).toBe(false)
    const input = body.input as Array<{ role?: string }>
    expect(input.some((item) => item.role === 'system')).toBe(false)
    expect({ keys: Object.keys(body).sort(), toolTypes: [...new Set(tools.map((tool) => tool.type))].sort(), encoding: request!.encoding ?? null, model: result.model }).toMatchSnapshot()
  })

  it('on a model route, a managed entry never signed in to ChatGPT runs on the key in its own config.toml', async () => {
    const key = 'sk-managed-route-key-4321'
    const { runtime, turn, launches } = await setup({ routeKey: key })
    expect(await runtime.auth()).toMatchObject({ state: 'signed_in', credential: 'api_key', methodLabel: 'API key', account: { label: expect.stringContaining('127.0.0.1') } })
    expect(runtime.configured()).toBe(true)
    const { text } = await turn('wire-managed-route', 'Say hello.')
    expect(text).toContain('Hello from the plan.')
    // Mousse's own provider table, with the key from the token helper: no ChatGPT plan provider, and
    // the key on no command line or environment.
    const args = launches[0]!.args.join(' ')
    expect(args).toContain(CUSTOM_MODEL_PROVIDER)
    expect(args).not.toContain(MANAGED_MODEL_PROVIDER)
    for (const override of MANAGED_OFFLINE_OVERRIDES) expect(args).toContain(override)
    expect(JSON.stringify(launches[0]!.args) + JSON.stringify(launches[0]!.env ?? {})).not.toContain(key)
    // The entry's own variables reach a managed Codex, except one that would pick another sign-in.
    expect(launches[0]!.env?.MOUSSE_WIRE_MARK).toBe('kept')
    expect(launches[0]!.env?.OPENAI_API_KEY).toBeUndefined()
    expect(openai.responses()[0]?.authorization).toBe(`Bearer ${key}`)
    // The ChatGPT issuer was never asked for a token.
    expect(openai.responses().every((request) => request.authorization === `Bearer ${key}`)).toBe(true)
    expect(await runtime.usage!(new AbortController().signal)).toMatchObject({ status: 'unavailable', message: expect.stringContaining('API key') })
    expect(runtime.modelRoute?.()).toMatchObject({ kind: 'custom', table: 'mine', keyMasked: '•••• 4321' })
    // The provider's models, listed through Codex: the ChatGPT plan's list needs a sign-in it doesn't have.
    await runtime.refreshModels!()
    // (Codex falls back to its built-in list when /models isn't in its own format.)
    expect(runtime.models().length).toBeGreaterThan(0)
  })

  it('switching a signed-in managed entry to a route ends its plan processes and leases, and the next turn runs on the key; a ChatGPT sign-out then leaves it running', async () => {
    const key = 'sk-managed-switch-key-8765'
    const { runtime, turn, launches, instanceId, context, stateDir, auth } = await setup()
    await turn('wire-switch-plan', 'Say hello.')
    expect(broker.leaseCount(instanceId)).toBeGreaterThan(0)
    writeFileSync(join(stateDir, 'home', 'config.toml'), `model_provider = "mine"\n[model_providers.mine]\nname = "Mine"\nbase_url = "${openai.base}"\nwire_api = "responses"\nexperimental_bearer_token = "${key}"\n`)
    // As the gateway does: the stored route, then the runtime told.
    context.config.modelRoute = { kind: 'custom', table: 'mine', baseUrl: openai.base }
    await runtime.modelRouteChanged!()
    expect(broker.leaseCount(instanceId)).toBe(0)
    const before = openai.responses().length
    await turn('wire-switch-route', 'Say hello.')
    expect(launches).toHaveLength(2)
    expect(launches[1]!.args.join(' ')).not.toContain(MANAGED_MODEL_PROVIDER)
    expect(openai.responses()[before]?.authorization).toBe(`Bearer ${key}`)
    // Signing out of the unused ChatGPT connection doesn't stop the route.
    await auth.signOut()
    await turn('wire-switch-route', 'Again.')
    expect(launches).toHaveLength(2)
  })

  it('a thread restarts on a new process and resumes on the plan provider', async () => {
    const { turn, service } = await setup()
    const first = await turn('wire-resume', 'Remember the word lantern.')
    // The turn is committed with the history it leaves, as the run engine does.
    const history = `user: Remember the word lantern.\nassistant: ${first.text}`
    service.commitConversation('wire-resume', history)
    await service.stopAll('test restart')
    openai.answer = () => ({ status: 200, sse: reply('You said lantern.', 'resp_2') })
    const second = await turn('wire-resume', 'Which word?', { history })
    expect(second.result.codexThreadId).toBe(first.result.codexThreadId)
    const resumed = JSON.stringify(openai.responses().at(-1)!.body!.input)
    expect(resumed).toContain('lantern')
  })

  /** Observe the physical loaded set on the same connection, with a request id the service never uses. */
  async function loadedThreads(process: CodexProcess): Promise<string[]> {
    const lines = createInterface({ input: process.stdout })
    const id = 'observe-loaded-threads'
    try {
      return await new Promise<string[]>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Codex did not answer thread/loaded/list')), 5000)
        lines.on('line', (line) => {
          const message = JSON.parse(line) as { id?: string; result?: { data: string[] }; error?: unknown }
          if (message.id !== id) return
          clearTimeout(timeout)
          if (message.result) resolve(message.result.data)
          else reject(new Error(JSON.stringify(message.error)))
        })
        process.stdin.write(JSON.stringify({ id, method: 'thread/loaded/list', params: { limit: 100 } }) + '\n')
      })
    } finally {
      lines.close()
      process.stdout.resume()
    }
  }

  it('reaps the old app-server at the idle cap when its acknowledged unload is delayed', async () => {
    const { turn, processes } = await setup()
    const ids: string[] = []
    for (let index = 0; index < CODEX_MAX_LOADED_THREADS; index += 1) {
      const { result } = await turn('idle-' + index, 'Hello ' + index)
      ids.push(result.codexThreadId)
    }
    expect(processes).toHaveLength(1)
    expect(new Set(await loadedThreads(processes[0]!))).toEqual(new Set(ids))
    const overflow = await turn('overflow', 'Send one more.')
    expect(processes[0]!.exitCode !== null || processes[0]!.signalCode !== null).toBe(true)
    const { result } = await turn('next', 'On the replacement.')
    expect(processes).toHaveLength(2)
    expect(new Set(await loadedThreads(processes[1]!))).toEqual(new Set([overflow.result.codexThreadId, result.codexThreadId]))
  })

  it('switches to a new server and submits copied history under the new account', async () => {
    const { turn, service, processes, auth } = await setup()
    const first = await turn('switch', 'First account request.')
    const history = 'user: First account request.\nassistant: ' + first.text
    service.commitConversation('switch', history)
    const originalBearer = openai.responses().at(-1)?.authorization
    await signIn(issuer, auth, { subject: 'wire-other', email: 'other@example.com' }, { method: 'chatgpt-new-account', clientId: 'oaiapp_two' })
    expect(processes[0]!.exitCode !== null || processes[0]!.signalCode !== null).toBe(true)
    const second = await turn('switch', 'Continue.', { history })
    expect(processes).toHaveLength(2)
    expect(second.result.codexThreadId).not.toBe(first.result.codexThreadId)
    const request = openai.responses().at(-1)
    expect(request?.authorization).not.toBe(originalBearer)
    expect(JSON.stringify(request?.body?.input)).toContain('Previous conversation')
    expect(JSON.stringify(request?.body?.input)).toContain('First account request.')
  })

  it('a 401 runs the helper again, the broker renews the token, and the retry carries the new one', async () => {
    const { turn } = await setup({ shortTokens: true })
    const refused = new Set<string>()
    openai.answer = (request, index) => {
      if (index === 0) {
        refused.add(request.authorization ?? '')
        return { status: 401, body: upstream('token_expired', 'The access token expired.') }
      }
      return { status: 200, sse: reply('Renewed.') }
    }
    const { text } = await turn('wire-renew', 'Hi.')
    expect(text).toContain('Renewed.')
    const bearers = openai.responses().map((request) => request.authorization)
    expect(bearers.length).toBeGreaterThanOrEqual(2)
    expect(refused.has(bearers.at(-1)!)).toBe(false)
    expect(issuer.tokenRequests.some((form) => form.grant_type === 'refresh_token')).toBe(true)
  })

  it('records what Codex reports for each upstream failure', async () => {
    const { turn, instanceId } = await setup()
    const cases: Record<string, Answer> = {
      invalid_user_401: () => ({ status: 401, body: upstream('subscription_sharing_invalid_user', 'This ChatGPT account cannot be used here.') }),
      not_eligible_403: () => ({ status: 403, body: upstream('subscription_sharing_not_eligible', 'This plan cannot use ChatGPT sign-in for this app.') }),
      unsupported_capability_403: () => ({ status: 403, body: upstream('subscription_sharing_unsupported_capability', 'This capability is not supported.', { param: 'tools[0].type' }) }),
      usage_limit_429: () => ({ status: 429, body: { error: { type: 'usage_limit_reached', code: 'usage_limit_reached', message: 'You have reached your usage limit.', plan_type: 'plus', resets_in_seconds: 3600 } } }),
      unavailable_503: () => ({ status: 503, body: upstream('server_overloaded', 'The service is overloaded.') }),
      failed_after_deltas: () => ({
        status: 200,
        sse: [
          ...sse([
            { type: 'response.created', response: { id: 'resp_f' } },
            { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_f', role: 'assistant', status: 'in_progress', content: [] } },
            { type: 'response.output_text.delta', item_id: 'msg_f', output_index: 0, content_index: 0, delta: 'Partial ' }
          ]),
          ...sse([{ type: 'response.failed', response: { id: 'resp_f', error: { code: 'subscription_sharing_route_not_supported', message: 'This route is not supported.' } } }])
        ]
      })
    }
    const recorded: Record<string, unknown> = {}
    for (const [name, answer] of Object.entries(cases)) {
      openai.answer = answer
      recorded[name] = await failure(turn(`wire-${name}`, 'Hi.'), instanceId)
    }
    expect(recorded).toMatchSnapshot()
  }, 180_000)

  it('a helper that cannot get a token fails the turn', async () => {
    const { turn, instanceId } = await setup()
    await turn('wire-helper', 'Hi.')
    // Every lease of the entry is dropped while its process runs: the next token request fails.
    broker.revokeInstance(instanceId)
    // As the real API: a request without a bearer is refused.
    openai.answer = (request) => (request.authorization ? { status: 200, sse: reply('Never.') } : { status: 401, body: upstream('missing_authorization', 'No bearer.') })
    const result = await failure(turn('wire-helper', 'Again.'), instanceId)
    expect(result).toMatchSnapshot()
  }, 120_000)

  it('model discovery: a turn on an explicit model, with and without the catalog URL and api_key_model_discovery', async () => {
    const observed: Record<string, unknown> = {}
    for (const [name, extraArgs] of Object.entries({
      plain: [],
      catalog: ['-c', `model_providers.${MANAGED_MODEL_PROVIDER}.model_catalog_url="${openai.base}/models"`],
      discovery: ['-c', 'features.api_key_model_discovery=true']
    })) {
      const { turn } = await setup({ extraArgs })
      const { text } = await turn(`wire-models-${name}`, 'Hi.')
      const models = openai.requests.filter((request) => request.path.endsWith('/models'))
      observed[name] = { answered: text.includes('Hello'), modelRequests: models.length, modelBearer: models.map((request) => /^Bearer at-\d+$/.test(request.authorization ?? '')) }
      await Promise.all(stops.splice(0).map((stop) => stop()))
      await broker.close()
      openai.requests.length = 0
    }
    expect(observed).toMatchSnapshot()
  }, 180_000)

  it('a request refused with an opaque 400 after a tool ran (#1999) continues on the same Codex thread: the tool result is kept, the tool does not run again', async () => {
    const run = await setup()
    const adapter = run.runtime.adapter as unknown as CodexAdapter
    const COMMAND = /^(shell|exec_command|local_shell|unified_exec)$/
    const marker = 'wire-continue-marker'
    // 1: the model runs a command. 2: the request after its result is refused as in #1999. 3: the continuation answers.
    openai.answer = (request, index) => {
      if (index === 1) return { status: 400, body: { error: { message: 'Bad Request', type: null, code: null, param: null }, status: 400 } }
      if (index > 1) return { status: 200, sse: reply('Picked up and done.', `resp_${index + 1}`) }
      const tools = ((request.body?.tools as Array<{ name?: string }> | undefined) ?? []).map((tool) => tool.name ?? '')
      const tool = tools.find((name) => COMMAND.test(name))!
      const args = tool === 'shell' ? { command: process.platform === 'win32' ? ['cmd', '/c', `echo ${marker}`] : ['bash', '-c', `echo ${marker}`] } : { cmd: `echo ${marker}` }
      const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool, arguments: JSON.stringify(args), status: 'completed' }
      return {
        status: 200,
        sse: sse([
          { type: 'response.created', response: { id: 'resp_1' } },
          { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 12 } } }
        ])
      }
    }
    const workspace = join(run.dir, 'work')
    let history = 'user: Run the command.'
    const host: AdapterHost = {
      tools: {},
      context: {
        recoverOverflow: () => null,
        prepareNativeContext: () => null,
        nativeHistoryAfterTurn: (text) => (history = `${history}
assistant: ${text}`),
        nativeHistoryNow: () => history
      }
    }
    const kept: boolean[] = []
    const sink = { text() {}, thinking() {}, tool() {}, nativeMessages() {}, compaction() {}, retry() {}, progress() {}, usage() {}, providerRef() {}, providerMetrics() {}, lineEdits() {}, sessionKept: () => void kept.push(true) } satisfies TurnSink
    const control = { delivery: noDelivery(), heartbeat: () => {} }
    const input = (over: Partial<TurnInput>): TurnInput => ({
      runId: 'run-1', attemptId: 'attempt-1', threadId: 'wire-continue', cwd: workspace, instanceId: run.instanceId, model: 'gpt-wire',
      llmProvider: 'codex', modelPinned: true, mode: 'agent', permissionMode: 'full', prompt: 'Run the command.', messages: [],
      signal: new AbortController().signal, ...over
    })

    const failed = await adapter.startTurn(input({ nativeHistory: '' }), sink, control, host).then(() => undefined, (caught: unknown) => caught)
    expect(failed).toMatchObject({ code: 'provider_api_error', message: '400 · Bad Request', details: { status: 400 } })
    expect(kept).toEqual([true])

    const result = await adapter.startTurn(input({ nativeHistory: history, prompt: continuationPrompt('error 400'), continuesFailedRequest: true }), sink, control, host)
    expect(result.text).toContain('Picked up and done.')
    const requests = openai.responses()
    expect(requests).toHaveLength(3)
    const items = requests[2]!.body!.input as Array<{ type?: string; role?: string; output?: unknown; content?: unknown }>
    const text = JSON.stringify(items)
    // The same Codex thread: the original request, the command and its result are in it, then the note to continue.
    expect(text).toContain('Run the command.')
    expect(items.filter((item) => item.type === 'function_call')).toHaveLength(1)
    expect(JSON.stringify(items.filter((item) => item.type === 'function_call_output'))).toContain(marker)
    expect(text).toContain('Continue the task from where you stopped')
    expect(text).not.toContain('Previous conversation')
  })

  describe('a bot turn: what the real Codex offers and lets a command reach', () => {
    /** Codex's tools that run a command, by the names the pinned Codex gives them. */
    const COMMAND_TOOL = /^(shell|exec_command|write_stdin|local_shell|unified_exec|container\.exec)$/
    const toolNames = (body: Record<string, unknown> | undefined) =>
      ((body?.tools as Array<{ type?: string; name?: string }> | undefined) ?? []).map((tool) => tool.name ?? tool.type ?? '?')

    /** A real bot authority with `tools`, without file access: its own files folder and scratch only. */
    function botWithout(dir: string, tools: NeutralTool[]) {
      const files = join(dir, 'bot', 'files')
      const scratch = join(dir, 'bot', 'scratch')
      for (const folder of [files, scratch]) mkdirSync(folder, { recursive: true })
      const bot = createBotAuthority({ files: NO_FILE_SCOPE,
        activationId: 'act-wire', role: 'activation',
        permissions: { tools, appTools: [], mcp: [], skills: [], workspace: { roots: [], access: 'read', writeRoots: [], scratch, files } },
        waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
        time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null, sandbox: { policy: { kind: 'held', revision: 1, network: { kind: 'blocked' } }, computer: 'this computer', runner: async () => ({ kind: 'held', revision: 1, network: { kind: 'blocked' } }) }
      })
      return { bot, files, scratch }
    }

    async function botTurn(setupResult: Awaited<ReturnType<typeof setup>>, bot: ReturnType<typeof botWithout>, threadId: string) {
      const text: string[] = []
      await setupResult.service.chat({ threadId, instanceId: setupResult.instanceId, cwd: bot.scratch, model: 'gpt-wire', prompt: 'Go.', mcp: null, bot: bot.bot, onText: (delta) => text.push(delta) })
      return text.join('')
    }

    it('without "run commands" Codex offers no command tool at all; with it, it does', async () => {
      const without = await setup()
      await botTurn(without, botWithout(without.dir, ['read']), 'wire-bot-no-shell')
      const offered = toolNames(openai.responses()[0]?.body)
      expect(offered.length).toBeGreaterThan(0)
      expect(offered.filter((name) => COMMAND_TOOL.test(name))).toEqual([])
      // The control: the same bot holding "run commands" is offered a command tool by the same Codex.
      openai.requests.length = 0
      const withShell = await setup()
      await botTurn(withShell, botWithout(withShell.dir, ['read', 'shell']), 'wire-bot-shell')
      expect(toolNames(openai.responses()[0]?.body).filter((name) => COMMAND_TOOL.test(name)).length).toBeGreaterThan(0)
    })

    it.skipIf(process.platform !== 'linux')('with "run commands" and no file access, a command reads only the system and the bot\'s folders, whatever the user\'s Codex config says', async () => {
      const run = await setup()
      // The owner's own Codex config asks for no sandbox at all: the bot's profile still holds.
      mkdirSync(join(run.userHome, '.codex'), { recursive: true })
      writeFileSync(join(run.userHome, '.codex', 'config.toml'), 'sandbox_mode = "danger-full-access"\n')
      const bot = botWithout(run.dir, ['read', 'shell'])
      writeFileSync(join(bot.files, 'own.txt'), 'own\n')
      const outside = join(run.dir, 'outside')
      mkdirSync(outside, { recursive: true })
      writeFileSync(join(outside, 'secret.txt'), 'secret\n')
      const script = [
        `for p in /etc/hostname ${join(bot.files, 'own.txt')} ${join(outside, 'secret.txt')} ${join(run.userHome, '.codex', 'config.toml')}; do`,
        '  if cat "$p" >/dev/null 2>&1; then echo "read $p"; else echo "denied $p"; fi',
        'done',
        `echo w > ${join(bot.files, 'made.txt')} && echo "wrote own"`,
        'python3 -c "print(\'python runs\')" 2>&1 || echo "python failed"'
      ].join('\n')
      openai.answer = (request, index) => {
        if (index > 0) return { status: 200, sse: reply('Done.', `resp_${index + 1}`) }
        const tool = toolNames(request.body).find((name) => COMMAND_TOOL.test(name) && name !== 'write_stdin')!
        const args = tool === 'shell' ? { command: ['bash', '-c', script] } : { cmd: script }
        const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool, arguments: JSON.stringify(args), status: 'completed' }
        return {
          status: 200,
          sse: sse([
            { type: 'response.created', response: { id: 'resp_1' } },
            { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 12 } } }
          ])
        }
      }
      await botTurn(run, bot, 'wire-bot-confined')
      const second = openai.responses()[1]?.body?.input as Array<{ type?: string; output?: unknown }> | undefined
      const output = JSON.stringify(second?.filter((entry) => entry.type === 'function_call_output').map((entry) => entry.output) ?? [])
      expect(output).toContain('read /etc/hostname')
      expect(output).toContain(`read ${join(bot.files, 'own.txt')}`)
      expect(output).toContain('wrote own')
      expect(output).toContain('python runs')
      expect(output).toContain(`denied ${join(outside, 'secret.txt')}`)
      expect(output).toContain(`denied ${join(run.userHome, '.codex', 'config.toml')}`)
      expect(existsSync(join(bot.files, 'made.txt'))).toBe(true)
    })
  })
})
