import type { ServerResponse } from 'node:http'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { instanceEnv } from '../../src/mms/harness/env'
import { PI_RPC_CAPS } from '../../src/mms/harness/drivers/pi'
import { PiRpcEngine, type PiRpcEngineOptions } from '../../src/mms/harness/pi/engine'
import type { AdapterHost, TurnControl, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import { cleanBase, piPackage, scratchDir, startRecorder, testExtension, type RecordedRequest, type Recorder } from './piRpcFixture'
import type { LocalPin } from '../../src/mms/providers/local/http'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

// The Pi RPC engine with the real pinned Pi child, Mousse's extension built from source and an
// OpenAI-compatible mock on 127.0.0.1. Fake key only; nothing leaves the machine.

export type Step = { text?: string; /** Prompt tokens the server counted (default 10). */ promptTokens?: number; tool?: { name: string; args: Record<string, unknown> }; tools?: Array<{ name: string; args: Record<string, unknown> }>; status?: number }

/** Answers each request with the next step as an OpenAI chat-completions stream. */
export function script(steps: Step[]) {
  let index = 0
  return (_request: RecordedRequest, res: ServerResponse) => {
    const step = steps[Math.min(index, steps.length - 1)]
    index += 1
    if (step.status) {
      const body = JSON.stringify({ error: { message: 'Service unavailable', type: 'server_error' } })
      res.writeHead(step.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      return res.end(body)
    }
    const chunks: unknown[] = []
    if (step.text) chunks.push({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: step.text } }] })
    const tools = step.tools ?? (step.tool ? [step.tool] : [])
    for (const [position, tool] of tools.entries())
      chunks.push({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: position, id: `call_${index}_${position}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } }] })
    chunks.push({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: tools.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: step.promptTokens ?? 10, completion_tokens: 5, total_tokens: (step.promptTokens ?? 10) + 5 } })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`)
  }
}

export interface SetupOptions {
  retry?: { enabled: boolean; maxRetries: number; baseDelayMs: number; provider: { maxRetries: number } }
  testEnv?: Record<`MOUSSE_PI_TEST_${string}`, string>
  adjustLaunch?: PiRpcEngineOptions['adjustLaunch']
  holdTurn?: PiRpcEngineOptions['holdTurn']
  /** How long a cut's abort and its settlement may take, and how long Stop waits for a continuation's answer. */
  interruptDeadlineMs?: number
  commandDeadlineMs?: number
  mousseTools?: PiRpcEngineOptions['mousseTools']
  userMcpTools?: PiRpcEngineOptions['userMcpTools']
  /** The mock provider's models instead of the one OpenAI-compatible model (`url`: the recorder's). */
  models?: (url: string) => unknown[]
  extraEnv?: Record<string, string>
  /** Pi's threshold compaction, read when a process starts (default on). */
  compaction?: () => boolean
  /** The engine's caps (default `PI_RPC_CAPS`: weak containment, so a definition's shell asks first). */
  capabilities?: PiRpcEngineOptions['capabilities']
  /** A bot turn's process supervision (without it the engine runs no bot turn). */
  onBotProcess?: PiRpcEngineOptions['onBotProcess']
  credentialKind?: PiRpcEngineOptions['credentialKind']
  /** Variables added to the instance's environment (the user's own, which a bot turn never gets). */
  baseEnv?: NodeJS.ProcessEnv
  /** The key the factory's catalogue answers (default `fake-mock-key`). */
  apiKey?: string
  /** A local server's pin on the mock provider (`url`: the recorder's). */
  pin?: (url: string) => LocalPin
  /** A local server's model facts (`PiRpcEngineOptions.localModel`). */
  localModel?: PiRpcEngineOptions['localModel']
  /** A local server's list read before its turns (`PiRpcEngineOptions.refreshLocal`). */
  refreshLocal?: PiRpcEngineOptions['refreshLocal']
}

