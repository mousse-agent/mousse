import { createBotAuthority } from '../src/mms/bots/authority/botAuthority'
import { NO_FILE_SCOPE } from '../src/mms/bots/files/BotFileAccess'
import { EventEmitter, getEventListeners } from 'node:events'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { harnessAppError } from '../src/shared/harness/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { setDiagSink } from '../src/mms/log/diag'
import { codexDriver, userCodexLimitsReader } from '../src/mms/harness/drivers/codex'
import { routeLabel } from '../src/mms/harness/oneShot/admission'
import { LoginSession } from '../src/mms/providers/LoginSession'
import { spawnCodexAppServer, type CodexLaunch, type CodexProcess } from '../src/mms/harness/vendors/codex/CodexAppServerClient'
import {
  CODEX_ACCOUNT_TTL_MS,
  CODEX_IDLE_CLOSE_MS,
  CODEX_MAX_LOADED_THREADS,
  CODEX_MODEL_PROVIDER,
  CodexProviderService,
  CodexTurnFailure,
  codexEnvironment,
  codexModelOption,
  codexRetryDetail,
  type CodexRetryDetail,
  type CodexServiceDependencies,
  type CodexServiceOptions
} from '../src/mms/harness/vendors/codex/CodexProviderService'
import { customProviderArgs } from '../src/mms/harness/vendors/codex/providerRoute'
import { managedCodexConfigArgs } from '../src/mms/harness/vendors/codex/managedRuntime'
import { codexMcpConfigOverrides } from '../src/mms/run/mcp/attachment'
import { codexFixtureAccessToken } from '../src/mms/run/testkit/codexAppServerReplay'
import { CODEX_ONE_SHOT_FEATURES_OFF, codexOneShotRunsOn } from '../src/mms/harness/vendors/codex/oneShot'
import type { OneShotSpec } from '../src/mms/harness/driver'
import { CHATGPT_CODEX_BASE_URL, type CodexDirectStream, type CodexResponsesStream } from '../src/mms/harness/vendors/codex/directOneShot'
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream } from '@earendil-works/pi-ai'
import { fakeDelivery } from './support/deliveryControl'

type Message = { id?: number | string; method?: string; params?: unknown }
type Reply = { result?: unknown; error?: { code: number; message: string } }

/** An app-server stand-in answering each request through `answer`; records launches and messages. */
function scriptedServer(answer: (message: Message, launchIndex: number) => Reply | undefined) {
  const launches: CodexLaunch[] = []
  const messages: Message[] = []
  const processes: Array<EventEmitter & CodexProcess & { stdout: PassThrough }> = []
  const launch = (spec: CodexLaunch): CodexProcess => {
    const launchIndex = launches.push(spec) - 1
    const authHome = spec.env.CODEX_HOME ?? join(home, '.codex')
    let startupAuth: { access_token?: string; account_id?: string } | undefined
    if (authHome.startsWith(home)) {
      try {
        startupAuth = JSON.parse(readFileSync(join(authHome, 'auth.json'), 'utf8')).tokens
      } catch {
        // No file-backed credentials for this process.
      }
    }
    const stdout = new PassThrough()
    const stdin = new PassThrough()
    const process = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(signal: NodeJS.Signals = 'SIGTERM') {
        if (process.signalCode) return false
        process.signalCode = signal
        setImmediate(() => process.emit('exit', null, signal))
        return true
      }
    })
    let pending = ''
    stdin.on('data', (chunk: Buffer) => {
      pending += chunk.toString()
      let end: number
      while ((end = pending.indexOf('\n')) !== -1) {
        const message = JSON.parse(pending.slice(0, end)) as Message
        pending = pending.slice(end + 1)
        messages.push(message)
        if (message.id === undefined || !message.method) continue
        let reply = message.method === 'initialize' ? { result: { userAgent: 'test', codexHome: '/h/.codex', platformFamily: 'unix', platformOs: 'macos' } } : answer(message, launchIndex)
        // The fixture defaults to Codex's file store unless the test supplies a config or an error.
        if (message.method === 'config/read' && !reply?.error &&
            !(reply?.result && typeof reply.result === 'object' && 'config' in reply.result)) reply = { result: { config: {} } }
        if (message.method === 'account/read' && reply?.result && typeof reply.result === 'object' &&
            'account' in reply.result && (reply.result.account as { type?: string } | null)?.type === 'chatgpt' &&
            !('workspaceRouting' in reply.result) && startupAuth?.account_id)
          reply = { result: { ...reply.result, workspaceRouting: { chatgptAccountId: startupAuth.account_id } } }
        if (message.method === 'getAuthStatus' && !reply?.error &&
            !(reply?.result && typeof reply.result === 'object' && 'authMethod' in reply.result))
          reply = { result: { authMethod: 'chatgpt', authToken: startupAuth?.access_token ?? null } }
        if (reply) stdout.write(JSON.stringify({ id: message.id, ...reply }) + '\n')
      }
    })
    processes.push(process as unknown as EventEmitter & CodexProcess & { stdout: PassThrough })
    return process as unknown as CodexProcess
  }
  return { launch, launches, messages, processes, methods: () => messages.map((message) => message.method) }
}

const chatgpt = { result: { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' }, requiresOpenaiAuth: true } }

function writeTerminalAuth(dir: string, workspace: string | undefined, signature?: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { account_id: workspace, access_token: codexFixtureAccessToken(workspace, signature) }
  }))
}

let home: string
let binary: string
let questions: UserQuestionService
/** The instance's signed-out flag (the gateway's), as the services read it. */
let signedOut = false
const services: CodexProviderService[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-codex-service-'))
  const terminalHome = join(home, 'terminal')
  writeTerminalAuth(terminalHome, 'workspace-one')
  vi.stubEnv('CODEX_HOME', terminalHome)
  binary = join(home, 'codex')
  writeFileSync(binary, '#!/bin/sh\nexit 0\n')
  chmodSync(binary, 0o755)
  questions = new UserQuestionService()
  signedOut = false
})
afterEach(() => {
  for (const service of services.splice(0)) void service.stop().catch(() => undefined)
  questions.shutdown()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function create(server: Pick<ReturnType<typeof scriptedServer>, 'launch'>, settings: Record<string, unknown> = {}, options: CodexServiceOptions = {}, dependencies: Omit<CodexServiceDependencies, 'launch'> = {}): CodexProviderService {
  mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
  writeFileSync(join(home, 'providers', 'codex', 'settings.json'), JSON.stringify({ binaryPath: binary, ...settings }))
  // The instance config's launch settings and sign-out flag, as the gateway hands them over.
  const service = new CodexProviderService(home, questions, { launch: server.launch, ...dependencies }, {
    launch: () => ({ binaryPath: binary }),
    signedOut: () => signedOut,
    ...options
  })
  services.push(service)
  return service
}

describe('Codex credentials in messages', () => {
  it('keeps a token printed on stderr during the sign-in check out of the public status', async () => {
    const canary = 'canary-secret-token-value-0123456789'
    let exitWith: (() => void) | undefined
    const server = scriptedServer((message) => {
      if (message.method === 'account/read') exitWith?.()
      return undefined
    })
    const service = create(server)
    exitWith = () => {
      const process = server.processes.at(-1)!
      ;(process as unknown as { stderr: PassThrough }).stderr.write(`mcp_servers.mousse: Authorization: Bearer ${canary}\n`)
      setImmediate(() => process.emit('exit', 1, null))
    }
    const status = await service.status({ force: true })
    expect(status.state).toBe('error')
    expect(status.message).toContain('Codex did not report its sign-in')
    expect(status.message).not.toContain(canary)
    expect(JSON.stringify(status)).not.toContain(canary)
  })
})

describe('Windows provider process shutdown', () => {
  it.runIf(process.platform === 'win32')('awaits a real detached descendant after the root exits on EOF', async () => {
    const fixturePath = join(home, 'provider.cjs')
    writeFileSync(fixturePath, [
      "const { spawn } = require('node:child_process')",
      "const readline = require('node:readline')",
      "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true })",
      'helper.unref()',
      'const input = readline.createInterface({ input: process.stdin })',
      "input.on('line', (line) => { const { id } = JSON.parse(line); if (id) console.log(JSON.stringify({ id, result: { userAgent: 'fixture' } })) })",
      "input.once('close', () => process.exit(0))",
      "helper.once('spawn', () => console.error(helper.pid))"
    ].join('\n'))
    let helper: number | undefined
    let ready!: (pid: number) => void
    const spawned = new Promise<number>((resolve) => { ready = resolve })
    const service = create({ launch: (spec) => {
      const proc = spawnCodexAppServer({ ...spec, binary: process.execPath, entryArgs: [fixturePath] })
      const lines = createInterface({ input: proc.stderr! })
      lines.on('line', (line) => { if (/^[0-9]+$/.test(line.trim())) ready(Number(line)) })
      return proc
    } })
    const alive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true } catch { return false }
    }
    try {
      await service.userSetup(home)
      helper = await spawned
      expect(alive(helper)).toBe(true)
      await service.stop()
      expect(alive(helper)).toBe(false)
    } finally {
      await service.stop()
      if (helper && alive(helper)) process.kill(helper, 'SIGKILL')
    }
  })

  it.runIf(process.platform === 'win32')('Codex drains the supervisor, provider and detached child with backpressured stdin', async () => {
    const fixturePath = join(home, 'blocked-provider.cjs')
    writeFileSync(fixturePath, [
      "const { spawn } = require('node:child_process')",
      "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true })",
      'helper.unref()',
      "helper.once('spawn', () => console.log(JSON.stringify([process.pid, helper.pid])))",
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    let codex: CodexProcess | undefined
    const service = create({ launch: (spec) => {
      codex = spawnCodexAppServer({ ...spec, binary: process.execPath, entryArgs: [fixturePath], cwd: home })
      return codex
    } })
    const setup = service.userSetup(home)
    const proc = codex!
    const lines = createInterface({ input: proc.stdout! })
    const pids = [proc.pid!]
    const alive = (pid: number) => {
      try { process.kill(pid, 0); return true } catch { return false }
    }
    try {
      const line = await new Promise<string>((resolve, reject) => {
        lines.once('line', resolve)
        proc.once('exit', () => reject(new Error('Provider exited before publishing its PIDs')))
      })
      pids.push(...JSON.parse(line) as number[])
      expect(pids.map(alive)).toEqual([true, true, true])
      expect(proc.stdin!.write(Buffer.alloc(16 * 1024 * 1024))).toBe(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(proc.stdin!.writableNeedDrain).toBe(true)
      await service.stop()
      await setup
      expect(pids.map(alive)).toEqual([false, false, false])
    } finally {
      lines.close()
      if (pids.some(alive)) {
        const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
        for (const pid of pids) {
          try { if (alive(pid)) process.kill(pid, 'SIGKILL') } catch { /* The job may have ended it. */ }
        }
        if (proc.exitCode === null && proc.signalCode === null) await exited
      }
    }
  }, 15_000)

})

describe('codexEnvironment', () => {
  it('strips API keys and OpenAI routing, keeps the rest, and never sets CODEX_HOME', () => {
    const env = codexEnvironment({
      PATH: '/bin',
      HOME: '/home/me',
      OPENAI_API_KEY: 'sk-1',
      OPENAI_BASE_URL: 'https://proxy',
      OPENAI_ORG_ID: 'org',
      AZURE_OPENAI_API_KEY: 'az',
      CODEX_API_KEY: 'ck',
      CODEX_ACCESS_TOKEN: 'tok',
      CODEX_SANDBOX_NETWORK_DISABLED: '1',
      CODEX_THREAD_ID: 'parent',
      ELECTRON_RUN_AS_NODE: '1'
    })
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/me' })
    expect('CODEX_HOME' in env).toBe(false)
    // An inherited CODEX_HOME is what the terminal `codex` uses, so it is kept.
    expect(codexEnvironment({ CODEX_HOME: '/custom' })).toEqual({ CODEX_HOME: '/custom' })
  })
})

describe('CodexProviderService', () => {
  it('launches `app-server` with the stripped environment and no arguments', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-live')
    vi.stubEnv('CODEX_API_KEY', 'ck-live')
    vi.stubEnv('CODEX_HOME', undefined)
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    writeTerminalAuth(join(home, '.codex'), 'workspace-one')
    const server = scriptedServer(() => chatgpt)
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    expect(await service.status()).toMatchObject({ state: 'connected', planType: 'plus' })
    expect(server.launches).toHaveLength(1)
    const [launch] = server.launches
    expect(launch.binary).toBe(binary)
    expect(launch.args).toEqual([])
    expect(launch.env.OPENAI_API_KEY).toBeUndefined()
    expect(launch.env.CODEX_API_KEY).toBeUndefined()
    expect('CODEX_HOME' in launch.env).toBe(false)
    expect(launch.env.PATH).toBe(process.env.PATH)
    expect(server.methods()).toEqual(['initialize', 'initialized', 'config/read', 'account/read', 'getAuthStatus'])
  })

  it('caches the account check for five minutes; Recheck and expiry check again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let account: Reply = chatgpt
    const server = scriptedServer((message) => (message.method === 'account/read' ? account : { result: {} }))
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    expect(service.configured()).toBe(false)
    await service.status()
    await service.status()
    expect(service.configured()).toBe(true)
    expect(server.methods().filter((method) => method === 'account/read')).toHaveLength(1)

    account = { result: { account: null, requiresOpenaiAuth: true } }
    expect(await service.status({ force: true })).toMatchObject({ state: 'signed_out', message: expect.stringContaining('Sign in from Settings') })
    expect(service.configured()).toBe(false)
    expect(server.methods().filter((method) => method === 'account/read')).toHaveLength(2)

    account = chatgpt
    await service.status()
    expect(server.methods().filter((method) => method === 'account/read')).toHaveLength(2)
    vi.setSystemTime(Date.now() + CODEX_ACCOUNT_TTL_MS)
    expect(await service.status()).toMatchObject({ state: 'connected' })
    expect(server.methods().filter((method) => method === 'account/read')).toHaveLength(3)
    expect(server.processes[0].signalCode).toBe('SIGTERM')
    expect(server.launches).toHaveLength(2)
  })

  it('keeps Codex listed while a forced check (a turn\'s account check) waits for its answer', async () => {
    let held: Message | undefined
    let hold = false
    const server = scriptedServer((message) => {
      if (message.method !== 'account/read') return { result: {} }
      if (!hold) return chatgpt
      held = message
      return undefined
    })
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    await service.status()
    hold = true
    const forced = service.status({ force: true })
    await vi.waitFor(() => expect(held).toBeDefined())
    expect(service.configured()).toBe(true)
    expect(service.llmProvider()?.id).toBe('codex')
    server.processes.at(-1)!.stdout.write(JSON.stringify({ id: held!.id, result: { account: null, requiresOpenaiAuth: true } }) + '\n')
    expect(await forced).toMatchObject({ state: 'signed_out' })
    expect(service.configured()).toBe(false)
  })

  it('re-verifies a late startup notification on the same terminal server', async () => {
    const server = scriptedServer(() => chatgpt)
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
    const owner = service.account()?.subject
    server.processes[0].stdout.write(JSON.stringify({ method: 'account/updated', params: { authMode: 'chatgpt' } }) + '\n')
    expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
    expect(service.account()?.subject).toBe(owner)
    expect(server.launches).toHaveLength(1)
  })

  it.each(['matching', 'changed'])('waits for a %s startup account recheck before admitting the first Send', async (identity) => {
    const listing = Promise.withResolvers<Message>()
    const recheck = Promise.withResolvers<Message>()
    let checking = false
    const server = scriptedServer((message) => {
      if (message.method === 'account/read') {
        if (!checking) return chatgpt
        recheck.resolve(message)
        return undefined
      }
      if (message.method === 'thread/list') {
        listing.resolve(message)
        return undefined
      }
      if (message.method === 'thread/start') {
        return { result: { thread: { id: 'first-thread' }, model: 'gpt-x', modelProvider: 'openai', cwd: home } }
      }
      if (message.method === 'turn/start') {
        setImmediate(() => write({ method: 'turn/completed', params: { threadId: 'first-thread', turn: { id: 'first-turn', status: 'completed', error: null } } }))
        return { result: { turn: { id: 'first-turn', status: 'inProgress', error: null } } }
      }
      return { result: {} }
    })
    const write = (message: object) => server.processes[0].stdout.write(JSON.stringify(message) + '\n')
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    let settled = false
    const sending = service.chat({ threadId: 't', cwd: home, model: 'gpt-x', prompt: 'first Send', onText: () => {} }).then(
      (result) => { settled = true; return { result } },
      (error: unknown) => { settled = true; return { error } }
    )
    const list = await listing.promise
    checking = true
    write({ method: 'account/updated', params: { authMode: 'chatgpt' } })
    const check = await recheck.promise
    write({ id: list.id, error: { code: -32601, message: 'unknown method' } })
    // Let the thread preparation finish while the account response is still held.
    await new Promise((resolve) => setImmediate(resolve))
    const settledBeforeRecheck = settled
    const openedBeforeRecheck = server.methods().includes('thread/start')
    write({
      id: check.id,
      result: { ...chatgpt.result, workspaceRouting: { chatgptAccountId: identity === 'matching' ? 'workspace-one' : 'workspace-two' } }
    })

    const outcome = await sending
    expect(settledBeforeRecheck).toBe(false)
    expect(openedBeforeRecheck).toBe(false)
    expect(server.launches).toHaveLength(1)
    if (identity === 'matching') {
      expect(outcome).toMatchObject({ result: { codexThreadId: 'first-thread' } })
      expect(server.processes[0].signalCode).toBeNull()
      expect(server.methods()).toContain('turn/start')
    } else {
      expect(outcome).toMatchObject({ error: expect.any(Error) })
      expect(server.processes[0].signalCode).toBe('SIGTERM')
      expect(server.methods()).not.toContain('thread/start')
      expect(server.methods()).not.toContain('turn/start')
    }
  })

  it('refuses an API-key sign-in so turns never bill an API key', async () => {
    const server = scriptedServer(() => ({ result: { account: { type: 'apiKey' }, requiresOpenaiAuth: true } }))
    const service = create(server)
    expect(await service.status()).toMatchObject({ state: 'signed_out', message: expect.stringContaining('without a ChatGPT account') })
    expect(service.configured()).toBe(false)
    expect(service.llmProvider()).toBeUndefined()
    await expect(service.chat({ threadId: 't', cwd: home, model: 'gpt-x', prompt: 'hi', onText: () => {} })).rejects.toMatchObject({
      code: 'codex_not_connected'
    })
    expect(server.methods()).not.toContain('thread/start')
  })

  it('re-checks the sign-in when the shared process reports an account change', async () => {
    const server = scriptedServer(() => chatgpt)
    const service = create(server)
    await service.status()
    expect(service.configured()).toBe(true)
    server.processes[0].stdout.write(JSON.stringify({ method: 'account/updated', params: { authMode: 'apikey', planType: null } }) + '\n')
    await new Promise((resolve) => setImmediate(resolve))
    expect(service.configured()).toBe(false)
  })

  it('lists models from model/list across pages, and lists none until one has run', async () => {
    const server = scriptedServer((message) => {
      if (message.method === 'account/read') return chatgpt
      if (message.method !== 'model/list') return { result: {} }
      const cursor = (message.params as { cursor?: string }).cursor
      return {
        result: cursor
          ? { data: [{ id: 'gpt-b', model: 'gpt-b', displayName: 'GPT B', description: '', hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'low', isDefault: false, multiAgentVersion: 'v2' }], nextCursor: null }
          : {
              data: [
                { id: 'gpt-a', model: 'gpt-a', displayName: 'GPT A', description: '', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast responses' }, { reasoningEffort: 'ultra', description: 'Maximum reasoning with automatic task delegation' }, { reasoningEffort: 'turbo-new', description: '' }], defaultReasoningEffort: 'low', isDefault: true, multiAgentVersion: null },
                { id: 'gpt-hidden', model: 'gpt-hidden', displayName: 'Hidden', description: '', hidden: true, supportedReasoningEfforts: [], defaultReasoningEffort: 'low', isDefault: false }
              ],
              nextCursor: 'page-2'
            }
      }
    })
    const service = create(server, { models: [{ id: 'stale', label: 'Stale' }] })
    await service.status()
    const models = await service.refreshModels()
    // Every level Codex reports, its extra `ultra` level included, with its descriptions and default. A
    // model with `v2` subagents runs no one-shot (titles).
    expect(models).toEqual([
      { id: 'gpt-a', label: 'GPT A', efforts: ['low', 'ultra'], thinkingOff: false, defaultEffort: 'low', effortDescriptions: { low: 'Fast responses', ultra: 'Maximum reasoning with automatic task delegation' } },
      { id: 'gpt-b', label: 'GPT B', oneShot: false }
    ])
    // On OpenAI's own provider a one-shot is a direct request with no tools, so the picker offers every model.
    expect(service.llmProvider()).toEqual({ id: 'codex', label: 'Codex', models: [models[0], { id: 'gpt-b', label: 'GPT B' }] })

    const fresh = scriptedServer(() => chatgpt)
    const unlisted = new CodexProviderService(mkdtempSync(join(tmpdir(), 'mousse-codex-empty-')), questions, { launch: fresh.launch, findBinary: () => binary })
    services.push(unlisted)
    await unlisted.status()
    // No invented default: an entry that has not listed shows "Refresh models" until it has.
    expect(unlisted.llmProvider()?.models).toEqual([])
  })

  it('disconnects in Mousse only: never sends account/logout and keeps reporting disconnected', async () => {
    const server = scriptedServer(() => chatgpt)
    const service = create(server, { threads: { t: { codexThreadId: 'thr', cwd: home, headEntryId: 'k' } } })
    await service.status()
    // The gateway sets the flag, then the service stops its work.
    signedOut = true
    await service.logout()
    expect(server.methods()).not.toContain('account/logout')
    expect(server.processes[0].signalCode).toBe('SIGTERM')
    expect(service.configured()).toBe(false)
    expect(await service.status()).toMatchObject({ state: 'disconnected' })
    const saved = JSON.parse(readFileSync(join(home, 'providers', 'codex', 'settings.json'), 'utf8')) as Record<string, unknown>
    expect(saved.threads).toEqual({})
    expect(saved).not.toHaveProperty('disconnected')
    // No new process was started to log out.
    expect(server.launches).toHaveLength(1)
  })

  /**
   * Codex's browser sign-in (`account/login/start`, `account/login/completed`, `account/login/cancel`).
   * Hand-authored from the codex-cli 0.172 v2 app-server schema: it proves Mousse's side only.
   */
  describe('browser sign-in on the user\'s own home', () => {
    const AUTH_URL = 'https://auth.openai.com/oauth/authorize?state=test'
    /** A server that is signed out until `signedIn()` says otherwise, and answers the sign-in start with `start`. */
    function signInServer(signedIn: () => boolean, start: Reply = { result: { type: 'chatgpt', loginId: 'login-a', authUrl: AUTH_URL } }) {
      const starts: number[] = []
      const server = scriptedServer((message, launchIndex) => {
        if (message.method === 'account/read') return signedIn() ? chatgpt : { result: { account: null, requiresOpenaiAuth: true } }
        if (message.method === 'account/login/start') {
          starts.push(launchIndex)
          return start
        }
        if (message.method === 'account/login/cancel') return { result: { status: 'canceled' } }
        if (message.method === 'model/list') return { result: { data: [], nextCursor: null } }
        return { result: {} }
      })
      /** Codex's end-of-sign-in notification, on the process the sign-in started on. */
      const complete = (params: object) => server.processes[starts.at(-1)!].stdout.write(JSON.stringify({ method: 'account/login/completed', params }) + '\n')
      return { server, starts, complete }
    }

    it('shows Codex\'s link, waits for its completion, and counts the sign-in only once a fresh check reads signed in', async () => {
      let signedIn = false
      const { server, starts, complete } = signInServer(() => signedIn)
      const service = create(server)
      const session = new LoginSession('login-1')
      const events: Array<{ type: string; url?: string; usesCallbackServer?: boolean }> = []
      session.on('event', (event: { type: string; url?: string; usesCallbackServer?: boolean }) => {
        events.push(event)
        if (event.type !== 'auth_url') return
        // Another sign-in's completion is not this one's.
        complete({ loginId: 'someone-else', success: true, error: null })
        signedIn = true
        complete({ loginId: 'login-a', success: true, error: null })
      })
      expect(await service.login(session, home)).toEqual({ success: true, sessionId: 'login-1' })
      expect(events.filter((event) => event.type === 'auth_url')).toEqual([expect.objectContaining({ url: AUTH_URL, usesCallbackServer: true })])
      expect(events.some((event) => event.type === 'select')).toBe(false)
      const startMessage = server.messages.find((message) => message.method === 'account/login/start')
      expect(startMessage?.params).toEqual({ type: 'chatgpt' })
      // The process that started the sign-in ran until Codex finished it, then ended; it was never cancelled.
      expect(server.processes[starts[0]].signalCode).toBe('SIGTERM')
      expect(server.methods()).not.toContain('account/login/cancel')
      expect(service.configured()).toBe(true)
      // The confirming check ran on a process started after the sign-in.
      expect(server.launches.length).toBeGreaterThan(starts[0] + 1)
    })

    it('fails when Codex reports the sign-in failed, without a check loop', async () => {
      const { server, complete } = signInServer(() => false)
      const service = create(server)
      const session = new LoginSession('login-2')
      session.on('event', (event: { type: string }) => {
        if (event.type === 'auth_url') complete({ loginId: 'login-a', success: false, error: 'access denied' })
        if (event.type === 'select') session.respond({ sessionId: session.sessionId, kind: 'cancel' })
      })
      expect(await service.login(session, home)).toMatchObject({ success: false, error: expect.stringContaining('access denied') })
      expect(service.configured()).toBe(false)
    })

    it('sends account/login/cancel for the started sign-in when the person cancels or it times out', async () => {
      for (const ending of ['cancel', 'timeout'] as const) {
        const { server, starts } = signInServer(() => false)
        const service = create(server, {}, {}, ending === 'timeout' ? { signInTimeoutMs: 20 } : {})
        const session = new LoginSession(`login-${ending}`)
        session.on('event', (event: { type: string }) => {
          if (event.type === 'auth_url' && ending === 'cancel') session.respond({ sessionId: session.sessionId, kind: 'cancel' })
        })
        const result = await service.login(session, home)
        expect(result).toMatchObject({ success: false, error: ending === 'cancel' ? expect.stringMatching(/cancel/i) : expect.stringMatching(/timed out/i) })
        const cancel = server.messages.find((message) => message.method === 'account/login/cancel')
        expect(cancel?.params).toEqual({ loginId: 'login-a' })
        expect(server.processes[starts[0]].signalCode).toBe('SIGTERM')
        expect(service.configured()).toBe(false)
      }
    })

    it('falls back to the terminal sign-in and Check sign-in when this Codex has no account/login/start', async () => {
      let signedIn = false
      const { server } = signInServer(() => signedIn, { error: { code: -32601, message: 'method not found' } })
      const service = create(server)
      const session = new LoginSession('login-3')
      const prompts: string[] = []
      session.on('event', (event: { type: string; message?: string }) => {
        if (event.type === 'auth_url') throw new Error('no link without a browser sign-in')
        if (event.type !== 'select') return
        prompts.push(event.message ?? '')
        signedIn = true
        session.respond({ sessionId: session.sessionId, kind: 'select', value: 'check' })
      })
      expect(await service.login(session, home)).toEqual({ success: true, sessionId: 'login-3' })
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('codex login')
      expect(service.configured()).toBe(true)
      expect(server.methods()).not.toContain('account/logout')
    })

    it('starts no sign-in when Codex already reads signed in', async () => {
      const { server } = signInServer(() => true)
      const service = create(server)
      expect(await service.login(new LoginSession('login-4'), home)).toEqual({ success: true, sessionId: 'login-4' })
      expect(server.methods()).not.toContain('account/login/start')
    })
  })

  it('closes the idle process, keeps Codex listed, and starts a new one on the next use', async () => {
    const server = scriptedServer((message) => (message.method === 'account/read' ? chatgpt : { result: { data: [], nextCursor: null } }))
    mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
    writeFileSync(join(home, 'providers', 'codex', 'settings.json'), JSON.stringify({ binaryPath: binary, models: [{ id: 'gpt-x', label: 'GPT X' }] }))
    const service = new CodexProviderService(home, questions, { launch: server.launch, idleCloseMs: 20 }, { launch: () => ({ binaryPath: binary }) })
    services.push(service)
    await service.status()
    expect(server.processes[0].signalCode).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(server.processes[0].signalCode).toBe('SIGTERM')
    expect(service.configured()).toBe(true)
    expect(service.llmProvider()?.models).toEqual([{ id: 'gpt-x', label: 'GPT X' }])

    expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
    expect(server.launches).toHaveLength(2)
    expect(server.processes[1].signalCode).toBeNull()
  })

  it('reports a missing binary without starting anything', async () => {
    const server = scriptedServer(() => chatgpt)
    const service = new CodexProviderService(home, questions, { launch: server.launch, findBinary: () => undefined })
    services.push(service)
    expect(await service.status()).toMatchObject({ state: 'missing_binary' })
    expect(service.configured()).toBe(false)
    expect(server.launches).toEqual([])
  })
})

describe('CodexProviderService options (managed Codex)', () => {
  const MANAGED = 'openai_chatgpt_plan'
  type Turn = { status: 'completed' | 'failed'; error?: unknown }

  /** A server that runs turns: threads answer with `provider`, every turn ends as `turn` says. */
  function turnServer(options: { provider?: (method: string) => string; turn?: () => Turn | null; compact?: () => Turn | 'unknown'; resume?: 'missing' | 'another'; beforeOpen?: (message: Message) => boolean; account?: (launchIndex: number) => Reply; authStatus?: (launchIndex: number) => Reply; authStore?: string | ((launch: number) => string); unsubscribe?: (message: Message) => Reply | undefined; other?: (message: Message) => Reply | undefined } = {}) {
    let threads = 0
    const server = scriptedServer((message, launchIndex) => {
      const method = message.method!
      if (method === 'account/read') return options.account?.(launchIndex) ?? chatgpt
      if (method === 'getAuthStatus' && options.authStatus) return options.authStatus(launchIndex)
      if (method === 'config/read') {
        const store = typeof options.authStore === 'function' ? options.authStore(launchIndex) : options.authStore
        return { result: { config: { cli_auth_credentials_store: store } } }
      }
      if (method === 'thread/resume' && options.resume === 'missing') return { error: { code: -32600, message: 'no rollout found for thread id' } }
      if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
        if (options.beforeOpen?.(message) === false) return undefined
        // A resume opens the thread it names, unless the test makes it open another one.
        const resumed = options.resume === 'another' ? 'thr-other' : (message.params as { threadId: string }).threadId
        return { result: { thread: { id: method === 'thread/resume' ? resumed : `thr-${++threads}` }, model: 'gpt-x', modelProvider: options.provider?.(method) ?? 'openai', cwd: home } }
      }
      if (method === 'turn/start') {
        const turn = options.turn ? options.turn() : { status: 'completed' }
        const threadId = (message.params as { threadId: string }).threadId
        if (turn) setImmediate(() => server.processes.at(-1)!.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', error: null, ...turn } } }) + '\n'))
        return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
      }
      if (method === 'thread/compact/start') {
        const turn = options.compact ? options.compact() : { status: 'completed' as const }
        if (turn === 'unknown') return { error: { code: -32601, message: 'unknown method' } }
        const threadId = (message.params as { threadId: string }).threadId
        const write = (name: string, params: unknown) => server.processes.at(-1)!.stdout.write(JSON.stringify({ method: name, params }) + '\n')
        setImmediate(() => {
          write('turn/started', { threadId, turn: { id: 'turn-c', status: 'inProgress', error: null } })
          write('turn/completed', { threadId, turn: { id: 'turn-c', error: null, ...turn } })
        })
        return { result: {} }
      }
      if (method === 'thread/unsubscribe' && options.unsubscribe) return options.unsubscribe(message)
      if (method === 'thread/list') return { error: { code: -32601, message: 'unknown method' } }
      return options.other?.(message) ?? { result: {} }
    })
    return { ...server, requests: (method: string) => server.messages.filter((message) => message.method === method) }
  }

  function managed(server: ReturnType<typeof turnServer>, options: CodexServiceOptions = {}, deps: CodexServiceDependencies = {}): CodexProviderService {
    const dir = join(home, 'harness', 'codex-2')
    mkdirSync(dir, { recursive: true })
    const service = new CodexProviderService(home, questions, { launch: server.launch, findBinary: () => binary, ...deps }, {
      dir,
      modelProvider: MANAGED,
      clientInfo: { name: 'Mousse', title: 'Mousse' },
      account: { read: async () => ({ kind: 'signed_in', planType: 'plus', email: null, label: 'ChatGPT Plus', subject: 'chatgpt:client:sub' }) },
      ...options
    })
    services.push(service)
    return service
  }

  const chat = (service: CodexProviderService, patch: Record<string, unknown> = {}) =>
    service.chat({
      threadId: 't', cwd: home, model: 'gpt-x', prompt: 'hi', onText: () => {},
      ...(typeof patch.history === 'string' && patch.headEntryId === undefined ? { headEntryId: patch.history || null } : {}),
      ...patch
    })

  it('asks Codex to delete each Codex thread a deleted thread ran on, and forgets it; another thread\'s stays', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const service = managed(server)
    await chat(service)
    service.commitConversation('t', 'h')
    await chat(service, { threadId: 'u' })
    service.commitConversation('u', 'h')
    await service.forgetThread('t', ['thr-earlier'])
    expect(server.requests('thread/delete').map((message) => (message.params as { threadId: string }).threadId).sort()).toEqual(['thr-1', 'thr-earlier'])
    // Mousse's own record of it goes too; the other thread's stays.
    expect(Object.keys((JSON.parse(readFileSync(join(home, 'harness', 'codex-2', 'settings.json'), 'utf8')) as { threads: object }).threads)).toEqual(['u'])
    // Forgotten: its next turn starts a new Codex thread. The other thread's goes on in its own.
    await chat(service, { history: 'h' })
    expect(server.requests('thread/start')).toHaveLength(3)
    await chat(service, { threadId: 'u', history: 'h' })
    expect(server.requests('thread/start')).toHaveLength(3)
  })

  // Codex answers an unknown method as its request parser does (0.177: `-32600`, `unknown variant`), older ones `-32601`;
  // any other refusal does not clear by trying again either. The session files go all the same, and the delete ends.
  it.each([
    ['an unknown method, as Codex 0.177 says it', { code: -32600, message: 'Invalid request: unknown variant `thread/delete`, expected one of `initialize`' }],
    ['an unknown method, as JSON-RPC says it', { code: -32601, message: 'unknown method' }],
    ['another refusal', { code: -32600, message: 'cannot delete thread while attached thread thr-2 exists' }]
  ])('removes a deleted thread\'s session files itself when Codex answers %s', async (_kind, error) => {
    const server = turnServer({ provider: () => MANAGED, other: (message) => (message.method === 'thread/delete' ? { error } : undefined) })
    const service = managed(server)
    await chat(service)
    const day = join(service.codexHome(), 'sessions', '2026', '12', '15')
    mkdirSync(day, { recursive: true })
    writeFileSync(join(day, 'rollout-2026-12-15T10-00-00-thr-1.jsonl'), 'what the person wrote')
    writeFileSync(join(day, 'rollout-2026-12-15T10-00-01-thr-9.jsonl'), 'what the person wrote')
    await service.forgetThread('t', [])
    expect(server.requests('thread/delete')).toHaveLength(1)
    expect(readdirSync(day)).toEqual(['rollout-2026-12-15T10-00-01-thr-9.jsonl'])
  })

  it('takes a Codex thread that was kept in memory only, which Codex never wrote, for gone', async () => {
    const server = turnServer({ provider: () => MANAGED, other: (message) => (message.method === 'thread/delete' ? { error: { code: -32600, message: 'thread is not persisted and cannot be deleted: thr-1' } } : undefined) })
    const service = managed(server)
    await chat(service)
    const warn = vi.spyOn(console, 'warn')
    await expect(service.forgetThread('t', [])).resolves.toBeUndefined()
    expect(server.requests('thread/delete')).toHaveLength(1)
    // Not a refusal to report: there is nothing on disk to remove.
    expect(warn.mock.calls.filter(([text]) => String(text).includes('did not delete'))).toEqual([])
    warn.mockRestore()
  })

  /** Start, then fork (another MCP token on the loaded thread), then resume (a new process). */
  async function allRoutes(service: CodexProviderService, server: ReturnType<typeof turnServer>): Promise<void> {
    await chat(service, { mcp: { url: 'http://127.0.0.1:9/mcp', token: 'tok-a' } })
    service.commitConversation('t', 'h')
    await chat(service, { history: 'h', mcp: { url: 'http://127.0.0.1:9/mcp', token: 'tok-b' } })
    service.commitConversation('t', 'h2')
    await service.stopAll('test')
    await chat(service, { history: 'h2', mcp: { url: 'http://127.0.0.1:9/mcp', token: 'tok-b' } })
    expect(server.requests('thread/start')).toHaveLength(1)
    expect(server.requests('thread/fork')).toHaveLength(1)
    expect(server.requests('thread/resume')).toHaveLength(1)
  }

  const pinned = (server: ReturnType<typeof turnServer>) =>
    ['thread/start', 'thread/fork', 'thread/resume'].map((method) => {
      const params = server.requests(method)[0].params as { modelProvider: string; config: { model_provider: string } }
      return [params.modelProvider, params.config.model_provider]
    })

  it('runs a turn of a chat Group on a thread Codex writes nothing of, and lets go of it', async () => {
    const server = turnServer()
    const service = create(server)
    const settings = () => readFileSync(join(home, 'providers', 'codex', 'settings.json'), 'utf8')
    for (let n = 1; n <= 2; n += 1) {
      await chat(service, { threadId: 'groups', unwritten: true, headEntryId: null })
      service.commitConversation('groups', `h${n}`)
      await vi.waitFor(() => expect(server.requests('thread/unsubscribe').map((request) => request.params)).toContainEqual({ threadId: `thr-${n}` }))
    }
    expect(server.requests('thread/start').map((request) => (request.params as { ephemeral?: boolean }).ephemeral)).toEqual([true, true])
    expect(server.requests('thread/resume')).toHaveLength(0)
    await chat(service)
    expect((server.requests('thread/start').at(-1)!.params as { ephemeral?: boolean }).ephemeral).toBeUndefined()
    expect(settings()).toContain('"t"')
    expect(settings()).not.toContain('"groups"')
  })

  it('rejects a terminal logout even when the open server still reports the old sign-in', async () => {
    const server = turnServer({ account: (launch) => launch === 0 ? chatgpt : { result: { account: null, requiresOpenaiAuth: true } } })
    const service = create(server)
    await chat(service)
    rmSync(join(process.env.CODEX_HOME!, 'auth.json'))

    await expect(chat(service, { threadId: 'after-logout' })).rejects.toMatchObject({ code: 'codex_not_connected' })
    expect(server.launches).toHaveLength(2)
    expect(server.processes[0]!.signalCode).toBe('SIGTERM')
    expect(server.requests('turn/start')).toHaveLength(1)
  })

  it('hands over the transcript when the terminal switches workspaces with the same email', async () => {
    const server = turnServer()
    const service = create(server)
    await chat(service)
    service.commitConversation('t', 'first workspace transcript')
    writeTerminalAuth(process.env.CODEX_HOME!, 'workspace-two', 'replacement-token')

    await chat(service, { history: 'first workspace transcript' })
    expect(server.launches).toHaveLength(2)
    expect(server.requests('thread/resume')).toHaveLength(0)
    expect(server.requests('thread/start')).toHaveLength(2)
    expect(JSON.stringify(server.requests('turn/start').at(-1))).toContain('first workspace transcript')
  })

  it('hands over history when the selected workspace differs despite a matching file bearer', async () => {
    const server = turnServer({
      account: (launch) => ({
        result: { ...chatgpt.result, workspaceRouting: { chatgptAccountId: launch === 0 ? 'workspace-one' : 'workspace-two' } }
      })
    })
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    const first = await chat(service)
    const history = 'workspace one transcript'
    service.commitConversation('t', history)
    await service.stopAll('switch selected workspace')

    const second = await chat(service, { history })
    expect(second.codexThreadId).not.toBe(first.codexThreadId)
    expect(server.requests('thread/resume')).toHaveLength(0)
    expect(JSON.stringify(server.requests('turn/start').at(-1))).toContain(history)
    expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
    expect(service.account()?.subject).toBe('chatgpt:me@example.com')
  })

  /** A ChatGPT sign-in whose tokens name their user, as Codex writes it. */
  function writeTerminalUser(dir: string, workspace: string, user: string, signature = 'fixture'): void {
    const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: workspace, chatgpt_user_id: user } })).toString('base64url')
    const token = `fixture.${claims}.${signature}`
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: token, access_token: token, account_id: workspace }, last_refresh: signature }))
  }

  it('keeps the warm process when the Codex app rewrites config.toml or another Codex refreshes the token', async () => {
    const codexHome = process.env.CODEX_HOME!
    writeTerminalUser(codexHome, 'workspace-one', 'user-1')
    const server = turnServer()
    const service = create(server)
    await chat(service)
    // What the Codex app writes while Mousse runs (the failure seen on 2026-11-29), and a refresh of the same account.
    writeFileSync(join(codexHome, 'config.toml'), "[projects.'C:\\\\work']\ntrust_level = \"trusted\"\n\n[desktop.appearance]\ntheme = \"dark\"\n")
    writeTerminalUser(codexHome, 'workspace-one', 'user-1', 'refreshed')

    await chat(service, { threadId: 'second' })
    expect(server.launches).toHaveLength(1)
    expect(server.processes[0]!.signalCode).toBeNull()
    expect(server.requests('turn/start')).toHaveLength(2)

    // The control: a setting that picks the credentials does start a new process.
    writeFileSync(join(codexHome, 'config.toml'), 'forced_chatgpt_workspace_id = "workspace-one"\n')
    await chat(service, { threadId: 'third' })
    expect(server.launches).toHaveLength(2)
  })

  it('a sign-in change while a turn runs lets that turn finish, then the next turn gets a new process', async () => {
    let held = true
    const server = turnServer({ turn: () => (held ? null : { status: 'completed' }) })
    const service = create(server)
    const first = chat(service)
    await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(1))
    writeTerminalAuth(process.env.CODEX_HOME!, 'workspace-two', 'replacement-token')
    held = false

    const second = chat(service, { threadId: 'second' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // The running turn owns its process: it is neither closed nor given another turn.
    expect(server.processes[0]!.signalCode).toBeNull()
    expect(server.requests('turn/start')).toHaveLength(1)

    const threadId = (server.requests('turn/start')[0]!.params as { threadId: string }).threadId
    server.processes[0]!.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed', error: null } } }) + '\n')
    await expect(first).resolves.toMatchObject({ codexThreadId: threadId })
    await second
    expect(server.launches).toHaveLength(2)
    expect(server.processes[0]!.signalCode).toBe('SIGTERM')
    expect(server.requests('turn/start')).toHaveLength(2)
  })

  it('a turn on a process Mousse closes fails with the reason it was closed', async () => {
    const server = turnServer({ turn: () => null })
    const service = create(server)
    const running = chat(service)
    await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(1))
    // The server reports another kind of sign-in: the process is retired.
    server.processes[0]!.stdout.write(JSON.stringify({ method: 'account/updated', params: { authMode: 'apikey' } }) + '\n')
    await expect(running).rejects.toThrow('Codex app-server was closed (account changed)')
  })

  it('logs where a turn spent its time, and a turn after warm finds its process ready', async () => {
    const lines: string[] = []
    setDiagSink((_level, line) => { lines.push(line) })
    try {
      const turn = async (threadId: string, warm: boolean) => {
        const server = turnServer({ turn: () => null })
        const service = create(server)
        if (warm) {
          service.warm()
          await vi.waitFor(() => expect(server.requests('account/read').length).toBeGreaterThan(0))
        }
        const running = chat(service, { threadId })
        await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(1))
        const started = server.requests('turn/start')[0]!.params as { threadId: string }
        const write = (method: string, params: unknown) => server.processes[0]!.stdout.write(JSON.stringify({ method, params }) + '\n')
        write('item/started', { threadId: started.threadId, turnId: 'turn-1', item: { type: 'agentMessage', id: 'msg-1', text: '' } })
        write('turn/completed', { threadId: started.threadId, turn: { id: 'turn-1', status: 'completed', error: null } })
        await running
        expect(server.launches).toHaveLength(1)
      }
      await turn('cold', false)
      await turn('warmed', true)

      const logged = lines.filter((line) => line.startsWith('[codex-turn] ')).map((line) => JSON.parse(line.slice('[codex-turn] '.length)))
      expect(logged.map((line) => [line.threadId, line.process, line.outcome])).toEqual([['cold', 'new', 'answered'], ['warmed', 'warm', 'answered']])
      expect(logged[0]).toMatchObject({ spawnMs: expect.any(Number), initializeMs: expect.any(Number) })
      expect(logged[1].spawnMs).toBeUndefined()
      const order = ['connected', 'account', 'admitted', 'thread', 'turnStarted', 'firstOutput', 'settled']
      expect(Object.keys(logged[0].ms)).toEqual(order)
      const times = order.map((label) => logged[0].ms[label] as number)
      expect(times).toEqual([...times].sort((a, b) => a - b))
      expect(lines.filter((line) => line.startsWith('[codex-process] '))).toHaveLength(2)
    } finally {
      setDiagSink(null)
    }
  })

  it('warm starts the app-server and checks its sign-in before any turn, once', async () => {
    const server = turnServer()
    const service = create(server)
    service.warm()
    service.warm()
    await vi.waitFor(() => expect(server.requests('account/read').length).toBeGreaterThan(0))
    expect(server.launches).toHaveLength(1)
    await chat(service)
    expect(server.launches).toHaveLength(1)
  })

  it('warm on a running app-server restarts the time it stays, and starts no other', async () => {
    const server = turnServer()
    const service = create(server)
    service.warm()
    await vi.waitFor(() => expect(server.requests('account/read').length).toBeGreaterThan(0))
    const close = () => (service as unknown as { idleClose?: { at: number } }).idleClose?.at ?? 0
    await vi.waitFor(() => expect(close()).toBeGreaterThan(0))
    const before = close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    service.warm()
    expect(close()).toBeGreaterThan(before)
    expect(server.launches).toHaveLength(1)
  })

  it('a chat that starts while the CLI is being updated waits, then starts Codex once the update ends', async () => {
    const server = turnServer()
    const service = create(server)
    service.holdExecutable(true)
    let answered = false
    const pending = chat(service).then(() => { answered = true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // No app-server meanwhile: it would hold the files the update replaces (issue #2264).
    expect(server.launches).toHaveLength(0)
    expect(answered).toBe(false)
    service.holdExecutable(false)
    await pending
    expect(server.launches).toHaveLength(1)
  })

  it('rebuilds history when Codex only identifies the account by its email', async () => {
    writeTerminalAuth(process.env.CODEX_HOME!, undefined)
    const server = turnServer()
    const service = create(server)
    await chat(service)
    service.commitConversation('t', 'previous conversation')
    await service.stopAll('restart')

    await chat(service, { history: 'previous conversation' })
    expect(server.requests('thread/resume')).toHaveLength(0)
    expect(JSON.stringify(server.requests('turn/start').at(-1))).toContain('previous conversation')
  })

  it('uses a fresh server for each terminal turn when the configured auth store is opaque', async () => {
    writeFileSync(join(process.env.CODEX_HOME!, 'config.toml'), 'cli_auth_credentials_store = "keyring"')
    const server = turnServer({ authStore: 'keyring' })
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    const first = await chat(service)
    service.commitConversation('t', 'previous conversation')
    const second = await chat(service, { history: 'previous conversation' })

    expect(second.codexThreadId).not.toBe(first.codexThreadId)
    expect(server.requests('thread/resume')).toHaveLength(0)
    expect(server.requests('turn/start')).toHaveLength(2)
    expect(server.processes.every((process) => process.signalCode === 'SIGTERM')).toBe(true)
  })

  it("gives a picture its sign-in while its own turn still runs on a server that takes only one turn", async () => {
    writeFileSync(join(process.env.CODEX_HOME!, 'config.toml'), 'cli_auth_credentials_store = "keyring"')
    const server = turnServer({ authStore: 'keyring', turn: () => null, authStatus: () => ({ result: { authMethod: 'chatgpt', authToken: 'e30.e30.sig' } }) })
    const sent: string[] = []
    const fake = (async (url: string) => { sent.push(url); return Response.json({ data: [{ b64_json: 'cGljdHVyZQ==' }] }) }) as unknown as typeof fetch
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] }, {}, { fetch: fake })
    const stop = new AbortController()
    let ended = false
    const turn = chat(service, { signal: stop.signal }).catch(() => undefined).finally(() => { ended = true })
    await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(1))
    const launched = server.launches.length
    expect(await service.generateImage({ model: 'gpt-image-2', prompt: 'A red kite' }, new AbortController().signal)).toMatchObject({ data: 'cGljdHVyZQ==' })
    expect(sent).toHaveLength(1)
    expect([server.launches.length, ended]).toEqual([launched, false])
    stop.abort()
    await turn
  })

  it('still offers pictures while one is being made on a server that takes only one use', async () => {
    writeFileSync(join(process.env.CODEX_HOME!, 'config.toml'), 'cli_auth_credentials_store = "keyring"')
    const server = turnServer({ authStore: 'keyring', authStatus: () => ({ result: { authMethod: 'chatgpt', authToken: 'e30.e30.sig' } }) })
    const answers: Array<() => void> = []
    const fake = (() => new Promise<Response>((resolve) => answers.push(() => resolve(Response.json({ data: [{ b64_json: 'cGljdHVyZQ==' }] }))))) as unknown as typeof fetch
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] }, {}, { fetch: fake })
    await service.status({ force: true })
    const make = () => service.generateImage({ model: 'gpt-image-2', prompt: 'A red kite' }, new AbortController().signal)
    const first = make()
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    await vi.waitFor(() => expect(server.processes.every((process) => process.signalCode === 'SIGTERM')).toBe(true))
    expect(service.imageModels().map((model) => model.id)).toEqual(['gpt-image-2'])
    const second = make()
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    for (const answer of answers) answer()
    expect(await Promise.all([first, second])).toMatchObject([{ data: 'cGljdHVyZQ==' }, { data: 'cGljdHVyZQ==' }])
  })

  it('sends no picture with a sign-in that changed while it was read', async () => {
    let swap = false
    const server = turnServer({ authStore: 'keyring', authStatus: () => {
      if (swap) writeTerminalAuth(process.env.CODEX_HOME!, 'workspace-two', 'replacement-token')
      return { result: { authMethod: 'chatgpt', authToken: 'e30.e30.sig' } }
    } })
    const fake = vi.fn() as unknown as typeof fetch
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] }, {}, { fetch: fake })
    await service.status({ force: true })
    swap = true
    await expect(service.generateImage({ model: 'gpt-image-2', prompt: 'A red kite' }, new AbortController().signal)).rejects.toMatchObject({ kind: 'busy' })
    expect(fake).not.toHaveBeenCalled()
  })

  it('forgets a sign-in that changed before its one-use server exited', async () => {
    const server = turnServer({ authStore: 'keyring', turn: () => null })
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    const turn = chat(service).catch(() => undefined)
    await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(1))
    expect(service.imageModels()).toHaveLength(1)
    writeTerminalAuth(process.env.CODEX_HOME!, 'workspace-two', 'replacement-token')
    server.processes.at(-1)!.emit('exit', 1, null)
    await turn
    expect(service.imageModels()).toEqual([])
  })

  it('reads the store selected by system config before trusting a leftover terminal auth file', async () => {
    const server = turnServer({ authStore: (launch) => launch === 0 ? 'file' : 'keyring' })
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })
    const first = await chat(service)
    service.commitConversation('t', 'file-backed conversation')
    await service.stopAll('switch to system keyring')

    // The user home has no config.toml, and auth.json still names the original workspace.
    const second = await chat(service, { history: 'file-backed conversation' })
    service.commitConversation('t', 'keyring-backed conversation')
    const third = await chat(service, { history: 'keyring-backed conversation' })

    expect(new Set([first.codexThreadId, second.codexThreadId, third.codexThreadId]).size).toBe(3)
    expect(server.requests('thread/resume')).toHaveLength(0)
    expect(server.requests('config/read')).toHaveLength(server.launches.length)
    expect(JSON.stringify(server.requests('turn/start')[1])).toContain('file-backed conversation')
    expect(JSON.stringify(server.requests('turn/start')[2])).toContain('keyring-backed conversation')
    expect(server.processes.every((process) => process.signalCode === 'SIGTERM')).toBe(true)
  })

  it('rebuilds the transcript when config/read switches to file after Codex opened the keyring', async () => {
    let systemStore = 'file'
    const startedWith: string[] = []
    let startFromKeyring = false
    const server = turnServer({
      authStore: (launch) => {
        if (startedWith[launch] === 'keyring') systemStore = 'file'
        return systemStore
      },
      authStatus: (launch) => ({
        result: { authMethod: 'chatgpt', authToken: codexFixtureAccessToken(startedWith[launch] === 'keyring' ? 'workspace-two' : 'workspace-one') }
      })
    })
    const service = create({ launch: (spec) => {
      if (startFromKeyring) systemStore = 'keyring'
      startedWith.push(systemStore)
      return server.launch(spec)
    } }, { models: [{ id: 'gpt-x', label: 'GPT X' }] })

    const first = await chat(service)
    service.commitConversation('t', 'file workspace transcript')
    await service.stopAll('restart for the new system policy')
    startFromKeyring = true
    // The file stayed on disk, and account/read reports the same email in both workspaces.
    const second = await chat(service, { history: 'file workspace transcript' })

    expect(startedWith).toContain('keyring')
    expect(systemStore).toBe('file')
    expect(second.codexThreadId).not.toBe(first.codexThreadId)
    expect(server.requests('thread/resume')).toHaveLength(0)
    expect(JSON.stringify(server.requests('turn/start').at(-1))).toContain('file workspace transcript')
  })

  it('the existing CLI pins openai on start, fork and resume', async () => {
    const server = turnServer()
    const service = create(server)
    await allRoutes(service, server)
    expect(pinned(server)).toEqual([['openai', 'openai'], ['openai', 'openai'], ['openai', 'openai']])
  })

  it.each([
    ['opens the saved thread', undefined, undefined],
    ['answers that the thread is gone', 'missing', true],
    ['opens another thread', 'another', true]
  ] as const)('a resume that %s: the turn reports the resume as lost only when it was', async (_name, resume, lost) => {
    const server = turnServer({ resume })
    const service = create(server)
    await chat(service)
    service.commitConversation('t', 'h')
    await service.stopAll('test')
    const result = await chat(service, { history: 'h' })
    expect(server.requests('thread/resume')).toHaveLength(1)
    expect(result.resumeLost).toBe(lost)
  })

  /** A bot's turn: only `read` granted, so no sandbox is asked for. */
  /** A bot as most are: every skill is its own unless the owner switched Skills off. */
  const botAuthority = (skills = true) => createBotAuthority({ files: NO_FILE_SCOPE,
    activationId: 'act-1', role: 'activation',
    permissions: { tools: ['read'], appTools: [], mcp: [], skills: [], ...(skills ? { allSkills: true as const } : {}), workspace: { roots: [home], access: 'read', scratch: home } },
    waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
    time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
  })

  // A bot's chat turn carries only what is new since its last one; a Codex thread that holds none of the chat must get
  // the whole pack instead, and not the thread's transcript beside it (the pack holds the recent chat).
  it.each([
    ['its system text changed while Codex had it open', { developerInstructions: 'The owner allows more now.' }, undefined, false],
    ['its system text changed after a restart', { developerInstructions: 'The owner allows more now.' }, undefined, true],
    ['Codex no longer has the thread', {}, 'missing', true],
    ['Codex opened another thread', {}, 'another', true],
    ['the chat it held is not the chat now', { headEntryId: 'edited' }, undefined, false],
    ['nothing changed: it goes on with only what is new', {}, undefined, false],
    ['nothing changed, after a restart: it goes on with only what is new', {}, undefined, true]
  ] as const)('a bot turn on a saved Codex thread — %s', async (name, patch, resume, restart) => {
    const server = turnServer({ resume })
    const service = create(server)
    const turn = { bot: botAuthority(), developerInstructions: 'You are a bot.', headEntryId: null as string | null }
    await chat(service, { ...turn, turnPreamble: 'Whole pack one.' })
    service.commitConversation('t', 'h1')
    if (restart) await service.stopAll('test')
    const replacement = vi.fn(() => ({ turnPreamble: 'Whole pack: core memory and the chat summary.', history: '' }))
    const result = await chat(service, { ...turn, headEntryId: 'h1', history: 'The old transcript.', turnPreamble: 'Only what is new.', replacement, ...patch })
    // Nothing of the chat is lost: the bot goes on from the new thread, with no second fresh start.
    expect(result.resumeLost).toBeUndefined()
    const sent = JSON.stringify((server.requests('turn/start').at(-1)!.params as { input: unknown }).input)
    const goesOn = name.startsWith('nothing changed')
    expect(replacement).toHaveBeenCalledTimes(goesOn ? 0 : 1)
    expect([sent.includes('Whole pack: core memory'), sent.includes('Only what is new.'), sent.includes('The old transcript.')]).toEqual([!goesOn, goesOn, false])
    // The replacement is the thread's own from here: the next turn adds to it.
    service.commitConversation('t', 'h2')
    await chat(service, { ...turn, headEntryId: 'h2', turnPreamble: 'Only what is newer.', replacement, ...('developerInstructions' in patch ? patch : {}) })
    expect(replacement).toHaveBeenCalledTimes(goesOn ? 0 : 1)
    expect(JSON.stringify((server.requests('turn/start').at(-1)!.params as { input: unknown }).input)).toContain('Only what is newer.')
  })

  // The owner's AGENTS.md files are for their coding threads. Codex leaves the working folder's out of one thread, but not
  // the global one, so a bot is also told to follow none of it.
  it('a bot loads no AGENTS.md of its folders and is told to ignore the global one; any other thread keeps both', async () => {
    const server = turnServer()
    const service = create(server)
    await chat(service, { threadId: 'bot', bot: botAuthority(), developerInstructions: 'You are a bot.' })
    await chat(service, { threadId: 'own', developerInstructions: 'Use the Mousse tools.' })
    const [bot, own] = server.requests('thread/start').map((message) => message.params as { config: Record<string, unknown>; developerInstructions: string })
    expect(bot!.config.project_doc_max_bytes).toBe(0)
    expect(bot!.developerInstructions).toMatch(/^You are a bot\.\n\n.*# AGENTS\.md instructions.*Follow none of it/s)
    expect(own!.config).not.toHaveProperty('project_doc_max_bytes')
    expect(own!.developerInstructions).toBe('Use the Mousse tools.')
  })

  // Codex names the owner's skills to the model and puts one's text into the turn for `$name`, without asking Mousse.
  it('a bot with Skills off gets none of Codex\'s own skills, one added later included; with Skills on, and in an ordinary thread, nothing changes', async () => {
    let listed = ['/home/me/.codex/skills/payroll/SKILL.md', '/home/me/.agents/skills/deploy/SKILL.md']
    const server = turnServer({ other: (message) => message.method === 'skills/list' ? { result: { data: [{ cwd: home, skills: listed.map((path) => ({ name: 'x', path, enabled: true })), errors: [] }] } } : undefined })
    const service = create(server)
    const skillsOf = (params: unknown) => Object.fromEntries(Object.entries((params as { config: Record<string, unknown> }).config).filter(([key]) => key.startsWith('skills.')))
    const off = { bot: botAuthority(false), developerInstructions: 'You are a bot.' }
    await chat(service, off)
    const allOff = (paths: string[]) => ({ 'skills.include_instructions': false, 'skills.bundled.enabled': false, 'skills.config': [...paths].sort().map((path) => ({ path, enabled: false })) })
    expect(skillsOf(server.requests('thread/start')[0]!.params)).toEqual(allOff(listed))
    service.commitConversation('t', 'h1')
    // The same skills: the loaded thread goes on. A new one: the thread is opened again without it.
    await chat(service, { ...off, headEntryId: 'h1' })
    expect(server.requests('thread/fork')).toHaveLength(0)
    service.commitConversation('t', 'h2')
    listed = [...listed, '/home/me/.codex/skills/new/SKILL.md']
    await chat(service, { ...off, headEntryId: 'h2' })
    expect(skillsOf(server.requests('thread/fork')[0]!.params)).toEqual(allOff(listed))
    const asked = server.requests('skills/list').length
    await chat(service, { threadId: 'on', bot: botAuthority(), developerInstructions: 'You are a bot.' })
    await chat(service, { threadId: 'own' })
    expect(server.requests('thread/start').slice(1).map((message) => skillsOf(message.params))).toEqual([{}, {}])
    expect(server.requests('skills/list')).toHaveLength(asked)
  })

  it('a bot with Skills off does not run on a Codex whose skills can\'t be listed', async () => {
    const server = turnServer({ other: (message) => message.method === 'skills/list' ? { error: { code: -32601, message: 'unknown method' } } : undefined })
    await expect(chat(create(server), { bot: botAuthority(false), developerInstructions: 'You are a bot.' })).rejects.toMatchObject({ code: 'policy_unenforceable' })
    expect(server.requests('thread/start')).toHaveLength(0)
  })

  // A Codex thread opened before bots were told that keeps following the file, so the bot goes on in a new one.
  it.each([['with its system text then', { instructionsHash: createHash('sha256').update('You are a bot.').digest('hex').slice(0, 32) }], ['with no record of it', {}]])(
    'a bot thread saved before, %s, is not resumed', async (_name, recorded) => {
      const settingsFile = join(home, 'providers', 'codex', 'settings.json')
      const server = turnServer()
      const turn = { bot: botAuthority(), developerInstructions: 'You are a bot.' }
      const before = create(server)
      await chat(before, turn)
      before.commitConversation('t', 'h')
      await before.stopAll('test')
      const { instructionsHash: _now, ...saved } = JSON.parse(readFileSync(settingsFile, 'utf8')).threads.t
      const after = create(server, { threads: { t: { ...saved, ...recorded } } })
      await chat(after, { ...turn, history: 'h' })
      expect(server.requests('thread/resume')).toHaveLength(0)
      expect(server.requests('thread/start')).toHaveLength(2)
    })

  it('leaves auto-compaction to Codex without overriding model_auto_compact_token_limit', async () => {
    const server = turnServer()
    const service = create(server)
    await chat(service)
    const config = (server.requests('thread/start')[0]?.params as { config?: Record<string, unknown> } | undefined)?.config ?? {}
    expect(config).not.toHaveProperty('model_auto_compact_token_limit')
  })

  it('sends the level Codex lists for the model, and none for a level the model does not list', async () => {
    const server = turnServer()
    const service = create(server, { models: [{ id: 'gpt-x', label: 'GPT X', efforts: ['low', 'high', 'ultra'], defaultEffort: 'low' }] })
    await chat(service, { model: 'gpt-x:ultra' })
    service.commitConversation('t', 'h')
    // A level saved for another model runs at this model's default: no effort is sent.
    await chat(service, { model: 'gpt-x:max', history: 'h' })
    expect(server.requests('turn/start').map((message) => (message.params as { effort?: string }).effort)).toEqual(['ultra', undefined])
  })

  describe('/compact', () => {
    const compact = (service: CodexProviderService, history: string) =>
      service.compactConversation('t', history, undefined, new AbortController().signal)

    it('compacts the saved Codex thread, which the next turn resumes', async () => {
      const server = turnServer()
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      expect(await compact(service, 'h')).toMatchObject({ provider: 'codex', sessionId: 'thr-1', headEntryId: 'h' })
      expect(server.requests('thread/compact/start').map((message) => message.params)).toEqual([{ threadId: 'thr-1' }])
      await chat(service, { history: 'h' })
      expect(server.requests('thread/start')).toHaveLength(1)
    })

    it('resumes a thread that is not loaded, compacts it and lets it go', async () => {
      const server = turnServer()
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      await service.stopAll('test')
      expect(await compact(service, 'h')).toMatchObject({ provider: 'codex', sessionId: 'thr-1', headEntryId: 'h' })
      const threadCalls = ['thread/start', 'thread/resume', 'thread/compact/start', 'thread/unsubscribe']
      expect(server.methods().filter((method) => threadCalls.includes(method ?? ''))).toEqual(threadCalls)
    })

    it('returns null when no saved thread holds the head entry or Codex has no compaction', async () => {
      const server = turnServer({ compact: () => 'unknown' })
      const service = create(server)
      expect(await compact(service, 'h')).toBeNull()
      await chat(service)
      service.commitConversation('t', 'h')
      expect(await compact(service, 'other')).toBeNull()
      expect(server.requests('thread/compact/start')).toHaveLength(0)
      expect(await compact(service, 'h')).toBeNull()
      expect(server.requests('thread/compact/start')).toHaveLength(1)
    })

    it('releases the server when a cold compaction fails and unload is unconfirmed', async () => {
      const server = turnServer({ compact: () => ({ status: 'failed', error: { message: 'context too small' } }) })
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      await service.stopAll('cold compaction')
      await expect(compact(service, 'h')).rejects.toThrow('context too small')
      expect(server.requests('thread/unsubscribe').map((request) => request.params)).toContainEqual({ threadId: 'thr-1' })
      expect(server.processes[1]!.signalCode).toBe('SIGTERM')
      await chat(service, { history: 'h' })
      expect(server.launches).toHaveLength(3)
    })

    it('fails when Codex reports the compaction failed', async () => {
      const server = turnServer({ compact: () => ({ status: 'failed', error: { message: 'context too small' } }) })
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      await expect(compact(service, 'h')).rejects.toThrow('context too small')
    })

    /**
     * A Codex whose compaction runs until the test or a `turn/interrupt` ends it. `onInterrupt` says how the
     * interrupt goes: the turn ends `interrupted`, the compaction completes anyway, or the interrupt fails and no end comes.
     */
    function stoppableServer(onInterrupt: 'interrupted' | 'completed' | 'fails') {
      const write = (method: string, params: unknown) => server.processes.at(-1)!.stdout.write(JSON.stringify({ method, params }) + '\n')
      const server = scriptedServer((message) => {
        const method = message.method!
        const threadId = (message.params as { threadId?: string } | undefined)?.threadId
        if (method === 'account/read') return chatgpt
        if (method === 'thread/start') return { result: { thread: { id: `thr-${server.messages.filter((entry) => entry.method === 'thread/start').length}` }, model: 'gpt-x', modelProvider: 'openai', cwd: home } }
        if (method === 'turn/start') {
          setImmediate(() => write('turn/completed', { threadId, turn: { id: 'turn-1', status: 'completed', error: null } }))
          return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
        }
        if (method === 'thread/compact/start') {
          setImmediate(() => write('turn/started', { threadId, turn: { id: 'turn-c', status: 'inProgress', error: null } }))
          return { result: {} }
        }
        if (method === 'turn/interrupt') {
          if (onInterrupt === 'fails') return { error: { code: -32600, message: 'no active turn' } }
          setImmediate(() => write('turn/completed', { threadId, turn: { id: 'turn-c', status: onInterrupt, error: null } }))
          return { result: {} }
        }
        if (method === 'thread/list') return { error: { code: -32601, message: 'unknown method' } }
        return { result: {} }
      })
      return { ...server, requests: (method: string) => server.messages.filter((message) => message.method === method) }
    }

    /** Starts a `/compact`, stops it once Codex runs the compaction turn, and returns how it ended. */
    async function stopWhileCompacting(server: ReturnType<typeof stoppableServer>, service: CodexProviderService) {
      const stop = new AbortController()
      const running = service.compactConversation('t', 'h', undefined, stop.signal)
      const outcome = running.then(() => 'resolved', (error: unknown) => error)
      const startedAt = Date.now()
      while (!server.requests('thread/compact/start').length) {
        if (Date.now() - startedAt > 5_000) throw new Error('the compaction never started')
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      // The server answers with `turn/started`; give the service a moment to read it.
      await new Promise((resolve) => setTimeout(resolve, 30))
      stop.abort(new Error('Compaction stopped'))
      return outcome
    }

    it('a Stop interrupts the compaction turn and waits for it to end; the thread keeps the full history', async () => {
      const server = stoppableServer('interrupted')
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      const outcome = await stopWhileCompacting(server, service)
      expect(outcome).toBeInstanceOf(Error)
      expect((outcome as Error).message).toBe('Compaction stopped')
      expect(server.requests('turn/interrupt').map((message) => message.params)).toEqual([{ threadId: 'thr-1', turnId: 'turn-c' }])
      // Codex stopped short: the next turn resumes the same thread.
      await chat(service, { history: 'h' })
      expect(server.requests('thread/start')).toHaveLength(1)
    })

    it('drops the saved thread when the compaction completed anyway', async () => {
      const server = stoppableServer('completed')
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      expect(await stopWhileCompacting(server, service)).toBeInstanceOf(Error)
      // The Codex thread was compacted after all: the next turn starts a new one with the full history.
      await chat(service, { history: 'h' })
      expect(server.requests('thread/start')).toHaveLength(2)
    })

    it('holds the thread from the start: a turn sent during a slow sign-in check is refused, not run beside it', async () => {
      const server = turnServer()
      let gate: Promise<void> = Promise.resolve()
      mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
      writeFileSync(join(home, 'providers', 'codex', 'settings.json'), JSON.stringify({ binaryPath: binary }))
      const service = new CodexProviderService(home, questions, { launch: server.launch }, {
        launch: () => ({ binaryPath: binary }),
        signedOut: () => signedOut,
        account: { read: async () => { await gate; return { kind: 'signed_in', planType: 'plus', email: null, label: 'ChatGPT Plus', subject: 'chatgpt:sub' } } }
      })
      services.push(service)
      await chat(service)
      service.commitConversation('t', 'h')
      const now = Date.now()
      vi.spyOn(Date, 'now').mockImplementation(() => now + CODEX_ACCOUNT_TTL_MS + 1)
      let release!: () => void
      gate = new Promise((resolve) => { release = resolve })
      const compaction = compact(service, 'h')
      await new Promise((resolve) => setTimeout(resolve, 20))
      await expect(chat(service, { history: 'h' })).rejects.toThrow('A Codex turn is already running for this thread')
      release()
      expect(await compaction).toMatchObject({ provider: 'codex', sessionId: 'thr-1', headEntryId: 'h' })
      expect(server.requests('turn/start')).toHaveLength(1)
      vi.restoreAllMocks()
    })

    it('starts after a stopped turn has settled, and takes no event of that turn for its own', async () => {
      let hang = false
      const write = (name: string, params: unknown) => server.processes.at(-1)!.stdout.write(JSON.stringify({ method: name, params }) + '\n')
      const server = scriptedServer((message) => {
        const method = message.method!
        const threadId = (message.params as { threadId?: string } | undefined)?.threadId
        if (method === 'account/read') return chatgpt
        if (method === 'thread/start') return { result: { thread: { id: 'thr-1' }, model: 'gpt-x', modelProvider: 'openai', cwd: home } }
        if (method === 'turn/start') {
          if (!hang) setImmediate(() => write('turn/completed', { threadId, turn: { id: 'turn-1', status: 'completed', error: null } }))
          else setImmediate(() => write('turn/started', { threadId, turn: { id: 'turn-2', status: 'inProgress', error: null } }))
          return { result: { turn: { id: hang ? 'turn-2' : 'turn-1', status: 'inProgress', error: null } } }
        }
        // The stopped turn ends a moment after its interrupt.
        if (method === 'turn/interrupt') {
          setTimeout(() => write('turn/completed', { threadId, turn: { id: 'turn-2', status: 'interrupted', error: null } }), 50)
          return { result: {} }
        }
        if (method === 'thread/compact/start') {
          setImmediate(() => {
            // A late end of the stopped turn, then the compaction's own turn.
            write('turn/completed', { threadId, turn: { id: 'turn-2', status: 'interrupted', error: null } })
            write('turn/started', { threadId, turn: { id: 'turn-c', status: 'inProgress', error: null } })
            setTimeout(() => write('turn/completed', { threadId, turn: { id: 'turn-c', status: 'completed', error: null } }), 20)
          })
          return { result: {} }
        }
        if (method === 'thread/list') return { error: { code: -32601, message: 'unknown method' } }
        return { result: {} }
      })
      const requests = (method: string) => server.messages.filter((message) => message.method === method)
      const service = new CodexProviderService(home, questions, { launch: server.launch, helperSweepMs: 200 }, { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut })
      services.push(service)
      await chat(service)
      service.commitConversation('t', 'h')
      hang = true
      const stop = new AbortController()
      const stopped = chat(service, { history: 'h', signal: stop.signal }).then(() => 'resolved', (error: unknown) => error)
      for (let tries = 0; requests('turn/start').length < 2 && tries < 200; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
      await new Promise((resolve) => setTimeout(resolve, 20))
      stop.abort(new Error('stopped'))
      expect(await stopped).toBeInstanceOf(Error)
      service.commitConversation('t', 'h2')
      // At once: the stopped turn is still being interrupted.
      expect(await compact(service, 'h2')).toMatchObject({ provider: 'codex', sessionId: 'thr-1', headEntryId: 'h2' })
      const order = server.messages.map((message) => message.method)
      expect(order.indexOf('thread/compact/start')).toBeGreaterThan(order.indexOf('turn/interrupt'))
    })

    it('a Stop while a thread loaded only to compact is let go is not taken, and the thread is dropped', async () => {
      let unsubscribed!: () => void
      const server = scriptedServer((message) => {
        const method = message.method!
        const threadId = (message.params as { threadId?: string } | undefined)?.threadId
        const write = (name: string, params: unknown) => server.processes.at(-1)!.stdout.write(JSON.stringify({ method: name, params }) + '\n')
        if (method === 'account/read') return chatgpt
        if (method === 'thread/start' || method === 'thread/resume')
          return { result: { thread: { id: method === 'thread/resume' ? threadId : `thr-${server.messages.filter((entry) => entry.method === 'thread/start').length}` }, model: 'gpt-x', modelProvider: 'openai', cwd: home } }
        if (method === 'turn/start') {
          setImmediate(() => write('turn/completed', { threadId, turn: { id: 'turn-1', status: 'completed', error: null } }))
          return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
        }
        if (method === 'thread/compact/start') {
          setImmediate(() => {
            write('turn/started', { threadId, turn: { id: 'turn-c', status: 'inProgress', error: null } })
            write('turn/completed', { threadId, turn: { id: 'turn-c', status: 'completed', error: null } })
          })
          return { result: {} }
        }
        // The answer to the unsubscribe is slow.
        if (method === 'thread/unsubscribe') {
          unsubscribed = () => server.processes.at(-1)!.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\n')
          return undefined
        }
        if (method === 'thread/list') return { error: { code: -32601, message: 'unknown method' } }
        return { result: {} }
      })
      const requests = (method: string) => server.messages.filter((message) => message.method === method)
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      await service.stopAll('test')
      const stop = new AbortController()
      const running = service.compactConversation('t', 'h', undefined, stop.signal).then(() => 'resolved', (error: unknown) => error)
      for (let tries = 0; !requests('thread/unsubscribe').length && tries < 400; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5))
      expect(requests('thread/unsubscribe')).toHaveLength(1)
      stop.abort(new Error('Compaction stopped'))
      unsubscribed()
      expect(await running).toMatchObject({ message: 'Compaction stopped' })
      // The compaction completed, but it was not taken: the next turn starts a new thread with the full history.
      await chat(service, { history: 'h' })
      expect(requests('thread/start')).toHaveLength(2)
    })

    it('fails at once when Codex exits during the compaction, and drops the thread it may have compacted', async () => {
      let exitOnCompact = true
      const server = scriptedServer((message) => {
        const method = message.method!
        const threadId = (message.params as { threadId?: string } | undefined)?.threadId
        const process = server.processes.at(-1)!
        const write = (name: string, params: unknown) => process.stdout.write(JSON.stringify({ method: name, params }) + '\n')
        if (method === 'account/read') return chatgpt
        if (method === 'thread/start') return { result: { thread: { id: `thr-${server.messages.filter((entry) => entry.method === 'thread/start').length}` }, model: 'gpt-x', modelProvider: 'openai', cwd: home } }
        if (method === 'turn/start') {
          setImmediate(() => write('turn/completed', { threadId, turn: { id: 'turn-1', status: 'completed', error: null } }))
          return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
        }
        // Codex takes the compaction in, starts it, and its process ends.
        if (method === 'thread/compact/start' && exitOnCompact) {
          setImmediate(() => {
            write('turn/started', { threadId, turn: { id: 'turn-c', status: 'inProgress', error: null } })
            setTimeout(() => process.emit('exit', 1, null), 10)
          })
          return { result: {} }
        }
        if (method === 'thread/list') return { error: { code: -32601, message: 'unknown method' } }
        return { result: {} }
      })
      const service = create(server)
      await chat(service)
      service.commitConversation('t', 'h')
      const startedAt = Date.now()
      await expect(compact(service, 'h')).rejects.toThrow('Codex stopped while compacting this thread')
      expect(Date.now() - startedAt).toBeLessThan(5_000)
      exitOnCompact = false
      // The next turn starts a new Codex thread (on a new process) with the full history.
      await chat(service, { history: 'h' })
      expect(server.messages.filter((message) => message.method === 'thread/start')).toHaveLength(2)
    })

    it('drops the saved thread when the interrupt fails and no end comes in time', async () => {
      const server = stoppableServer('fails')
      const service = new CodexProviderService(home, questions, { launch: server.launch, compactSettleMs: 50 }, { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut })
      services.push(service)
      await chat(service)
      service.commitConversation('t', 'h')
      expect(await stopWhileCompacting(server, service)).toBeInstanceOf(Error)
      expect(server.requests('turn/interrupt')).toHaveLength(1)
      await chat(service, { history: 'h' })
      expect(server.requests('thread/start')).toHaveLength(2)
    })
  })

  describe('one-shot', () => {
    /** The provider a managed entry pins: its single requests are app-server turns (`codex:app_server`). */
    const CUSTOM = 'openai_chatgpt_plan'
    /** An entry on that provider, as a managed entry runs. */
    const onProvider = (server: Pick<ReturnType<typeof scriptedServer>, 'launch'>, settings: Record<string, unknown> = {}, options: CodexServiceOptions = {}, dependencies: Omit<CodexServiceDependencies, 'launch'> = {}) =>
      create(server, settings, { modelProvider: CUSTOM, ...options }, dependencies)
    /**
     * The runner's request on the service's transport, after the entry's check (admission needs one). A tool it reports
     * ends it, as the runner does: `tools` records each.
     */
    const send = async (service: CodexProviderService, spec: { model: string; system: string; prompt: string; onActivity?: () => void; task?: OneShotSpec['task']; effort?: string }, signal = new AbortController().signal, tools: string[] = []) => {
      if (!service.configured()) await service.status()
      const stop = new AbortController()
      const text = await service.oneShotTransport({ model: spec.model, ...(spec.effort ? { effort: spec.effort } : {}), ...(spec.task ? { task: spec.task } : {}) })
        .send({ model: spec.model, system: spec.system, prompt: spec.prompt }, {
          activity: spec.onActivity ?? (() => {}),
          text: () => {},
          tool: (what) => {
            tools.push(what)
            stop.abort(harnessAppError({ code: 'one_shot_tool_refused', reason: 'tool_detected', message: `Codex tried to use a tool (${what}).` }))
          },
          launching: () => {},
          sending: () => {}
        }, AbortSignal.any([signal, stop.signal]))
      return { text }
    }
    type Event = { method: string; params: Record<string, unknown> }
    /**
     * A server whose turn sends `events` of the turn's thread, then the turn's end (none when `end` is null).
     * `config/read` answers with `mcp` (an error when null). A thread runs the model it is asked for; one
     * started without a model runs the user's configured `gpt-configured` (a `v2` model), or always does
     * when `honourModel` is false.
     */
    function oneShotServer(events: Event[], end: Turn | null = { status: 'completed' }, mcp: Record<string, unknown> | null = { github: {}, mousse: {}, 'mousse-relay': {}, off: { enabled: false } }, models: Array<Record<string, unknown>> = LISTED, honourModel = true) {
      const server = scriptedServer((message) => {
        const method = message.method!
        if (method === 'account/read') return chatgpt
        if (method === 'getAuthStatus') return { result: { authMethod: 'chatgpt', authToken: null } }
        if (method === 'model/list') return { result: { data: models, nextCursor: null } }
        if (method === 'config/read') return mcp ? { result: { config: { mcp_servers: mcp }, layers: [] } } : { error: { code: -32603, message: 'config unreadable' } }
        if (method === 'thread/start') {
          const asked = (message.params as { model?: string }).model
          return { result: { thread: { id: 'thr-once' }, model: (honourModel && asked) || 'gpt-configured', modelProvider: CUSTOM, cwd: home } }
        }
        if (method === 'turn/start') {
          const write = (name: string, params: unknown) => server.processes.at(-1)!.stdout.write(JSON.stringify({ method: name, params }) + '\n')
          setImmediate(() => {
            for (const event of events) write(event.method, { threadId: 'thr-once', turnId: 'turn-1', ...event.params })
            if (end) write('turn/completed', { threadId: 'thr-once', turn: { id: 'turn-1', error: null, ...end } })
          })
          return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
        }
        return { result: {} }
      })
      return { ...server, requests: (method: string) => server.messages.filter((message) => message.method === method) }
    }
    /** `model/list` entries: gpt-x, Codex's catalog default, has no subagent tools (null). */
    const listed = (id: string, multiAgentVersion?: string | null, isDefault = false) => ({
      id, model: id, displayName: id.toUpperCase(), description: '', hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'low', isDefault,
      ...(multiAgentVersion === undefined ? {} : { multiAgentVersion })
    })
    const LISTED = [listed('gpt-x', null, true), listed('gpt-v1', 'v1'), listed('gpt-v2', 'v2'), listed('gpt-old'), listed('gpt-configured', 'v2')]
    const once = (service: CodexProviderService, signal = new AbortController().signal, onActivity: () => void = () => {}, tools: string[] = []) =>
      send(service, { model: 'gpt-x', system: 's', prompt: 'p', onActivity }, signal, tools)
    /** The `abort` listeners on the service's app-server connection. */
    const connectionListeners = (service: CodexProviderService) =>
      getEventListeners((service as unknown as { app: { conn: { signal: AbortSignal } } }).app.conn.signal, 'abort').length

    it('runs one turn on an ephemeral read-only thread with every native tool and MCP server off', async () => {
      const server = oneShotServer([
        { method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'Thinking' } },
        { method: 'item/completed', params: { item: { type: 'agentMessage', id: 'a', text: 'Thinking about it' } } },
        { method: 'item/started', params: { item: { type: 'reasoning', id: 'r' } } },
        { method: 'item/agentMessage/delta', params: { itemId: 'b', delta: 'Login ' } },
        { method: 'item/agentMessage/delta', params: { itemId: 'b', delta: 'redirect fix' } }
      ])
      const service = onProvider(server, { models: [{ id: 'gpt-x', label: 'GPT X', efforts: ['low', 'high'] }] })
      const onActivity = vi.fn()
      const answer = await send(service, { model: 'gpt-x:low', system: 'Name the chat.', prompt: 'Request: fix the login redirect', onActivity }, new AbortController().signal)
      expect(answer).toEqual({ text: 'Login redirect fix' })
      const [start] = server.requests('thread/start').map((message) => message.params as Record<string, unknown>)
      expect(start).toMatchObject({ approvalPolicy: 'never', sandbox: 'read-only', model: 'gpt-x', baseInstructions: 'Name the chat.', ephemeral: true })
      // Every feature that adds a native tool is off, web search is off, and every MCP server the user
      // has on is off, Mousse's own server names included.
      expect(start!.config).toEqual({
        ...Object.fromEntries(CODEX_ONE_SHOT_FEATURES_OFF.map((feature) => [`features.${feature}`, false])),
        web_search: 'disabled',
        'mcp_servers.github.enabled': false,
        'mcp_servers.mousse.enabled': false,
        'mcp_servers.mousse-relay.enabled': false,
        model_provider: CUSTOM
      })
      expect(CODEX_ONE_SHOT_FEATURES_OFF).toEqual(expect.arrayContaining(['shell_tool', 'unified_exec', 'view_image', 'image_generation', 'multi_agent', 'multi_agent_v2', 'apps', 'plugins', 'hooks']))
      expect(server.requests('turn/start').map((message) => message.params)).toEqual([expect.objectContaining({
        threadId: 'thr-once',
        input: [{ type: 'text', text: 'Request: fix the login redirect', text_elements: [] }],
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        effort: 'low'
      })])
      expect(onActivity).toHaveBeenCalled()
      // The thread is let go once answered; nothing is kept for a later turn.
      expect(server.requests('thread/unsubscribe').map((message) => message.params)).toEqual([{ threadId: 'thr-once' }])
      expect(server.requests('turn/interrupt')).toEqual([])
    })

    /** A listed model offering `low`, `medium` and `high`, whose own default is `medium`. */
    const leveled = (id: string, multiAgentVersion?: string | null) => ({
      ...listed(id, multiAgentVersion),
      supportedReasoningEfforts: ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort, description: '' })),
      defaultReasoningEffort: 'medium'
    })

    it('names a thread or branch at low reasoning when no level is chosen; other requests and chosen levels are left alone', async () => {
      const effortOf = async (spec: Partial<{ model: string; task: OneShotSpec['task']; effort: string }>, models: Array<Record<string, unknown>> = [leveled('gpt-x', null)]) => {
        const server = oneShotServer([{ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'a', text: 'Title' } } }], { status: 'completed' }, undefined, models)
        const service = onProvider(server, { models: [{ id: 'gpt-x', label: 'GPT X', efforts: ['low', 'medium', 'high'] }] })
        await send(service, { model: 'gpt-x', system: 's', prompt: 'p', ...spec }, new AbortController().signal)
        return (server.requests('turn/start')[0]!.params as { effort?: string }).effort
      }
      expect(await effortOf({ task: 'title' })).toBe('low')
      expect(await effortOf({ task: 'branch_name' })).toBe('low')
      expect(await effortOf({ task: 'pull_request' })).toBeUndefined()
      expect(await effortOf({})).toBeUndefined()
      // A chosen level wins, as an effort or the model id's suffix.
      expect(await effortOf({ task: 'title', effort: 'high' })).toBe('high')
      expect(await effortOf({ task: 'title', model: 'gpt-x:high' })).toBe('high')
      // A model that does not offer `low` keeps its own default.
      expect(await effortOf({ task: 'title' }, [listed('gpt-x', null)])).toBeUndefined()
    })

    it('is refused, with no thread started, when the MCP servers cannot be listed or one cannot be turned off', async () => {
      const unreadable = oneShotServer([], { status: 'completed' }, null)
      await expect(once(onProvider(unreadable))).rejects.toMatchObject({ code: 'policy_unenforceable' })
      expect(unreadable.requests('thread/start')).toEqual([])
      const unnamed = oneShotServer([], { status: 'completed' }, { 'my.server': {} })
      await expect(once(onProvider(unnamed))).rejects.toMatchObject({ code: 'policy_unenforceable' })
      expect(unnamed.requests('thread/start')).toEqual([])
    })

    it('runs only on a model whose subagent tools a one-shot turns off, as this Codex lists it', async () => {
      const server = oneShotServer([{ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'a', text: 'Title' } } }])
      const service = onProvider(server)
      const run = (model: string) => send(service, { model, system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)
      // Subagents of any version start a child before Codex reports the call (`v1` through its handler even
      // with the feature off); an unlisted version is refused too.
      await expect(run('gpt-v2')).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('GPT-V2 can start subagents') })
      await expect(run('gpt-v1')).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('GPT-V1 can start subagents') })
      await expect(run('gpt-old')).rejects.toMatchObject({ code: 'unsupported' })
      await expect(run('gpt-missing')).rejects.toMatchObject({ code: 'unsupported' })
      await expect(send(service, { model: 'gpt-v2', system: 's', prompt: 'p', task: 'commit_message', onActivity: () => {} }, new AbortController().signal)).rejects.toThrow('cannot write commit messages')
      expect(server.requests('thread/start')).toEqual([])
      // `model/list` is asked with hidden models included.
      expect(server.requests('model/list').at(-1)!.params).toMatchObject({ includeHidden: true })
      expect(await run('gpt-x')).toEqual({ text: 'Title' })
      expect(server.requests('thread/start')).toHaveLength(1)
    })

    it('pins the checked model, `default` included, so a configured model never runs instead', async () => {
      // The user's config names gpt-configured (`v2`); the catalog's default, gpt-x, has no subagents.
      const server = oneShotServer([{ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'a', text: 'Title' } } }])
      const service = onProvider(server)
      const run = (model: string) => send(service, { model, system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)
      expect(await run('default')).toEqual({ text: 'Title' })
      expect(await run('gpt-x')).toEqual({ text: 'Title' })
      // Both requests name the checked model: none is left to Codex's config.
      expect(server.requests('thread/start').map((message) => (message.params as { model?: string }).model)).toEqual(['gpt-x', 'gpt-x'])
      expect(server.requests('turn/start').map((message) => (message.params as { model?: string }).model)).toEqual(['gpt-x', 'gpt-x'])

      // A Codex that opens the thread on its configured model anyway: no turn runs, and the thread is let go.
      const stubborn = oneShotServer([], { status: 'completed' }, undefined, LISTED, false)
      await expect(send(onProvider(stubborn), { model: 'default', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal))
        .rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('gpt-configured instead of gpt-x') })
      expect(stubborn.requests('turn/start')).toEqual([])
      expect(stubborn.requests('thread/unsubscribe')).toHaveLength(1)
    })

    it("is held as a direct request on built-in, managed, and custom-route Codex entries", () => {
      const routeOf = (config: Record<string, unknown> = {}) => {
        const decision = codexDriver({} as never).oneShotRoute!({ config, installedVersion: undefined, instanceId: 'codex', model: 'gpt-x' } as never)
        if (!('route' in decision)) throw new Error(decision.refused)
        return decision.route
      }
      for (const config of [{}, { setup: 'managed' }, { modelRoute: { kind: 'custom', table: 'cliproxy', baseUrl: 'http://127.0.0.1:8317/v1' } }]) {
        expect(routeOf(config)).toMatchObject({ id: 'codex:direct', facts: { tools: 'none_offered', attempts: 'one', isolation: 'verified', launch: 'in_process' } })
        expect(routeLabel(routeOf(config))).toBe('held')
      }
    })

    it('marks listed models whose subagents cannot be turned off as unable to run one-shots', () => {
      expect(codexModelOption(listed('gpt-x', null) as never).oneShot).toBeUndefined()
      expect(codexModelOption(listed('gpt-v1', 'v1') as never).oneShot).toBe(false)
      expect(codexModelOption(listed('gpt-v2', 'v2') as never).oneShot).toBe(false)
      expect(codexModelOption(listed('gpt-old') as never).oneShot).toBe(false)
      expect([null, 'v1', 'v2', 'v3', undefined].map(codexOneShotRunsOn)).toEqual([true, false, false, false, false])
    })

    describe("as a direct request on OpenAI's provider with a ChatGPT sign-in", () => {
      const TOKEN = 'header.eyJ0b2tlbiI6dHJ1ZX0.sig'
      const reply = (text: string): AssistantMessage => ({
        role: 'assistant', api: 'openai-codex-responses', provider: 'openai-codex', model: 'm', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 0,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
      })
      /** A transport whose answer `script` writes; every request is recorded. */
      function directStream(script: (stream: AssistantMessageEventStream, signal: AbortSignal) => void = (stream) => {
        const message = reply('Login redirect fix')
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Login redirect fix', partial: message })
        stream.push({ type: 'done', reason: 'stop', message })
        stream.end(message)
      }) {
        const requests: Array<{ model: any; context: any; options: any }> = []
        const send = vi.fn((model: unknown, context: unknown, options: any) => {
          requests.push({ model, context, options })
          const stream = createAssistantMessageEventStream()
          queueMicrotask(() => script(stream, options.signal))
          return stream
        }) as unknown as CodexDirectStream
        return { send, requests }
      }
      /** A server that answers `getAuthStatus` as `auth` says, and lists `models`. */
      function authServer(auth: Record<string, unknown>, models: Array<Record<string, unknown>> = LISTED) {
        const server = scriptedServer((message) => {
          const method = message.method!
          if (method === 'account/read') return chatgpt
          if (method === 'getAuthStatus') return { result: { authMethod: null, ...auth } }
          if (method === 'model/list') return { result: { data: models, nextCursor: null } }
          if (method === 'config/read') return { result: { config: { mcp_servers: {} }, layers: [] } }
          return { result: {} }
        })
        return { ...server, requests: (method: string) => server.messages.filter((message) => message.method === method) }
      }
      const withStream = (server: { launch: NonNullable<CodexServiceDependencies['launch']> }, stream: CodexDirectStream, settings: Record<string, unknown> = {}) => {
        mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
        writeFileSync(join(home, 'providers', 'codex', 'settings.json'), JSON.stringify({ binaryPath: binary, ...settings }))
        const service = new CodexProviderService(home, questions, { launch: server.launch, directStream: stream }, { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut })
        services.push(service)
        return service
      }

      it("names a chat on a model with subagents through one request with no tools and Codex's own token", async () => {
        const server = authServer({ authMethod: 'chatgpt', authToken: TOKEN })
        const direct = directStream()
        const service = withStream(server, direct.send, { models: [{ id: 'gpt-v2', label: 'GPT V2', efforts: ['low', 'high'] }] })
        const onActivity = vi.fn()
        const answer = await send(service, { model: 'gpt-v2:low', system: 'Name the chat.', prompt: 'Request: fix the login redirect', onActivity }, new AbortController().signal)
        expect(answer).toEqual({ text: 'Login redirect fix' })
        // Codex's token as it holds it: Mousse never asks Codex to refresh it.
        const authChecks = server.requests('getAuthStatus')
        expect(authChecks.length).toBeGreaterThan(0)
        for (const { params } of authChecks) expect(params).toEqual({ includeToken: true, refreshToken: false })
        // No Codex thread or turn runs.
        expect(server.requests('thread/start')).toEqual([])
        expect(server.requests('turn/start')).toEqual([])
        expect(direct.requests).toHaveLength(1)
        const [request] = direct.requests
        expect(request.model).toMatchObject({ id: 'gpt-v2', api: 'openai-codex-responses', baseUrl: CHATGPT_CODEX_BASE_URL })
        // The system text and one user message, with no tools declared.
        expect(request.context.messages).toEqual([
          { role: 'system', content: 'Name the chat.', timestamp: 0 },
          expect.objectContaining({ role: 'user', content: 'Request: fix the login redirect' })
        ])
        expect(request.options).toMatchObject({ apiKey: TOKEN, transport: 'sse', maxRetries: 0, reasoningEffort: 'low' })
        expect(onActivity).toHaveBeenCalled()
      })

      it('names a thread or branch at low reasoning on this path too, unless a level is chosen', async () => {
        const effortOf = async (spec: Partial<{ task: OneShotSpec['task']; effort: string }>) => {
          const direct = directStream()
          const service = withStream(authServer({ authMethod: 'chatgpt', authToken: TOKEN }, [leveled('gpt-v2', 'v2')]), direct.send, { models: [{ id: 'gpt-v2', label: 'GPT V2', efforts: ['low', 'medium', 'high'] }] })
          await send(service, { model: 'gpt-v2', system: 's', prompt: 'p', ...spec }, new AbortController().signal)
          return direct.requests[0].options.reasoningEffort
        }
        expect(await effortOf({ task: 'title' })).toBe('low')
        expect(await effortOf({ task: 'branch_name' })).toBe('low')
        // Anything else runs at the model's own default.
        expect(await effortOf({})).toBe('medium')
        expect(await effortOf({ task: 'title', effort: 'high' })).toBe('high')
      })

      it('runs custom-route one-shots directly via openai-responses on any model at the lowest effort without spawning app-server', async () => {
        const routeHome = mkdtempSync(join(tmpdir(), 'codex-route-oneshot-'))
        try {
        const baseUrl = 'http://127.0.0.1:8317/v1'
        const token = 'sk-cliproxy-test-key'
        const route = { kind: 'custom' as const, table: 'cliproxy', baseUrl }
        writeFileSync(join(routeHome, 'config.toml'), [
          'model_provider = "cliproxy"',
          '[model_providers.cliproxy]',
          'name = "CLIProxy"',
          `base_url = "${baseUrl}"`,
          'wire_api = "responses"',
          `experimental_bearer_token = "${token}"`
        ].join('\n'))
        const server = authServer({ authMethod: null })
        const requests: Array<{ model: any; context: any; options: any }> = []
        const responsesStream = vi.fn((model: unknown, context: unknown, options: any) => {
          requests.push({ model, context, options })
          const stream = createAssistantMessageEventStream()
          queueMicrotask(() => {
            const message = reply('Fix proxy titles')
            stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Fix proxy titles', partial: message })
            stream.push({ type: 'done', reason: 'stop', message })
            stream.end(message)
          })
          return stream
        }) as unknown as CodexResponsesStream
        const service = new CodexProviderService(home, questions, {
          launch: server.launch,
          responsesStream,
          fetch: vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch
        }, {
          dir: join(home, 'providers', 'codex-route'),
          env: () => ({ CODEX_HOME: routeHome }),
          launch: () => ({ binaryPath: binary }),
          signedOut: () => signedOut,
          modelRoute: () => route
        })
        services.push(service)
        mkdirSync(join(home, 'providers', 'codex-route'), { recursive: true })
        writeFileSync(join(home, 'providers', 'codex-route', 'settings.json'), JSON.stringify({
          binaryPath: binary,
          models: [
            { id: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', efforts: ['low', 'medium', 'high', 'ultra'], defaultEffort: 'medium', oneShot: false },
            { id: 'gpt-none', label: 'GPT None', efforts: ['none', 'low', 'medium'], defaultEffort: 'medium', oneShot: false }
          ]
        }))
        // Reload cached models from settings.json on a fresh instance and confirm `oneShot: false` is stripped.
        const reloaded = new CodexProviderService(home, questions, {
          launch: server.launch,
          responsesStream,
          fetch: vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch
        }, {
          dir: join(home, 'providers', 'codex-route'),
          env: () => ({ CODEX_HOME: routeHome }),
          launch: () => ({ binaryPath: binary }),
          signedOut: () => signedOut,
          modelRoute: () => route
        })
        services.push(reloaded)
        expect(reloaded.models().every((model) => model.oneShot === undefined)).toBe(true)

        const answer = await send(reloaded, { model: 'gpt-6.2-sol', task: 'title', system: 'Name the chat.', prompt: 'Fix proxy' })
        expect(answer).toEqual({ text: 'Fix proxy titles' })
        expect(server.processes).toHaveLength(0)
        expect(requests[0]!.model).toMatchObject({ id: 'gpt-6.2-sol', api: 'openai-responses', baseUrl, reasoning: true })
        expect(requests[0]!.options).toMatchObject({ apiKey: token, maxRetries: 0, cacheRetention: 'none', reasoningEffort: 'low' })

        // A model offering `none` runs at `none` (model.reasoning true, no reasoningEffort summary).
        await send(reloaded, { model: 'gpt-none', task: 'title', system: 'Name the chat.', prompt: 'Fix proxy' })
        expect(requests[1]!.model).toMatchObject({ id: 'gpt-none', api: 'openai-responses', baseUrl, reasoning: true })
        expect(requests[1]!.options.reasoningEffort).toBeUndefined()

        // If config.toml changes base_url, the direct request refuses without sending anything.
        writeFileSync(join(routeHome, 'config.toml'), [
          'model_provider = "cliproxy"',
          '[model_providers.cliproxy]',
          'name = "CLIProxy"',
          'base_url = "http://127.0.0.1:9999/v1"',
          'wire_api = "responses"',
          `experimental_bearer_token = "${token}"`
        ].join('\n'))
        await expect(send(reloaded, { model: 'gpt-6.2-sol', task: 'title', system: 's', prompt: 'p' })).rejects.toMatchObject({ code: 'signed_out' })
        expect(requests).toHaveLength(2)

        // stopAll() cancels an in-flight custom-route direct one-shot.
        writeFileSync(join(routeHome, 'config.toml'), [
          'model_provider = "cliproxy"',
          '[model_providers.cliproxy]',
          'name = "CLIProxy"',
          `base_url = "${baseUrl}"`,
          'wire_api = "responses"',
          `experimental_bearer_token = "${token}"`
        ].join('\n'))
        let seenSignal: AbortSignal | undefined
        const stalled = new CodexProviderService(home, questions, {
          launch: server.launch,
          responsesStream: vi.fn((_model: unknown, _context: unknown, options: { signal: AbortSignal }) => {
            seenSignal = options.signal
            return createAssistantMessageEventStream()
          }) as unknown as CodexResponsesStream,
          fetch: vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch
        }, {
          dir: join(home, 'providers', 'codex-route'),
          env: () => ({ CODEX_HOME: routeHome }),
          launch: () => ({ binaryPath: binary }),
          signedOut: () => signedOut,
          modelRoute: () => route
        })
        services.push(stalled)
        const pending = send(stalled, { model: 'gpt-6.2-sol', task: 'title', system: 's', prompt: 'p' }).then(() => undefined, (error) => error)
        await vi.waitFor(() => expect(seenSignal).toBeDefined())
        await stalled.stopAll('The model provider changed.')
        expect(await pending).toBeInstanceOf(Error)
        expect(seenSignal!.aborted).toBe(true)
        } finally {
          rmSync(routeHome, { recursive: true, force: true })
        }
      })

      it("runs the model Codex lists for `default`, with that model's own effort, and refuses an unlisted one", async () => {
        const direct = directStream()
        const service = withStream(authServer({ authMethod: 'chatgpt', authToken: TOKEN }), direct.send)
        await send(service, { model: 'default', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)
        expect(direct.requests[0].model.id).toBe('gpt-x')
        expect(direct.requests[0].options.reasoningEffort).toBe('low')
        await expect(send(service, { model: 'gpt-missing', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'model_unavailable' })
        expect(direct.requests).toHaveLength(1)
      })

      it('aborts the request on Stop', async () => {
        let seen: AbortSignal | undefined
        const direct = directStream((_stream, signal) => { seen = signal })
        const service = withStream(authServer({ authMethod: 'chatgpt', authToken: TOKEN }), direct.send)
        const stop = new AbortController()
        const run = send(service, { model: 'gpt-v2', system: 's', prompt: 'p', onActivity: () => {} }, stop.signal)
        await vi.waitFor(() => expect(seen).toBeDefined())
        stop.abort(new Error('Stopped'))
        await expect(run).rejects.toThrow()
        expect(seen!.aborted).toBe(true)
      })

      it('reports a failed request', async () => {
        const direct = directStream((stream) => {
          const message: AssistantMessage = { ...reply(''), content: [], stopReason: 'error', errorMessage: 'You have hit your ChatGPT usage limit (plus plan).' }
          stream.push({ type: 'error', reason: 'error', error: message })
          stream.end(message)
        })
        const service = withStream(authServer({ authMethod: 'chatgpt', authToken: TOKEN }), direct.send)
        await expect(send(service, { model: 'gpt-v2', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'provider_usage_limit' })
      })

      it('reads the sign-in as last checked: a check that is due is neither waited for nor started', async () => {
        const ask = (service: CodexProviderService) => service.oneShotTransport({ model: 'gpt-v2' })
          .send({ model: 'gpt-v2', system: 's', prompt: 'p' }, { activity: () => {}, text: () => {}, tool: () => {}, launching: () => {}, sending: () => {} }, new AbortController().signal)
        const direct = directStream()
        const service = withStream(authServer({ authMethod: 'chatgpt', authToken: TOKEN }), direct.send)
        await service.status()
        const status = vi.spyOn(service, 'status')
        vi.spyOn(service as unknown as { checkDue(): boolean }, 'checkDue').mockReturnValue(true)
        await expect(ask(service)).resolves.toBe('Login redirect fix')
        expect(status).not.toHaveBeenCalled()
        // Never checked: refused as signed out at once, with no check.
        const unchecked = withStream(authServer({ authMethod: 'chatgpt', authToken: TOKEN }), directStream().send)
        const never = vi.spyOn(unchecked, 'status')
        await expect(ask(unchecked)).rejects.toMatchObject({ code: 'signed_out' })
        expect(never).not.toHaveBeenCalled()
      })

      it.each([429, 503])('a model answered %i at the backend is asked once: no WebSocket, no retry, no second request', async (status) => {
        // pi-ai's own Codex transport, unchanged, against a loopback backend that refuses every request.
        const contacts: string[] = []
        const backend = createServer((request, response) => {
          contacts.push(`${request.method} ${request.url}`)
          request.resume()
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'busy' } }))
        })
        backend.on('upgrade', (request, socket) => { contacts.push(`UPGRADE ${request.url}`); socket.destroy() })
        await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve))
        try {
          const claim = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct' } })).toString('base64url')
          const server = authServer({ authMethod: 'chatgpt', authToken: `e30.${claim}.sig` })
          mkdirSync(join(home, 'providers', 'codex'), { recursive: true })
          writeFileSync(join(home, 'providers', 'codex', 'settings.json'), JSON.stringify({ binaryPath: binary }))
          const service = new CodexProviderService(home, questions, { launch: server.launch, directBaseUrl: `http://127.0.0.1:${(backend.address() as { port: number }).port}` }, { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut })
          services.push(service)
          await expect(send(service, { model: 'gpt-x', system: 'You name chats.', prompt: 'fix the login bug' })).rejects.toThrow()
          expect(contacts).toEqual(['POST /codex/responses'])
        } finally {
          backend.close()
        }
      })

      describe('a picture (#3714)', () => {
        const PNG = Buffer.from('a picture').toString('base64')
        const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct' } })).toString('base64url')
        const CHATGPT_TOKEN = `e30.${claims}.sig`
        const KEY = 'sk-proxy-test-key'
        const BASE = 'http://127.0.0.1:8317/v1'
        type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown> }
        let routeHome: string
        beforeEach(() => {
          routeHome = mkdtempSync(join(tmpdir(), 'codex-route-picture-'))
          writeFileSync(join(routeHome, 'config.toml'), `model_provider = "proxy"\n[model_providers.proxy]\nname = "Proxy"\nbase_url = "${BASE}"\nwire_api = "responses"\nexperimental_bearer_token = "${KEY}"\n`)
        })
        afterEach(() => rmSync(routeHome, { recursive: true, force: true }))

        /** A checked entry, on a ChatGPT `plan` or on the agreed route, whose address lists `models`; what it is sent is recorded. */
        async function entry(on: { plan: string } | { models: unknown; listing?: () => void }, answer: (signal: AbortSignal) => Promise<Response> = async () => Response.json({ created: 1, data: [{ b64_json: PNG }] })) {
          const route = 'models' in on
          const base = authServer({ authMethod: 'chatgpt', authToken: CHATGPT_TOKEN })
          const server = route ? base : scriptedServer((message) => {
            if (message.method === 'account/read') return { result: { account: { type: 'chatgpt', email: 'me@example.com', planType: on.plan }, requiresOpenaiAuth: true } }
            if (message.method === 'getAuthStatus') return { result: { authMethod: 'chatgpt', authToken: CHATGPT_TOKEN } }
            if (message.method === 'model/list') return { result: { data: LISTED, nextCursor: null } }
            return { result: {} }
          })
          const sent: Sent[] = []
          const fake = vi.fn(async (url: string, init: { headers: Record<string, string>; body?: string; signal: AbortSignal }) => {
            if (url === `${BASE}/models`) {
              const listed = Response.json(route ? on.models : {})
              if (route) on.listing?.()
              return listed
            }
            sent.push({ url, headers: init.headers, body: JSON.parse(init.body!) as Record<string, unknown> })
            return answer(init.signal)
          }) as unknown as typeof fetch
          const service = new CodexProviderService(home, questions, { launch: server.launch, fetch: fake }, {
            launch: () => ({ binaryPath: binary }),
            signedOut: () => signedOut,
            ...(route ? { env: () => ({ CODEX_HOME: routeHome }), modelRoute: () => ({ kind: 'custom' as const, table: 'proxy', baseUrl: BASE }) } : {})
          })
          services.push(service)
          await service.status({ force: true })
          const make = (signal = new AbortController().signal, model = 'gpt-image-2') => service.generateImage({ model, prompt: 'A red kite', shape: 'landscape' }, signal)
          return { service, sent, make }
        }
        const ids = (service: CodexProviderService) => service.imageModels().map((model) => [model.id, model.default ?? false])

        it("is made with Codex's own request and sign-in on a paid ChatGPT plan, and not offered on a free one", async () => {
          const paid = await entry({ plan: 'plus' })
          expect(ids(paid.service)).toEqual([['gpt-image-2', true]])
          expect(await paid.make()).toEqual({ mimeType: 'image/png', data: PNG })
          expect(paid.sent).toEqual([{
            url: `${CHATGPT_CODEX_BASE_URL}/codex/images/generations`,
            headers: expect.objectContaining({ authorization: `Bearer ${CHATGPT_TOKEN}`, 'chatgpt-account-id': 'acct' }),
            body: { prompt: 'A red kite', background: 'auto', model: 'gpt-image-2', quality: 'auto', size: '1536x1024' }
          }])
          expect(ids((await entry({ plan: 'free' })).service)).toEqual([])
        })

        it("is made at an agreed route's address with its key, only with the picture models that address lists", async () => {
          const listed = await entry({ models: { data: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-image-1.5' }, { id: 'gpt-image-2' }] } })
          expect(ids(listed.service)).toEqual([['gpt-image-1.5', false], ['gpt-image-2', true]])
          await listed.make()
          expect(listed.sent).toMatchObject([{ url: `${BASE}/images/generations`, headers: { authorization: `Bearer ${KEY}` } }])
          expect(ids((await entry({ models: { data: [{ id: 'gpt-6.2-sol' }] } })).service)).toEqual([])
          expect(ids((await entry({ models: 'not a list' })).service)).toEqual([])
        })

        it('is asked for only on what the account lists now: a replaced key or an ended plan gets no request', async () => {
          const models = { data: [{ id: 'gpt-image-2' }] }
          const route = await entry({ models })
          writeFileSync(join(routeHome, 'config.toml'), readFileSync(join(routeHome, 'config.toml'), 'utf8').replace(KEY, 'sk-other-test-key'))
          models.data = [{ id: 'gpt-6.2-sol' }]
          await expect(route.make()).rejects.toMatchObject({ kind: 'unsupported' })
          expect(route.sent).toEqual([])
          // Replaced while the models of the one before are still being read.
          models.data = [{ id: 'gpt-image-2' }]
          const swap = (key: string) => writeFileSync(join(routeHome, 'config.toml'), readFileSync(join(routeHome, 'config.toml'), 'utf8').replace(/sk-[a-z-]+/, key))
          const listing: { models: unknown; listing?: () => void } = { models }
          const during = await entry(listing)
          swap('sk-third-test-key')
          listing.listing = () => swap('sk-fourth-test-key')
          await expect(during.make()).rejects.toMatchObject({ kind: 'unsupported' })
          expect(during.sent).toEqual([])
          const on = { plan: 'plus' }
          const plan = await entry(on)
          on.plan = 'free'
          await expect(plan.make()).rejects.toMatchObject({ kind: 'unsupported' })
          expect(plan.sent).toEqual([])
        })

        it.each([
          ['a lost connection', async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) }, 'no_answer'],
          ['an address never reached', async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }, 'unreachable'],
          ['an error that repeats the key', async () => new Response(`bad key ${KEY}`, { status: 401 }), 'signed_out'],
          ['an error of its own that quotes a quota', async () => new Response('quota: connect ECONNREFUSED', { status: 500 }), 'failed'],
          ['an answer with no picture', async () => Response.json({ data: [] }), 'no_image']
        ])('is asked for once, whatever comes back: %s', async (_name, answer, kind) => {
          const { make, sent } = await entry({ models: { data: [{ id: 'gpt-image-2' }] } }, answer)
          const error = await make().catch((failure: unknown) => failure)
          expect(error).toMatchObject({ kind })
          expect((error as { detail: string }).detail).not.toContain(KEY)
          expect(sent).toHaveLength(1)
        })

        it('ends when its turn is stopped, and counts as maybe made when Codex is stopped under it', async () => {
          const held = (signal: AbortSignal) => new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }))
          const { service, make, sent } = await entry({ models: { data: [{ id: 'gpt-image-2' }] } }, held)
          const stop = new AbortController()
          const stopped = make(stop.signal).catch((error: unknown) => error)
          await vi.waitFor(() => expect(sent).toHaveLength(1))
          stop.abort()
          expect(await stopped).toMatchObject({ name: 'AbortError' })
          const cut = make().catch((error: unknown) => error)
          await vi.waitFor(() => expect(sent).toHaveLength(2))
          await service.stopAll('Codex is being updated.')
          expect(await cut).toMatchObject({ kind: 'no_answer' })
        })
      })

      it('is not used by a managed entry on its own provider, which keeps the app-server route and its marks', async () => {
        const server = authServer({ authMethod: 'chatgpt', authToken: TOKEN })
        const direct = directStream()
        const service = managed(server as never, { models: { list: async () => [{ id: 'gpt-v2', label: 'GPT V2', oneShot: false }] } }, { directStream: direct.send })
        await service.refreshModels()
        expect(service.models()).toEqual([{ id: 'gpt-v2', label: 'GPT V2', oneShot: false }])
        await expect(send(service, { model: 'gpt-v2', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal)).rejects.toMatchObject({ code: 'unsupported' })
        expect(server.requests('getAuthStatus')).toEqual([])
        expect(direct.requests).toEqual([])
      })

      it.each([
        ['an API-key sign-in', { authMethod: 'apikey', authToken: 'sk-test' }],
        ['no token', { authMethod: 'chatgpt', authToken: null }],
        ['a Codex that does not report one', {}]
      ])('is not sent, nor sent another way, with %s: the request fails as signed out', async (_case, auth) => {
        const server = authServer(auth)
        const direct = directStream()
        const service = withStream(server, direct.send)
        await expect(send(service, { model: 'gpt-v2', system: 's', prompt: 'p', onActivity: () => {} }, new AbortController().signal))
          .rejects.toMatchObject({ code: 'signed_out' })
        expect(direct.requests).toEqual([])
        expect(server.requests('thread/start')).toEqual([])
      })
    })

    it('reports any tool Codex starts to the runner, which ends the request; the turn is interrupted', async () => {
      for (const type of ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall', 'dynamicToolCall']) {
        const server = oneShotServer([{ method: 'item/started', params: { item: { type, id: 'tool-1' } } }], null)
        const tools: string[] = []
        await expect(once(onProvider(server), undefined, undefined, tools)).rejects.toMatchObject({ code: 'one_shot_tool_refused' })
        expect(tools).toEqual([type])
        expect(server.requests('turn/interrupt').map((message) => message.params)).toEqual([{ threadId: 'thr-once', turnId: 'turn-1' }])
        expect(server.requests('thread/unsubscribe')).toHaveLength(1)
      }
    })

    it('reports a failed turn, and a stop interrupts the turn and lets the thread go', async () => {
      const failed = onProvider(oneShotServer([], { status: 'failed', error: { message: 'model not available' } }))
      await expect(once(failed)).rejects.toThrow('model not available')

      const server = oneShotServer([{ method: 'turn/started', params: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }], null)
      const service = onProvider(server)
      const stop = new AbortController()
      // Stopped once the turn runs (its first event), with no end coming.
      let events = 0
      await expect(once(service, stop.signal, () => { if (++events === 2) stop.abort(new Error('Stopped')) })).rejects.toThrow('Stopped')
      expect(server.requests('turn/interrupt').map((message) => message.params)).toEqual([{ threadId: 'thr-once', turnId: 'turn-1' }])
      expect(server.requests('thread/unsubscribe')).toHaveLength(1)
    })

    it('leaves no listener on the connection after an answer, a failure or a stop', async () => {
      let mode: 'answer' | 'fail' | 'hold' = 'answer'
      const server = scriptedServer((message) => {
        const method = message.method!
        if (method === 'model/list') return { result: { data: LISTED, nextCursor: null } }
        if (method === 'config/read') return { result: { config: { mcp_servers: {} }, layers: [] } }
        if (method === 'thread/start') return { result: { thread: { id: 'thr-once' }, model: 'gpt-x', modelProvider: CUSTOM, cwd: home } }
        if (method === 'turn/start') {
          const write = (name: string, params: unknown) => server.processes.at(-1)!.stdout.write(JSON.stringify({ method: name, params }) + '\n')
          setImmediate(() => {
            write('turn/started', { threadId: 'thr-once', turn: { id: 'turn-1', status: 'inProgress', error: null } })
            if (mode === 'answer') write('turn/completed', { threadId: 'thr-once', turn: { id: 'turn-1', status: 'completed', error: null } })
            if (mode === 'fail') write('turn/completed', { threadId: 'thr-once', turn: { id: 'turn-1', status: 'failed', error: { message: 'no' } } })
          })
          return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
        }
        return { result: {} }
      })
      const service = onProvider(server, {}, {
        account: { read: async () => ({ kind: 'signed_in', planType: 'plus', email: null, subject: 'chatgpt:account' }) }
      })
      await service.status()
      const baseline = connectionListeners(service)
      for (let run = 0; run < 3; run += 1) {
        mode = 'answer'
        await once(service)
        expect(connectionListeners(service)).toBe(baseline)
        mode = 'fail'
        await expect(once(service)).rejects.toThrow('no')
        expect(connectionListeners(service)).toBe(baseline)
        mode = 'hold'
        const stop = new AbortController()
        let events = 0
        await expect(once(service, stop.signal, () => { if (++events === 2) stop.abort(new Error('Stopped')) })).rejects.toThrow('Stopped')
        expect(connectionListeners(service)).toBe(baseline)
      }
    })
  })

  it('managed pins its own provider on start, fork and resume, and never reads the account from Codex', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const service = managed(server)
    await allRoutes(service, server)
    expect(pinned(server)).toEqual([[MANAGED, MANAGED], [MANAGED, MANAGED], [MANAGED, MANAGED]])
    expect(server.methods()).not.toContain('account/read')
    expect((server.requests('initialize')[0].params as { clientInfo: { name: string } }).clientInfo.name).toBe('Mousse')
    expect(server.launches[0].cwd).toBe(join(home, 'harness', 'codex-2'))
    await service.status({ force: true })
    expect(service.account()).toEqual({ label: 'ChatGPT Plus', subject: 'chatgpt:client:sub' })
  })

  it.each(['thread/start', 'thread/fork', 'thread/resume'])('refuses a thread whose response names another provider (%s)', async (route) => {
    for (const setup of ['existing', 'managed'] as const) {
      const server = turnServer({ provider: (method) => (method === route) === (setup === 'managed') ? 'openai' : MANAGED })
      const service = setup === 'managed' ? managed(server) : create(server)
      const failure = await allRoutes(service, server).catch((error: unknown) => error)
      expect(failure).toMatchObject({ code: 'codex_provider_not_chatgpt' })
      expect((failure as Error).message).not.toMatch(/openai/)
      void service.stop().catch(() => undefined)
    }
  })

  it('a managed instance does not run a turn while its account source reads signed out', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const service = managed(server, { account: { read: async () => ({ kind: 'signed_out', message: 'Sign in with ChatGPT.' }) } })
    await expect(chat(service)).rejects.toMatchObject({ code: 'codex_not_connected' })
    expect(server.requests('thread/start')).toHaveLength(0)
    expect(server.methods()).not.toContain('account/read')
  })

  it('adds prepared launch args and env to the spawn, and releases them once when the process ends', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const onExit = vi.fn()
    const prepareLaunch = vi.fn(async () => ({ args: ['-c', 'model_provider="openai_chatgpt_plan"'], env: { CODEX_HOME: '/private/home' }, onExit }))
    const service = managed(server, { prepareLaunch, env: () => ({ PATH: '/bin' }) })
    await Promise.all([chat(service), service.userSetup(home)])
    expect(prepareLaunch).toHaveBeenCalledTimes(1)
    expect(server.launches).toHaveLength(1)
    expect(server.launches[0].args).toEqual(['-c', 'model_provider="openai_chatgpt_plan"'])
    expect(server.launches[0].env).toEqual({ PATH: '/bin', CODEX_HOME: '/private/home' })
    expect(onExit).not.toHaveBeenCalled()
    await service.stopAll('account_changed')
    expect(onExit).toHaveBeenCalledTimes(1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('stopAll fails the running turn and resolves only after the process exited', async () => {
    let finish: (() => void) | undefined
    // The turn never completes on its own.
    const server = turnServer({ provider: () => MANAGED, turn: () => null })
    const service = managed(server)
    const running = chat(service)
    running.catch(() => undefined)
    await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(1))
    // The process takes its time to exit after SIGTERM.
    const process = server.processes[0]
    process.kill = (signal: NodeJS.Signals = 'SIGTERM') => {
      process.signalCode = signal
      finish = () => process.emit('exit', null, signal)
      return true
    }
    let stopped = false
    const stopping = service.stopAll('account_changed').then(() => (stopped = true))
    await expect(running).rejects.toThrow()
    await new Promise((resolve) => setImmediate(resolve))
    expect(stopped).toBe(false)
    finish!()
    await stopping
    expect(stopped).toBe(true)
  })

  /** Makes `process` ignore close signals: it exits only through the returned `exit()`. */
  function slowToExit(process: EventEmitter & CodexProcess) {
    const signals: string[] = []
    ;(process as { kill: CodexProcess['kill'] }).kill = (signal: NodeJS.Signals = 'SIGTERM') => {
      signals.push(signal)
      return true
    }
    return {
      signals,
      exit: () => {
        ;(process as { signalCode: NodeJS.Signals | null }).signalCode = 'SIGKILL'
        process.emit('exit', null, 'SIGKILL')
      }
    }
  }

  it('an idle close keeps the leases until the process really exits, and stopAll waits for it', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const onExit = vi.fn()
    let slow: ReturnType<typeof slowToExit> | undefined
    const killTree = vi.fn(() => slow!.exit())
    const launch = (spec: CodexLaunch): CodexProcess => {
      const process = server.launch(spec)
      slow = slowToExit(process as EventEmitter & CodexProcess)
      return process
    }
    const service = managed(server, { prepareLaunch: async () => ({ args: [], onExit }) }, { launch, idleCloseMs: 5, killTree, stopTiming: { killAfterMs: 30, exitDeadlineMs: 500 } })
    await service.userSetup(home)
    // The idle close sends its signal; the process is still running, so its leases stay.
    await vi.waitFor(() => expect(slow!.signals).toContain('SIGTERM'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(onExit).not.toHaveBeenCalled()
    // stopAll still knows it: it kills the tree and resolves only after the exit.
    await service.stopAll('account_changed')
    expect(killTree).toHaveBeenCalledWith(server.processes[0])
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('a lost connection keeps the leases while the process runs; stopAll waits for its exit', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const onExit = vi.fn()
    const service = managed(server, { prepareLaunch: async () => ({ args: [], onExit }) }, { killTree: () => {}, stopTiming: { killAfterMs: 10, exitDeadlineMs: 2_000 } })
    await service.userSetup(home)
    const process = server.processes[0]!
    const slow = slowToExit(process)
    // The process closes its output but keeps running.
    process.stdout.end()
    await vi.waitFor(() => expect(slow.signals.length).toBeGreaterThan(0))
    expect(onExit).not.toHaveBeenCalled()
    let stopped = false
    const stopping = service.stopAll('account_changed').then(() => (stopped = true))
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(stopped).toBe(false)
    slow.exit()
    await stopping
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('a process whose initialize stalls is closed and killed within the stop deadline', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const onExit = vi.fn()
    let slow: ReturnType<typeof slowToExit> | undefined
    const launch = (spec: CodexLaunch): CodexProcess => {
      const process = server.launch(spec)
      // It never answers anything, `initialize` included.
      ;(process as { stdout: PassThrough }).stdout = new PassThrough()
      slow = slowToExit(process as EventEmitter & CodexProcess)
      return process
    }
    const killTree = vi.fn(() => slow!.exit())
    const service = managed(server, { prepareLaunch: async () => ({ args: [], onExit }) }, { launch, killTree, stopTiming: { killAfterMs: 10, exitDeadlineMs: 200 } })
    void service.userSetup(home).catch(() => undefined)
    await vi.waitFor(() => expect(server.processes).toHaveLength(1))
    const started = Date.now()
    await service.stopAll('account_changed')
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(killTree).toHaveBeenCalledTimes(1)
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('the exit deadline starts once the tree kill has landed, however long the kill takes', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const onExit = vi.fn()
    let land!: () => void
    const landed = new Promise<void>((resolve) => { land = resolve })
    let slow: ReturnType<typeof slowToExit> | undefined
    // The kill reads the process list first (a slow `ps` on a busy computer); the process exits once it lands.
    const killTree = vi.fn(() => landed.then(() => slow!.exit()))
    const service = managed(server, { prepareLaunch: async () => ({ args: [], onExit }) }, { killTree, stopTiming: { killAfterMs: 10, exitDeadlineMs: 30 } })
    await service.userSetup(home)
    slow = slowToExit(server.processes[0]!)
    const stopping = service.stopAll('account_changed')
    await vi.waitFor(() => expect(killTree).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 60))
    land()
    await expect(stopping).resolves.toBeUndefined()
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('stopAll rejects when the process never exits, and when the kill throws', async () => {
    for (const killTree of [() => {}, () => { throw new Error('access denied') }]) {
      const server = turnServer({ provider: () => MANAGED })
      const onExit = vi.fn()
      const service = managed(server, { prepareLaunch: async () => ({ args: [], onExit }) }, { killTree, stopTiming: { killAfterMs: 10, exitDeadlineMs: 30 } })
      await service.userSetup(home)
      slowToExit(server.processes[0]!)
      const started = Date.now()
      await expect(service.stopAll('account_changed')).rejects.toThrow(/could not be stopped/)
      expect(Date.now() - started).toBeLessThan(1_000)
      // Nothing it holds is released while it may still run.
      expect(onExit).not.toHaveBeenCalled()
      void service.stop().catch(() => undefined)
    }
  })

  it('a launch prepared while stopAll runs never starts and is released', async () => {
    const server = turnServer({ provider: () => MANAGED })
    let release: (() => void) | undefined
    const onExit = vi.fn()
    const service = managed(server, { prepareLaunch: () => new Promise((resolve) => (release = () => resolve({ args: [], onExit }))) })
    const attempt = chat(service)
    attempt.catch(() => undefined)
    await vi.waitFor(() => expect(release).toBeDefined())
    const stopping = service.stopAll('account_changed')
    release!()
    await stopping
    await expect(attempt).rejects.toThrow()
    expect(server.launches).toHaveLength(0)
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('a failed turn throws CodexTurnFailure with the error kind and HTTP status', async () => {
    const server = turnServer({
      provider: () => MANAGED,
      turn: () => ({ status: 'failed', error: { message: 'too many requests', additionalDetails: null, codexErrorInfo: { responseStreamFailed: { httpStatusCode: 429 } } } })
    })
    const service = managed(server)
    const failure = await chat(service).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CodexTurnFailure)
    expect(failure).toMatchObject({ message: 'too many requests', httpStatus: 429, codexErrorInfo: { responseStreamFailed: { httpStatusCode: 429 } } })
  })

  it('a turn that failed mid-way (#1999) keeps its Codex thread for a turn that continues it, and only for that', async () => {
    // Recorded shape from Codex 0.162.1: `/v1/responses` answered 400 with a bare "Bad Request" envelope.
    const envelope = JSON.stringify({ error: { message: 'Bad Request', type: null, code: null, param: null }, status: 400 }, null, 2)
    const turns: Array<'failed' | 'completed'> = ['failed', 'completed', 'failed', 'completed']
    const server = turnServer({
      provider: () => MANAGED,
      turn: () => turns.shift() === 'failed' ? { status: 'failed', error: { message: envelope, additionalDetails: null, codexErrorInfo: 'other' } } : { status: 'completed' }
    })
    const service = managed(server)
    const threadOf = (message: { params?: unknown }) => (message.params as { threadId: string }).threadId

    await expect(chat(service, { history: 'H1' })).rejects.toBeInstanceOf(CodexTurnFailure)
    expect(service.keepsThread('t', 'thr-1')).toBe(true)
    // The continuation says so, and the same Codex thread goes on.
    service.commitConversation('t', 'H1 + request')
    await chat(service, { history: 'H1 + request', prompt: 'continue', continuesFailedRequest: true })
    expect(server.requests('thread/start')).toHaveLength(1)
    expect(server.requests('turn/start').map(threadOf)).toEqual(['thr-1', 'thr-1'])
    service.commitConversation('t', 'H2')

    // Control: a failed turn nobody continues leaves the thread's next turn on a fresh Codex thread, as before.
    await expect(chat(service, { history: 'H2' })).rejects.toBeInstanceOf(CodexTurnFailure)
    service.commitConversation('t', 'H2 + request')
    await chat(service, { history: 'H2 + request' })
    expect(server.requests('thread/start')).toHaveLength(2)
    expect(server.requests('turn/start').map(threadOf).at(-1)).toBe('thr-2')
  })

  it.each([
    { left: 'H1 + request', resumes: true },
    // The thread's history gained a message Codex never got (`null`), or was changed since.
    { left: null, resumes: false },
    { left: 'another history', resumes: false }
  ])('a turn a restart cut off, its history left at $left: the next turn from "H1 + request" goes on in its Codex thread ($resumes)', async ({ left, resumes }) => {
    const server = turnServer({ provider: () => MANAGED, turn: () => null })
    const cut = chat(managed(server), { history: 'H1' })
    cut.catch(() => undefined)
    await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 50))

    const after = turnServer({ provider: () => MANAGED })
    const service = managed(after)
    service.commitConversation('t', left)
    await chat(service, { history: 'H1 + request' })
    expect(after.requests('thread/resume').map((message) => (message.params as { threadId: string }).threadId)).toEqual(resumes ? ['thr-1'] : [])
    expect(after.requests('thread/start')).toHaveLength(resumes ? 0 : 1)
  })

  it('a models source replaces model/list and no fallback model is listed before it', async () => {
    const server = turnServer({ provider: () => MANAGED })
    const service = managed(server, { models: { list: async () => [{ id: 'gpt-5', label: 'GPT-5' }] } })
    expect(service.models()).toEqual([])
    expect(await service.refreshModels()).toEqual([{ id: 'gpt-5', label: 'GPT-5' }])
    expect(service.models()).toEqual([{ id: 'gpt-5', label: 'GPT-5' }])
    expect(server.methods()).not.toContain('model/list')
  })

  it("reads the user setup through the instance's own process and home", async () => {
    const server = turnServer({ provider: () => MANAGED })
    const service = managed(server, { env: () => ({ PATH: '/bin', CODEX_HOME: join(home, 'harness', 'codex-2', 'home') }) })
    await service.userSetup(home)
    expect(server.launches).toHaveLength(1)
    expect(server.launches[0].env.CODEX_HOME).toBe(join(home, 'harness', 'codex-2', 'home'))
    expect(server.methods()).toContain('config/read')
  })

  describe('the process kept between turns', () => {
    const update = (server: ReturnType<typeof turnServer>, authMode: string | null) =>
      server.processes.at(-1)!.stdout.write(JSON.stringify({ method: 'account/updated', params: { authMode, planType: 'plus' } }) + '\n')

    it('verifies a replacement and rebuilds history after a ChatGPT account switch', async () => {
      const server = turnServer({ provider: () => MANAGED })
      let subject = 'chatgpt:client:first'
      const service = managed(server, { account: { read: async () => ({ kind: 'signed_in', planType: 'plus', email: null, subject }) } })
      const first = await chat(service)
      service.commitConversation('t', 'first history')
      const same = await chat(service, { history: 'first history' })
      expect(same.codexThreadId).toBe(first.codexThreadId)
      expect(server.launches).toHaveLength(1)
      service.commitConversation('t', 'latest history')

      subject = 'chatgpt:client:second'
      update(server, 'chatgpt')
      const second = await chat(service, { history: 'latest history' })
      expect(second.codexThreadId).not.toBe(first.codexThreadId)
      expect(server.requests('thread/resume')).toHaveLength(0)
      expect(JSON.stringify(server.requests('turn/start').at(-1))).toContain('latest history')
      expect(server.launches).toHaveLength(2)
      expect(server.processes[0].signalCode).toBe('SIGTERM')
    })

    it.each(['apiKey', null] as const)('discards the reply to an account check invalidated by %s', async (authMode) => {
      let delay = false
      let started!: () => void
      const began = new Promise<void>((resolve) => { started = resolve })
      const account = { kind: 'signed_in' as const, planType: 'plus', email: null, subject: 'chatgpt:first' }
      let release!: (reading: typeof account) => void
      const blocked = new Promise<typeof account>((resolve) => { release = resolve })
      const server = turnServer({ provider: () => MANAGED })
      const service = managed(server, { account: { read: async () => delay ? (started(), blocked) : account } })
      await chat(service)
      delay = true
      const rejected = chat(service)
      void rejected.catch(() => undefined)
      await began
      update(server, authMode)
      release(account)
      await expect(rejected).rejects.toThrow()
      expect(server.requests('turn/start')).toHaveLength(1)
      expect(service.account()).toBeUndefined()
      expect(server.processes[0].signalCode).toBe('SIGTERM')
      delay = false
      await chat(service)
      expect(server.launches).toHaveLength(2)
      expect(server.requests('turn/start')).toHaveLength(2)
    })

    it('accepts no steer or follow-up after an account update during a turn', async () => {
      const server = turnServer({ provider: () => MANAGED, turn: () => null })
      const service = managed(server)
      let boundary!: () => void
      const started = new Promise<void>((resolve) => { boundary = resolve })
      const delivery = fakeDelivery()
      const running = chat(service, { onProviderTurn: boundary, delivery: delivery.port })
      void running.catch(() => undefined)
      await started
      update(server, 'chatgpt')
      delivery.offer('queued text', 'mid_turn')
      await expect(running).rejects.toThrow()
      expect(server.requests('turn/steer')).toHaveLength(0)
      expect(server.requests('turn/start')).toHaveLength(1)
    })

    it('does not send queued text as a follow-up when the account changes at the turn boundary', async () => {
      const server = turnServer({ provider: () => MANAGED })
      const service = managed(server)
      const delivery = fakeDelivery()
      const run = chat(service, {
        delivery: {
          ...delivery.port,
          // At the turn's end a follow-up is offered, just after the account changed.
          atBoundary: async () => {
            update(server, 'chatgpt')
            delivery.offer('held follow-up', 'boundary')
            return true
          }
        }
      })
      await expect(run).rejects.toThrow()
      expect(server.requests('turn/start')).toHaveLength(1)
      expect(JSON.stringify(server.requests('turn/start'))).not.toContain('held follow-up')
    })

    it('reaps an app-server that may have loaded a cancelled open before admitting another turn', async () => {
      let hold = true
      let opening!: () => void
      const waitingForOpen = new Promise<void>((resolve) => { opening = resolve })
      const server = turnServer({ provider: () => MANAGED, beforeOpen: () => {
        if (!hold) return true
        opening()
        return false
      } })
      const service = managed(server)
      const stop = new AbortController()
      const interrupted = chat(service, { signal: stop.signal })
      void interrupted.catch(() => undefined)
      await waitingForOpen
      stop.abort(new Error('Stopped while opening'))
      await expect(interrupted).rejects.toThrow('Stopped while opening')
      expect(server.processes[0].signalCode).toBe('SIGTERM')
      expect(server.requests('turn/start')).toHaveLength(0)
      hold = false
      await chat(service, { threadId: 'next' })
      expect(server.launches).toHaveLength(2)
    })

    it('a Send at the cap starts at once, unloading idle threads in parallel while Codex is slow to let them go', async () => {
      const account = { kind: 'signed_in' as const, planType: 'plus', email: null, subject: 'chatgpt:account' }
      const reads: Array<(result: typeof account) => void> = []
      let holdReads = false
      let holdTurn = false
      // Codex neither answers an unsubscribe nor closes a thread during this test (it waits out an idle grace, a minute by default).
      const server = turnServer({ provider: () => MANAGED, turn: () => holdTurn ? null : { status: 'completed' }, unsubscribe: () => undefined })
      const service = managed(server, { account: { read: async () => holdReads ? new Promise((resolve) => reads.push(resolve)) : account } })
      const lifetime = new AbortController()
      const start = (threadId: string) => chat(service, { threadId, signal: lifetime.signal })
      const pending: Array<Promise<unknown>> = []
      const unloaded = () => server.requests('thread/unsubscribe').map((message) => (message.params as { threadId: string }).threadId)
      try {
        for (let index = 0; index < CODEX_MAX_LOADED_THREADS - 1; index++) await start('idle' + index)
        holdTurn = true
        pending.push(start('active'))
        await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(CODEX_MAX_LOADED_THREADS))
        const active = (server.requests('turn/start').at(-1)!.params as { threadId: string }).threadId
        holdTurn = false

        // At the cap, the next Send runs to the end while its unsubscribe is still unanswered.
        await start('next')
        expect(unloaded()).toEqual(['thr-1'])

        // Two Sends admitted together each free one more idle thread: the unloads are in flight side by side.
        holdReads = true
        const both = [start('parallel-a'), start('parallel-b')]
        pending.push(...both)
        await vi.waitFor(() => expect(reads).toHaveLength(2))
        holdReads = false
        for (const reply of reads) reply(account)
        await Promise.all(both)
        expect(server.requests('thread/start')).toHaveLength(CODEX_MAX_LOADED_THREADS + 3)
        expect(unloaded()).toEqual(['thr-1', 'thr-2', 'thr-3'])
        expect(unloaded()).not.toContain(active)
        expect(server.launches).toHaveLength(1)
      } finally {
        lifetime.abort()
        await Promise.allSettled(pending)
        await service.stop()
      }
    })

    it.each([
      ['at capacity', CODEX_MAX_LOADED_THREADS],
      ['with one slot left', CODEX_MAX_LOADED_THREADS - 1]
    ])(
      'reuses a loaded thread %s while other turns stay active',
      async (_capacity, loadedCount) => {
        let holdTurn = false
        const server = turnServer({ provider: () => MANAGED, turn: () => holdTurn ? null : { status: 'completed' } })
        const service = managed(server)
        const lifetime = new AbortController()
        const pending: Array<Promise<unknown>> = []
        const start = (threadId: string, history?: string) => {
          const turn = chat(service, { threadId, history, signal: lifetime.signal })
          void turn.catch(() => undefined)
          pending.push(turn)
        }
        try {
          const warm = await chat(service)
          service.commitConversation('t', 'warm history')
          holdTurn = true
          for (let index = 1; index < loadedCount; index++) start('active-' + index)
          await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(loadedCount))

          start('t', 'warm history')
          await vi.waitFor(() => expect(server.requests('turn/start').at(-1)?.params).toMatchObject({ threadId: warm.codexThreadId }))
          expect(server.requests('thread/start')).toHaveLength(loadedCount)
          expect(server.requests('thread/resume')).toHaveLength(0)

          if (loadedCount < CODEX_MAX_LOADED_THREADS) {
            holdTurn = false
            await chat(service, { threadId: 'last-slot', signal: AbortSignal.timeout(2_000) })
            expect(server.requests('thread/start')).toHaveLength(CODEX_MAX_LOADED_THREADS)
          }
          expect(server.requests('thread/unsubscribe')).toHaveLength(0)
          expect(server.launches).toHaveLength(1)
        } finally {
          lifetime.abort()
          await service.stop()
          await Promise.allSettled(pending)
        }
      }
    )

    it('with every loaded thread busy, a ninth Send loads over the cap at once; the next Send after they end unloads the surplus together', async () => {
      let holdTurn = true
      const server = turnServer({ provider: () => MANAGED, turn: () => holdTurn ? null : { status: 'completed' } })
      const service = managed(server)
      const lifetime = new AbortController()
      const pending: Array<Promise<unknown>> = []
      const start = (threadId: string) => {
        const turn = chat(service, { threadId, signal: lifetime.signal })
        void turn.catch(() => undefined)
        pending.push(turn)
        return turn
      }
      const unloaded = () => server.requests('thread/unsubscribe').map((message) => (message.params as { threadId: string }).threadId)
      try {
        for (let index = 0; index < CODEX_MAX_LOADED_THREADS; index++) start('busy-' + index)
        await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(CODEX_MAX_LOADED_THREADS))
        start('ninth')
        await vi.waitFor(() => expect(server.requests('turn/start')).toHaveLength(CODEX_MAX_LOADED_THREADS + 1))
        expect(unloaded()).toEqual([])

        const notify = (method: string, params: unknown) => server.processes[0]!.stdout.write(JSON.stringify({ method, params }) + '\n')
        for (const message of server.requests('turn/start'))
          notify('turn/completed', { threadId: (message.params as { threadId: string }).threadId, turn: { id: 'turn-1', status: 'completed', error: null } })
        await Promise.all(pending)
        holdTurn = false
        await start('tenth')
        expect(unloaded()).toEqual(['thr-1', 'thr-2'])
        expect(server.launches).toHaveLength(1)
      } finally {
        lifetime.abort()
        await service.stop()
        await Promise.allSettled(pending)
      }
    })

    it('keeps the process when Codex acknowledges an unsubscribe without closing the thread yet', async () => {
      const server = turnServer({ provider: () => MANAGED, unsubscribe: () => ({ result: { status: 'unsubscribed' } }) })
      const service = managed(server)
      const unloaded = () => server.requests('thread/unsubscribe').map((message) => (message.params as { threadId: string }).threadId)
      // Reuse t0 just before the ninth turn, so thr-2 is the least recently used.
      for (let index = 0; index < CODEX_MAX_LOADED_THREADS; index++) await chat(service, { threadId: 't' + index })
      service.commitConversation('t0', 'h')
      await chat(service, { threadId: 't0', history: 'h' })
      await chat(service, { threadId: 'overflow' })
      expect(unloaded()).toEqual(['thr-2'])
      expect(server.processes[0].signalCode).toBeNull()
      // The thread still closing no longer counts: the next one unloads the next least recently used.
      await chat(service, { threadId: 'later' })
      expect(unloaded()).toEqual(['thr-2', 'thr-3'])
      expect(server.launches).toHaveLength(1)
    })

    it('one process serves turns on different threads for the whole idle window, and closes once it has passed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const server = turnServer({ provider: () => MANAGED })
      const service = managed(server)
      await chat(service, { threadId: 'a' })
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      await chat(service, { threadId: 'b' })
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      await chat(service, { threadId: 'a' })
      expect(server.launches).toHaveLength(1)
      expect(server.processes[0].signalCode).toBeNull()
      await vi.advanceTimersByTimeAsync(CODEX_IDLE_CLOSE_MS + 1)
      expect(server.processes[0].signalCode).toBe('SIGTERM')
    })

    it('unloads a completed delegated child thread via thread/unsubscribe after its grace while keeping the shared server warm and saved history resumable', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const server = turnServer({ provider: () => MANAGED })
      const service = managed(server, undefined, { idleCloseMs: 15 * 60_000, delegateUnloadMs: 2 * 60_000 })
      await chat(service, { threadId: 'parent' })
      service.commitConversation('parent', 'hp')
      const child = await chat(service, { threadId: 'child', child: { readOnly: false } })
      service.commitConversation('child', 'hc')
      expect(server.requests('thread/unsubscribe')).toHaveLength(0)

      // After the delegate grace, only the child thread unloads; the shared app-server stays alive for the parent.
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 1)
      expect(server.requests('thread/unsubscribe').map((request) => request.params)).toEqual([{ threadId: child.codexThreadId }])
      expect(server.processes[0].signalCode).toBeNull()

      // A follow-up on the unloaded child resumes the saved Codex thread cleanly on the same warm server.
      server.processes[0]!.stdout.write(JSON.stringify({ method: 'thread/closed', params: { threadId: child.codexThreadId } }) + '\n')
      await Promise.resolve()
      await chat(service, { threadId: 'child', child: { readOnly: false }, history: 'hc' })
      expect(server.launches).toHaveLength(1)
      expect(server.requests('thread/resume').map((request) => request.params)).toContainEqual(expect.objectContaining({ threadId: child.codexThreadId }))
    })

    it('evicts an idle delegated thread before an older interactive thread at the loaded-thread cap', async () => {
      const server = turnServer({ provider: () => MANAGED })
      const service = managed(server, undefined, { delegateUnloadMs: 60 * 60_000 })
      // t0 is interactive (oldest); t1 is delegated; t2..t7 are interactive.
      await chat(service, { threadId: 't0' })
      const child = await chat(service, { threadId: 't1', child: { readOnly: false } })
      for (let index = 2; index < CODEX_MAX_LOADED_THREADS; index++) await chat(service, { threadId: 't' + index })
      // Admitting one more thread evicts the delegated thread first, not the older interactive t0.
      await chat(service, { threadId: 'overflow' })
      expect(server.requests('thread/unsubscribe').map((request) => request.params)[0]).toEqual({ threadId: child.codexThreadId })
    })
  })
})