/** An engine on a fresh scratch dir with a recorder; `cleanups` gets what to undo, in order. */
export async function setup(cleanups: Array<() => unknown>, options: SetupOptions = {}) {
  const scratch = scratchDir()
  cleanups.push(() => scratch.cleanup())
  const recorder: Recorder = await startRecorder()
  cleanups.push(() => recorder.close())
  const extension = await testExtension(scratch.dir)
  const stateDir = join(scratch.dir, 'state')
  const home = join(stateDir, 'home')
  const userHome = join(scratch.dir, 'user')
  mkdirSync(userHome, { recursive: true })
  const env = instanceEnv({ instanceId: 'pi:mock', driver: 'pi', configRevision: 0, home, searchPath: [], base: cleanBase(userHome, options.baseEnv) })
  const commands: string[] = []
  const catalogRevision = { value: 1 }
  const spawned: number[] = []
  const create = () => new PiRpcEngine({
    instanceId: 'pi:mock',
    provider: 'mock',
    label: 'Mock',
    capabilities: options.capabilities ?? PI_RPC_CAPS,
    env: () => env,
    stateDir,
    runtime: () => ({ root: piPackage, entry: join(piPackage, 'dist/bundle/rpc-entry.js'), extension }),
    catalog: () => ({
      revision: catalogRevision.value,
      provider: {
        id: 'mock', builtin: false, name: 'Mock',
        ...(options.pin ? { pin: options.pin(recorder.url) } : {}),
        models: (options.models?.(recorder.url) ?? [{ id: 'mock-model', name: 'Mock model', api: 'openai-completions', provider: 'mock', baseUrl: `${recorder.url}/v1`, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096, compat: { supportsStore: false, supportsDeveloperRole: false } }]) as never
      }
    }),
    apiKey: () => options.apiKey ?? 'fake-mock-key',
    ...(options.localModel ? { localModel: options.localModel } : {}),
    ...(options.refreshLocal ? { refreshLocal: options.refreshLocal } : {}),
    onCommand: (type) => commands.push(type),
    onSpawn: (pid) => void spawned.push(pid),
    readyDeadlineMs: 15_000,
    ...(options.testEnv ? { testEnv: options.testEnv } : {}),
    ...(options.extraEnv ? { extraEnv: () => options.extraEnv } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
    ...(options.adjustLaunch ? { adjustLaunch: options.adjustLaunch } : {}),
    ...(options.holdTurn ? { holdTurn: options.holdTurn } : {}),
    ...(options.interruptDeadlineMs ? { interruptDeadlineMs: options.interruptDeadlineMs } : {}),
    ...(options.commandDeadlineMs ? { commandDeadlineMs: options.commandDeadlineMs } : {}),
    ...(options.mousseTools ? { mousseTools: options.mousseTools } : {}),
    ...(options.userMcpTools ? { userMcpTools: options.userMcpTools } : {}),
    ...(options.onBotProcess ? { onBotProcess: options.onBotProcess } : {}),
    ...(options.credentialKind ? { credentialKind: options.credentialKind } : {}),
    ...(options.retry ? { settings: { retry: options.retry } } : { settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 10, provider: { maxRetries: 0 } } } })
  })
  /** The engine of the next daemon, over the same files. */
  const restart = () => {
    const engine = create()
    cleanups.push(() => engine.stop())
    return engine
  }
  const engine = restart()
  const project = join(scratch.dir, 'project')
  mkdirSync(project)
  return { engine, restart, recorder, commands, project, home, stateDir, catalogRevision, userHome, spawned, scratch: scratch.dir }
}

/** One turn's input, sink, control and host, recording what the sink sees. */
export function harness(project: string, overrides: Partial<TurnInput> = {}, hostOverrides: Partial<AdapterHost> = {}) {
  const events: Array<{ kind: string; [key: string]: unknown }> = []
  const controller = new AbortController()
  // A definition's turn comes whole: a session of its own and its system prompt in place of Pi's.
  const definitionTurn: Partial<TurnInput> = hostOverrides.definition ? { session: 'ephemeral', instructions: { text: 'You are a test agent.', placement: 'replace' } } : {}
  const input: TurnInput = {
    runId: 'r1', attemptId: 'a1', threadId: 't1', cwd: project, instanceId: 'pi:mock', model: 'mock-model', llmProvider: 'mock',
    modelPinned: true, mode: 'agent' as TurnInput['mode'], prompt: 'Say hello', messages: [], signal: controller.signal, ...definitionTurn, ...overrides
  }
  const sink: TurnSink = {
    text: (event) => events.push({ ...event, kind: 'text' }),
    thinking: () => {},
    tool: (event) => events.push({ ...event, toolKind: event.kind, kind: 'tool' }),
    nativeMessages: () => {},
    compaction: () => {},
    retry: (attempt) => events.push({ kind: 'retry', attempt }),
    progress: () => {},
    usage: (usage) => events.push({ kind: 'usage', ...usage }),
    providerRef: () => {},
    providerMetrics: () => {},
    lineEdits: () => {}
  }
  const ctl: TurnControl = { delivery: noDelivery(), heartbeat: () => {} }
  const host: AdapterHost = {
    tools: {},
    ...hostOverrides
  }
  return { input, sink, ctl, host, events, controller }
}