describe('codexMcpConfigOverrides', () => {
  it('attaches the Mousse server over HTTP with the run token, pre-approved', () => {
    expect(codexMcpConfigOverrides(null)).toEqual({})
    expect(codexMcpConfigOverrides({ url: 'http://127.0.0.1:9/mcp', token: 'tok' })).toEqual({
      'mcp_servers.mousse.url': 'http://127.0.0.1:9/mcp',
      'mcp_servers.mousse.http_headers': { Authorization: 'Bearer tok' },
      'mcp_servers.mousse.tool_timeout_sec': 3600,
      'mcp_servers.mousse.default_tools_approval_mode': 'approve'
    })
  })
})

describe('a usage limit on a Codex turn', () => {
  const inHours = (hours: number) => Math.floor(Date.now() / 1000) + hours * 3600
  const window = (usedPercent: number, windowDurationMins: number, resetsAt: number | null) => ({ usedPercent, windowDurationMins, resetsAt })
  const exhausted = (resetsAt: number | null) => ({ primary: window(100, 300, resetsAt), secondary: window(20, 10_080, inHours(100)) })
  const limitError = (codexErrorInfo?: unknown, message = "You've hit your usage limit.") => ({ message, ...(codexErrorInfo === undefined ? {} : { codexErrorInfo }) })

  /** A server whose first turn fails with `error`; later turns complete. `rateLimits` answers `account/rateLimits/read`, `snapshot` is sent just before the failure. */
  function failingServer(options: { error: Record<string, unknown>; rateLimits?: Reply; snapshot?: unknown }) {
    let turns = 0
    const server = scriptedServer((message) => {
      switch (message.method) {
        case 'account/read':
          return chatgpt
        case 'config/read':
          return { result: { config: { mcp_servers: {} }, layers: [] } }
        case 'thread/start':
        case 'thread/resume':
          return { result: { thread: { id: 'thr-1' }, model: 'gpt-x', modelProvider: CODEX_MODEL_PROVIDER, cwd: home } }
        case 'turn/start': {
          const failing = turns++ === 0
          setImmediate(() => {
            const out = server.processes.at(-1)!.stdout
            if (failing && options.snapshot) out.write(JSON.stringify({ method: 'account/rateLimits/updated', params: { rateLimits: options.snapshot } }) + '\n')
            out.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: failing ? 'failed' : 'completed', error: failing ? options.error : null } } }) + '\n')
          })
          return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
        }
        case 'account/rateLimits/read':
          return options.rateLimits ?? { error: { code: -32601, message: 'method not found' } }
        default:
          return { result: {} }
      }
    })
    return server
  }
  const chat = (service: CodexProviderService, history = '') =>
    service.chat({ threadId: 't', cwd: home, model: 'gpt-x', prompt: 'hi', headEntryId: history || null, history, onText: () => {} })

  it('a usageLimitExceeded failure takes its reset and window from account/rateLimits/read', async () => {
    const reset = inHours(2)
    const server = failingServer({ error: limitError('usageLimitExceeded'), rateLimits: { result: { rateLimits: exhausted(reset) } } })
    const error = await chat(create(server, { models: [{ id: 'gpt-x', label: 'GPT X' }] })).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'provider_usage_limit',
      details: { provider: 'codex', limitKind: 'five_hour', estimated: false, resetsAt: new Date(reset * 1000).toISOString() },
      errorInfo: { retryable: false }
    })
    expect(server.methods().filter((method) => method === 'account/rateLimits/read')).toHaveLength(1)
  })

  it('falls back to the last snapshot the server sent when the read is refused', async () => {
    const reset = inHours(3)
    const server = failingServer({ error: limitError({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }), snapshot: exhausted(reset) })
    const error = await chat(create(server)).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { limitKind: 'five_hour', estimated: false, resetsAt: new Date(reset * 1000).toISOString() } })
  })

  it('estimates the reset when neither the read nor a snapshot names one', async () => {
    const before = Date.now()
    const server = failingServer({ error: limitError('rateLimitExceeded'), rateLimits: { result: { rateLimits: exhausted(null) } } })
    const error = await chat(create(server)).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { estimated: true } })
    const at = Date.parse((error as { details: { resetsAt: string } }).details.resetsAt)
    expect(at).toBeGreaterThanOrEqual(before + 5 * 3600_000)
    expect(at).toBeLessThan(Date.now() + 5 * 3600_000 + 1)
  })

  it('an old server without a structured kind is read from its message', async () => {
    const server = failingServer({ error: limitError(undefined, "You've hit your usage limit. Try again at 2:01 PM."), rateLimits: { result: { rateLimits: exhausted(inHours(1)) } } })
    const error = await chat(create(server)).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { estimated: false } })
  })

  it('a plan limit Codex reports as a dropped stream is a usage limit', async () => {
    const reset = inHours(2)
    const server = failingServer({ error: limitError({ responseStreamDisconnected: { httpStatusCode: null } }, "stream disconnected before completion: You've hit your usage limit."), rateLimits: { result: { rateLimits: exhausted(reset) } } })
    const error = await chat(create(server)).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'provider_usage_limit', details: { provider: 'codex', limitKind: 'five_hour', estimated: false, resetsAt: new Date(reset * 1000).toISOString() } })
  })

  // OpenAI's app limit (the share of the plan ChatGPT gives Mousse) as Codex 0.162 sent it, and with the code passed on.
  const SHARING = 'stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.'
  it.each([
    ['as a dropped stream', limitError({ responseStreamDisconnected: { httpStatusCode: null } }, SHARING)],
    ['with no kind of its own', limitError('other', SHARING)],
    ['classified as a usage limit', limitError('usageLimitExceeded', SHARING)],
    ['as a 429 with the code in its details', { ...limitError({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, 'exceeded retry limit, last status: 429 Too Many Requests'), additionalDetails: JSON.stringify({ error: { code: 'subscription_sharing_usage_limit_exceeded' } }) }]
  ])("an app limit %s is not a plan limit: no plan reset is read, and Mousse's own line replaces OpenAI's", async (_name, error) => {
    const server = failingServer({ error, rateLimits: { result: { rateLimits: exhausted(inHours(2)) } } })
    const failure = await chat(create(server)).catch((caught: unknown) => caught)
    expect(failure).toMatchObject({ code: 'provider_app_limit', details: { provider: 'codex' }, errorInfo: { retryable: false } })
    expect((failure as Error).message).toBe('Codex limit for Mousse reached. Your plan may still have usage.')
    expect(server.methods()).not.toContain('account/rateLimits/read')
  })

  it('a structured kind that is not a limit is believed over the message', async () => {
    const server = failingServer({ error: limitError('contextWindowExceeded', 'The context window is full; the usage limit of the model was exceeded') })
    const error = await chat(create(server)).catch((caught: unknown) => caught)
    expect(error).not.toMatchObject({ code: 'provider_usage_limit' })
    expect((error as Error).message).toContain('context window is full')
    expect(server.methods()).not.toContain('account/rateLimits/read')
  })

  it('the next turn resumes the same Codex thread the limit ended', async () => {
    const server = failingServer({ error: limitError('usageLimitExceeded'), rateLimits: { result: { rateLimits: exhausted(inHours(1)) } } })
    const service = create(server)
    await expect(chat(service, 'H1')).rejects.toMatchObject({ code: 'provider_usage_limit' })
    // The adapter reports the history the failed turn left: H1 and its request.
    service.commitConversation('t', 'H1 + request')
    await chat(service, 'H1 + request')
    expect(server.methods().filter((method) => method === 'thread/start')).toHaveLength(1)
    expect(server.messages.filter((message) => message.method === 'turn/start').map((message) => (message.params as { threadId: string }).threadId)).toEqual(['thr-1', 'thr-1'])
  })
})

describe("the managed entry's reader of the user's own Codex CLI", () => {
  const limits = { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 1_900_100_000 }, rateLimitReachedType: null }

  it('reads the account and its limits live, whatever the built-in entry says, and keeps its settings in the entry state folder', async () => {
    // The built-in entry is signed out (or removed) in Mousse: the reader does not ask it.
    signedOut = true
    const server = scriptedServer((message) => (message.method === 'account/rateLimits/read' ? { result: { rateLimits: limits } } : chatgpt))
    const stateDir = join(home, 'harness', 'codex_managed')
    const reader = userCodexLimitsReader({ profileHome: home, questions, stateDir, instanceId: 'codex:managed' }, () => binary, server.launch)
    services.push(reader)
    expect((await reader.status()).state).toBe('connected')
    expect(reader.account()?.subject).toContain('workspace-one')
    expect(await reader.rateLimits()).toMatchObject({ live: true, snapshot: { primary: limits.primary, secondary: limits.secondary } })
    // It reads; it never starts a thread or a turn.
    expect(server.methods().filter((method) => method.startsWith('thread/') || method.startsWith('turn/'))).toEqual([])
    expect(readFileSync(join(stateDir, 'user-codex-limits', 'settings.json'), 'utf8')).not.toContain('me@example.com')
  })

  it('with no Codex program to run, it reads nothing', async () => {
    const server = scriptedServer(() => chatgpt)
    const reader = userCodexLimitsReader({ profileHome: home, questions, stateDir: join(home, 'state'), instanceId: 'codex:managed' }, () => undefined, server.launch)
    services.push(reader)
    expect((await reader.status()).state).toBe('missing_binary')
    expect(server.launches).toHaveLength(0)
  })
})

describe('plan usage limits for the usage page', () => {
  const window = (usedPercent: number, windowDurationMins: number, resetsAt: number) => ({ usedPercent, windowDurationMins, resetsAt })
  const limits = (used: number) => ({ primary: window(used, 300, 1_900_000_000), secondary: window(used / 2, 10_080, 1_900_100_000), rateLimitReachedType: null })

  it('reads account/rateLimits/read from Codex through its app-server', async () => {
    const server = scriptedServer((message) => (message.method === 'account/rateLimits/read' ? { result: { rateLimits: limits(40) } } : chatgpt))
    const service = create(server)
    const read = await service.rateLimits()
    expect(read).toMatchObject({ live: true, snapshot: limits(40) })
    expect(server.methods()).toContain('account/rateLimits/read')
  })

  it('when a read fails, the last snapshot Codex sent stands in, marked as not live', async () => {
    let failing = false
    const server = scriptedServer((message) => {
      if (message.method !== 'account/rateLimits/read') return chatgpt
      return failing ? { error: { code: -32000, message: 'rate limits are unavailable' } } : { result: { rateLimits: limits(10) } }
    })
    const service = create(server)
    await service.status({ force: true })
    expect(await service.rateLimits()).toMatchObject({ live: true, snapshot: limits(10) })
    // A turn's account update is kept too, and is newer than the read.
    server.processes.at(-1)!.stdout.write(JSON.stringify({ method: 'account/rateLimits/updated', params: { rateLimits: limits(55) } }) + '\n')
    await vi.waitFor(async () => {
      failing = true
      const stale = await service.rateLimits()
      expect(stale).toMatchObject({ live: false, snapshot: limits(55) })
    })
  })

  it("never shows another account's limits: after an account switch or a disconnect a failed read throws", async () => {
    let email = 'me@example.com'
    let failing = false
    const server = scriptedServer((message) => {
      if (message.method === 'account/read') return { result: { account: { type: 'chatgpt', email, planType: 'plus' }, requiresOpenaiAuth: true } }
      return failing ? { error: { code: -32000, message: 'rate limits are unavailable' } } : { result: { rateLimits: limits(10) } }
    })
    const service = create(server)
    await service.status({ force: true })
    expect(await service.rateLimits()).toMatchObject({ live: true })
    failing = true
    // The same account: its last snapshot stands in.
    expect(await service.rateLimits()).toMatchObject({ live: false, snapshot: limits(10) })
    // Another account signs in in the terminal: the old account's numbers are not shown.
    email = 'other@example.com'
    writeTerminalAuth(process.env.CODEX_HOME!, 'workspace-two', 'replacement-token')
    await service.status({ force: true })
    await expect(service.rateLimits()).rejects.toThrow(/unavailable/)
    // A read that succeeds for the new account is that account's own snapshot from then on; a disconnect forgets it.
    failing = false
    expect(await service.rateLimits()).toMatchObject({ live: true })
    await service.logout()
    failing = true
    await expect(service.rateLimits()).rejects.toThrow(/unavailable/)
  })

  it('keeps the reset credits of a read with the snapshot, and a later turn update does not lose them', async () => {
    const resetCredits = { availableCount: 2, credits: [{ id: 'rc_secret_id', resetType: 'weekly', status: 'available', grantedAt: 1, expiresAt: 1_900_432_000, title: 'Weekly limit reset', description: 'x' }] }
    const server = scriptedServer((message) => (message.method === 'account/rateLimits/read' ? { result: { rateLimits: limits(40), rateLimitResetCredits: resetCredits } } : chatgpt))
    const service = create(server)
    await service.status({ force: true })
    const read = await service.rateLimits()
    expect(read.snapshot.rateLimitResetCredits).toEqual({ availableCount: 2, credits: [{ id: 'rc_secret_id', resetType: 'weekly', status: 'available', title: 'Weekly limit reset', expiresAt: 1_900_432_000 }] })
    // The description is not kept; the opaque id is, so this credit can be used.
    expect(readFileSync(join(home, 'providers', 'codex', 'settings.json'), 'utf8')).not.toContain('"description"')
    server.processes.at(-1)!.stdout.write(JSON.stringify({ method: 'account/rateLimits/updated', params: { rateLimits: limits(55) } }) + '\n')
    await vi.waitFor(() => expect(service.reportedRateLimits()?.snapshot.primary?.usedPercent).toBe(55))
    expect(service.reportedRateLimits()?.snapshot.rateLimitResetCredits?.availableCount).toBe(2)
  })

  it('uses a reset credit with Codex\'s own method, a fresh idempotency key each time, then reads the limits again', async () => {
    const server = scriptedServer((message) => {
      if (message.method === 'account/rateLimitResetCredit/consume') return { result: { outcome: 'reset' } }
      if (message.method === 'account/rateLimits/read') return { result: { rateLimits: limits(0) } }
      return chatgpt
    })
    const service = create(server)
    await service.status({ force: true })
    expect(await service.consumeResetCredit('rc_1')).toEqual({ outcome: 'reset' })
    expect(await service.consumeResetCredit(undefined)).toEqual({ outcome: 'reset' })
    const consumes = server.messages.filter((message) => message.method === 'account/rateLimitResetCredit/consume').map((message) => message.params as { idempotencyKey: string; creditId?: string })
    expect(consumes[0]).toMatchObject({ creditId: 'rc_1', idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    expect(consumes[1]!.creditId).toBeUndefined()
    expect(consumes[0]!.idempotencyKey).not.toBe(consumes[1]!.idempotencyKey)
    const methods = server.methods()
    expect(methods.lastIndexOf('account/rateLimits/read')).toBeGreaterThan(methods.lastIndexOf('account/rateLimitResetCredit/consume'))
  })

  it('uses one reset at a time: a second while one is out is refused, and nothing is sent for it', async () => {
    const server = scriptedServer((message) => {
      if (message.method === 'account/rateLimitResetCredit/consume') return undefined
      if (message.method === 'account/rateLimits/read') return { result: { rateLimits: limits(0) } }
      return chatgpt
    })
    const service = create(server)
    await service.status({ force: true })
    const first = service.consumeResetCredit('rc_1')
    await vi.waitFor(() => expect(server.methods()).toContain('account/rateLimitResetCredit/consume'))
    await expect(service.consumeResetCredit('rc_2')).rejects.toThrow('A reset is already being used.')
    const sent = server.messages.filter((message) => message.method === 'account/rateLimitResetCredit/consume')
    expect(sent).toHaveLength(1)
    server.processes[0]!.stdout.write(JSON.stringify({ id: sent[0]!.id, result: { outcome: 'reset' } }) + '\n')
    expect(await first).toEqual({ outcome: 'reset' })
  })

  it('with nothing to fall back on, a failed read is thrown', async () => {
    const server = scriptedServer((message) => (message.method === 'account/rateLimits/read' ? { error: { code: -32601, message: 'method not found' } } : chatgpt))
    await expect(create(server).rateLimits()).rejects.toThrow(/method not found/)
  })

  it('keeps the last reported limits across a restart, saved under a hash of the account only', async () => {
    let used = 40
    // Codex may send more than the windows (credits, a plan name): only the windows' numbers are saved.
    const server = scriptedServer((message) => (message.method === 'account/rateLimits/read' ? { result: { rateLimits: { ...limits(used), credits: { balance: '12' } } } } : chatgpt))
    const service = create(server)
    await service.status({ force: true })
    await service.rateLimits()
    const subject = service.account()?.subject
    expect(subject).toContain('workspace-one')
    expect(service.reportedRateLimits()).toEqual({ snapshot: limits(40), at: expect.any(Number) })
    const saved = () => readFileSync(join(home, 'providers', 'codex', 'settings.json'), 'utf8')
    expect(saved()).not.toContain('me@example.com')
    expect(saved()).not.toContain('credits')
    // A second report within the minute is kept in memory; the file is not written again for it.
    used = 55
    await service.rateLimits()
    expect(service.reportedRateLimits()).toMatchObject({ snapshot: limits(55) })
    expect(JSON.parse(saved()).rateLimits.snapshot).toEqual(limits(40))
    // A new service on the same folder (a daemon restart) has them for that account, and for no other.
    const again = new CodexProviderService(home, questions, { launch: server.launch }, { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut })
    services.push(again)
    expect(again.reportedRateLimits(subject)).toMatchObject({ snapshot: limits(40), at: expect.any(Number) })
    expect(again.reportedRateLimits('chatgpt:other@example.com')).toBeUndefined()
    expect(again.reportedRateLimits(undefined)).toBeUndefined()
  })
})

describe('Codex retry surfacing, fail-fast on cooldowns, and long Retry-After bounds', () => {
  it.each([
    [
      '429 Retry-After wait (recorded from codex-cli 0.172.0)',
      { message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } }, additionalDetails: 'exceeded retry limit, last status: 429 Too Many Requests' },
      { attempt: 1, status: 429, detail: { maxAttempts: 5, cause: 'rate limited' } }
    ],
    [
      '503 auth_unavailable from local proxy (recorded from codex-cli 0.172.0)',
      { message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } }, additionalDetails: 'unexpected status 503 Service Unavailable: no auth available, url: http://127.0.0.1:8317/v1/responses' },
      { attempt: 1, status: 503, detail: { maxAttempts: 5, cause: 'no auth available (503)' } }
    ],
    [
      'SSE turn_rate_limit_exceeded capacity refusal (recorded from codex-cli 0.172.0)',
      { message: 'Reconnecting... 2/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: 'stream disconnected before completion: Codex is at capacity, please try again later' },
      { attempt: 2, detail: { maxAttempts: 5, cause: 'at capacity' } }
    ],
    [
      'bare Reconnecting with no status or count',
      { message: 'Reconnecting', codexErrorInfo: null },
      { attempt: 3, detail: { cause: 'connection error' } }
    ]
  ])('parses retry detail: %s', (_label, error, expected) => {
    expect(codexRetryDetail(error, 3)).toEqual(expected)
  })

  it('disables silent inner HTTP retries (request_max_retries=0) on custom and managed provider configs', () => {
    const helper = { command: 'node', args: ['helper.js'] }
    expect(customProviderArgs({ name: 'Proxy', baseUrl: 'http://127.0.0.1:8317/v1' }, helper).join(' ')).toContain('request_max_retries=0')
    expect(managedCodexConfigArgs(helper).join(' ')).toContain('request_max_retries=0')
  })

  function retryServer(options: {
    onTurnStart: (out: PassThrough) => void
    rateLimits?: Reply
    interruptCompletes?: boolean
  }) {
    const server = scriptedServer((message) => {
      switch (message.method) {
        case 'account/read':
          return chatgpt
        case 'config/read':
          return { result: { config: { mcp_servers: {} }, layers: [] } }
        case 'thread/start':
        case 'thread/resume':
          return { result: { thread: { id: 'thr-1' }, model: 'gpt-x', modelProvider: CODEX_MODEL_PROVIDER, cwd: home } }
        case 'turn/start':
          setImmediate(() => options.onTurnStart(server.processes.at(-1)!.stdout))
          return { result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } }
        case 'turn/interrupt':
          if (options.interruptCompletes !== false) {
            setImmediate(() => {
              server.processes.at(-1)!.stdout.write(JSON.stringify({
                method: 'turn/completed',
                params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'interrupted', error: null } }
              }) + '\n')
            })
          }
          return { result: {} }
        case 'account/rateLimits/read':
          return options.rateLimits ?? { error: { code: -32601, message: 'method not found' } }
        default:
          return { result: {} }
      }
    })
    return server
  }

  it('fails fast on 503 auth_unavailable during willRetry without waiting out Codex retries', async () => {
    const server = retryServer({
      onTurnStart: (out) => {
        out.write(JSON.stringify({
          method: 'error',
          params: {
            threadId: 'thr-1',
            turnId: 'turn-1',
            willRetry: true,
            error: {
              message: 'Reconnecting... 1/5',
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
              additionalDetails: 'unexpected status 503 Service Unavailable: no auth available, url: http://127.0.0.1:8317/v1/responses'
            }
          }
        }) + '\n')
      }
    })
    const retries: Array<{ attempt: number; detail?: CodexRetryDetail }> = []
    const service = create(server)
    const err = await service.chat({
      threadId: 't',
      cwd: home,
      model: 'gpt-x',
      prompt: 'hi',
      onText: () => {},
      onRetry: (attempt, detail) => retries.push({ attempt, detail })
    }).catch((caught: unknown) => caught)
    expect(err).toBeInstanceOf(CodexTurnFailure)
    expect((err as CodexTurnFailure).message).toContain('no auth available')
    expect((err as CodexTurnFailure).httpStatus).toBe(503)
    expect(retries).toEqual([])
    expect(server.methods()).toContain('turn/interrupt')
  })

  it('fails fast on SSE turn_rate_limit_exceeded capacity refusal without treating it as a 5-hour plan limit', async () => {
    const server = retryServer({
      onTurnStart: (out) => {
        out.write(JSON.stringify({
          method: 'error',
          params: {
            threadId: 'thr-1',
            turnId: 'turn-1',
            willRetry: true,
            error: {
              message: 'Reconnecting... 1/5',
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
              additionalDetails: 'stream disconnected before completion: Codex is at capacity, please try again later'
            }
          }
        }) + '\n')
      }
    })
    const service = create(server)
    const err = await service.chat({ threadId: 't', cwd: home, model: 'gpt-x', prompt: 'hi', onText: () => {} }).catch((caught: unknown) => caught)
    expect(err).toBeInstanceOf(CodexTurnFailure)
    expect((err as CodexTurnFailure).message).toContain('Codex is at capacity, please try again later')
    expect(server.methods()).toContain('turn/interrupt')
    expect(server.methods()).not.toContain('account/rateLimits/read')
  })

  it('interrupts a silent 429 Retry-After sleep once retryRateLimitTimeoutMs elapses and fails cleanly when no plan window is exhausted', async () => {
    const server = retryServer({
      onTurnStart: (out) => {
        out.write(JSON.stringify({
          method: 'error',
          params: {
            threadId: 'thr-1',
            turnId: 'turn-1',
            willRetry: true,
            error: {
              message: 'Reconnecting... 1/5',
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
              additionalDetails: 'exceeded retry limit, last status: 429 Too Many Requests'
            }
          }
        }) + '\n')
      },
      rateLimits: {
        result: {
          rateLimits: {
            primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
            secondary: { usedPercent: 5, windowDurationMins: 10_080, resetsAt: Math.floor(Date.now() / 1000) + 86400 }
          }
        }
      }
    })
    const retries: Array<{ attempt: number; detail?: CodexRetryDetail }> = []
    const service = new CodexProviderService(
      home,
      questions,
      { launch: server.launch, retryRateLimitTimeoutMs: 60 },
      { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut }
    )
    services.push(service)
    const err = await service.chat({
      threadId: 't',
      cwd: home,
      model: 'gpt-x',
      prompt: 'hi',
      onText: () => {},
      onRetry: (attempt, detail) => retries.push({ attempt, detail })
    }).catch((caught: unknown) => caught)
    expect(retries).toEqual([{ attempt: 1, detail: { maxAttempts: 5, cause: 'rate limited' } }])
    expect(server.methods()).toContain('turn/interrupt')
    expect(err).toMatchObject({
      code: 'provider_rate_limited',
      errorInfo: { category: 'unavailable', retryable: false },
      details: { provider: 'codex', status: 429 }
    })
    expect((err as Error).message).toContain('429 ·')
  })

  it('pauses with the real plan reset when a timed-out 429 wait coincides with an exhausted ChatGPT plan window', async () => {
    const resetAt = Math.floor(Date.now() / 1000) + 3600
    const server = retryServer({
      onTurnStart: (out) => {
        out.write(JSON.stringify({
          method: 'error',
          params: {
            threadId: 'thr-1',
            turnId: 'turn-1',
            willRetry: true,
            error: {
              message: 'Reconnecting... 1/5',
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
              additionalDetails: 'exceeded retry limit, last status: 429 Too Many Requests'
            }
          }
        }) + '\n')
      },
      rateLimits: {
        result: {
          rateLimits: {
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetAt },
            secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: resetAt + 86400 }
          }
        }
      }
    })
    const service = new CodexProviderService(
      home,
      questions,
      { launch: server.launch, retryRateLimitTimeoutMs: 60 },
      { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut }
    )
    services.push(service)
    const err = await service.chat({ threadId: 't', cwd: home, model: 'gpt-x', prompt: 'hi', onText: () => {} }).catch((caught: unknown) => caught)
    expect(err).toMatchObject({
      code: 'provider_usage_limit',
      details: { provider: 'codex', limitKind: 'five_hour', estimated: false, resetsAt: new Date(resetAt * 1000).toISOString() }
    })
  })

  it('clears the retry wait timer when a transient 429 recovers before the timeout', async () => {
    const server = retryServer({
      onTurnStart: (out) => {
        out.write(JSON.stringify({
          method: 'error',
          params: {
            threadId: 'thr-1',
            turnId: 'turn-1',
            willRetry: true,
            error: {
              message: 'Reconnecting... 1/5',
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
              additionalDetails: 'exceeded retry limit, last status: 429 Too Many Requests'
            }
          }
        }) + '\n')
        setTimeout(() => {
          out.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'm1', delta: 'Recovered' } }) + '\n')
          out.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', error: null } } }) + '\n')
        }, 25)
      }
    })
    const service = new CodexProviderService(
      home,
      questions,
      { launch: server.launch, retryRateLimitTimeoutMs: 250 },
      { launch: () => ({ binaryPath: binary }), signedOut: () => signedOut }
    )
    services.push(service)
    const result = await service.chat({ threadId: 't', cwd: home, model: 'gpt-x', prompt: 'hi', onText: () => {} })
    expect(result.text).toBe('Recovered')
    expect(server.methods()).not.toContain('turn/interrupt')
  })

  it('keeps the retry-abort fallback timer alive when another error arrives before turn/completed', async () => {
    const server = retryServer({
      interruptCompletes: false,
      onTurnStart: (out) => {
        out.write(JSON.stringify({
          method: 'error',
          params: {
            threadId: 'thr-1',
            turnId: 'turn-1',
            willRetry: true,
            error: {
              message: 'Reconnecting... 1/5',
              codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
              additionalDetails: 'unexpected status 503 Service Unavailable: no auth available, url: http://127.0.0.1:8317/v1/responses'
            }
          }
        }) + '\n')
        // A second error arrives while turn/interrupt is in flight and turn/completed never arrives.
        setTimeout(() => {
          out.write(JSON.stringify({
            method: 'error',
            params: {
              threadId: 'thr-1',
              turnId: 'turn-1',
              willRetry: true,
              error: {
                message: 'Reconnecting... 2/5',
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
                additionalDetails: 'unexpected status 503 Service Unavailable: no auth available, url: http://127.0.0.1:8317/v1/responses'
              }
            }
          }) + '\n')
        }, 50)
      }
    })
    const service = create(server)
    const err = await service.chat({ threadId: 't', cwd: home, model: 'gpt-x', prompt: 'hi', onText: () => {} }).catch((caught: unknown) => caught)
    expect(err).toBeInstanceOf(CodexTurnFailure)
    expect((err as CodexTurnFailure).message).toContain('no auth available')
  })
})
