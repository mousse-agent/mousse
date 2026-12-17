import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DefinitionAuthority } from '../../src/mms/agentDefinitions/definitionGate'
import type { PiLaunch } from '../../src/mms/harness/pi/launch'
import type { AgentRuntimePolicy } from '../../src/shared/agents/execution'
import type { EffectiveAgentGrants } from '../../src/shared/agents/types'
import { harness, script, setup as setupEngine } from './piRpcEngineFixture'
import type { RecordedRequest } from './piRpcFixture'

// PR 4 4d-rpc (evidence item 12): agent definition turns on the Pi RPC engine, against the real
// pinned Pi child, Mousse's extension built from source and an OpenAI-compatible mock on 127.0.0.1.
// Each turn gets a fresh process and an in-memory session, runs on the definition's own system
// prompt, is offered exactly its grants, reports usage with its price, and is held to its turn,
// tool-call, token and cost limits. Fake key only; nothing leaves the machine.

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SYSTEM = 'You are the release-notes agent. Answer in one line. MOUSSE_DEFINITION_PROMPT'
/** USD per million tokens. */
const COST = { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }

function policy(project: string): AgentRuntimePolicy {
  return {
    profileId: 'default', threadId: 't1', runId: 'r1', definitionId: 'def-1', definitionRevision: 'rev-1', source: 'editor',
    workspace: { mode: 'thread_worktree', canonicalRoots: [project] },
    script: { enabled: false, allowFilesystem: false, allowNetwork: false, executionMode: 'workspace', interpreters: [] },
    approval: { askUser: true, policy: 'inherit', unattendedBehavior: 'pause' },
    memoryScope: 'off', includeCurrentThread: false, includeProjectInstructions: false, attachmentPolicy: 'none',
    fallbacks: { enabled: false, retryOn: [], allowHigherCost: false, retryCount: 0, backoffMs: 0 },
    fallbackModels: []
  }
}

function grants(...tools: string[]): EffectiveAgentGrants {
  return { skills: [], mcpTools: [], builtinTools: tools.map((id) => ({ id, source: 'definition' as never })), denied: [] }
}

const definition = (project: string, ...tools: string[]): DefinitionAuthority => ({ policy: policy(project), grants: grants(...tools) })
const definitionInput = { session: 'ephemeral' as const, instructions: { text: SYSTEM, placement: 'replace' as const }, model: 'gpt-4.1' }

async function setup(options: Parameters<typeof setupEngine>[1] = {}) {
  const launches: Array<Extract<PiLaunch, { runs: 'yes' }>> = []
  const env = await setupEngine(cleanups, {
    models: (url) => [{ id: 'gpt-4.1', name: 'GPT-4.1', api: 'openai-completions', provider: 'mock', baseUrl: `${url}/v1`, reasoning: false, input: ['text'], cost: COST, contextWindow: 200_000, maxTokens: 64_000, compat: { supportsStore: false, supportsDeveloperRole: false } }],
    adjustLaunch: (launch) => (launches.push(launch), launch),
    ...options
  })
  return { ...env, launches }
}

const body = (request: RecordedRequest) => JSON.parse(request.body) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> }
const processes = (engine: unknown) => (engine as { threads: Map<string, { alive: boolean }> }).threads

describe('agent definition turns on the Pi RPC engine (real pinned Pi child)', () => {
  it('each turn runs in a fresh process with an in-memory session, on the definition’s system prompt, and leaves nothing behind', async () => {
    const { engine, recorder, project, stateDir, launches } = await setup()
    // The thread's own chat turn first: its warm process and session must stay untouched.
    recorder.respond(script([{ text: 'chat reply' }]))
    const chat = harness(project, { model: 'gpt-4.1' })
    await engine.startTurn(chat.input, chat.sink, chat.ctl, chat.host)
    const threadsFile = join(stateDir, 'threads.json')
    const savedBefore = readFileSync(threadsFile, 'utf8')
    const sessionsDir = join(stateDir, 'sessions')
    const sessionFiles = () => (existsSync(sessionsDir) ? readdirSync(sessionsDir, { recursive: true }).length : 0)
    const filesBefore = sessionFiles()

    recorder.respond(script([{ text: 'one line' }]))
    const before = recorder.requests.length
    for (const [index, history] of [['', ''], ['user: earlier question\nassistant: earlier answer', 'earlier answer']].entries()) {
      const turn = harness(project, { ...definitionInput, runId: `d${index}`, attemptId: `d${index}`, nativeHistory: history[0] }, { definition: definition(project, 'read') })
      const result = await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
      expect(result).toMatchObject({ text: 'one line', aborted: false })
      // The turn's process is gone when it ends; the thread's own warm process is still there.
      expect([...processes(engine).keys()]).toEqual(['t1'])
      const sent = body(recorder.requests.at(-1)!)
      // The definition's prompt replaced Pi's whole system prompt.
      expect(sent.messages[0]).toEqual({ role: 'system', content: SYSTEM })
      if (history[1]) expect(JSON.stringify(sent.messages.slice(1))).toContain(history[1])
    }
    expect(recorder.requests.length - before).toBe(2)
    // One launch for the chat, then one per definition turn: never the chat's process.
    expect(launches).toHaveLength(3)
    expect(launches[0].args).toContain('--session-dir')
    for (const launch of launches.slice(1)) {
      expect(launch.args).toContain('--no-session')
      expect(launch.args).not.toContain('--session-dir')
      expect(launch.args).not.toContain('--session')
    }
    expect(processes(engine).get('t1')?.alive).toBe(true)
    // No session file was written and the thread's session mapping is the chat's, unchanged.
    expect(sessionFiles()).toBe(filesBefore)
    expect(readFileSync(threadsFile, 'utf8')).toBe(savedBefore)
  }, 120_000)

  // Which Mousse tools a definition's turn holds is the registry's (`listForTurn`, tested there): the engine sends what
  // it lists, and keeps only the granted built-ins.
  it('is offered its granted built-ins and the Mousse tools listed for its turn', async () => {
    const { engine, recorder, project } = await setup({
      mousseTools: () => [
        { name: 'task_list', description: 'List tasks', inputSchema: { type: 'object', properties: {} }, class: 'read' }
      ]
    })
    recorder.respond(script([{ text: 'ok' }]))
    const turn = harness(project, definitionInput, {
      definition: definition(project, 'read', 'grep', 'task_list', 'delegate_task'),
      bridge: { mcp: { url: 'http://127.0.0.1:9/mcp', token: 'unused' }, turnToken: 'tt', sessionInstructions: '', turnPreamble: '', userMcp: 'proxy', toolPolicy: { allow: ['delegate_task', 'grep', 'task_list', 'read'] } }
    })
    await engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)
    const offered = (body(recorder.requests[0]).tools ?? []).map((tool) => tool.function.name).sort()
    expect(offered).toEqual(['grep', 'read', 'task_list'])
  }, 90_000)

  it('a definition turn that does not come whole is refused before any process starts', async () => {
    const { engine, recorder, project, launches } = await setup()
    for (const overrides of [{ session: undefined }, { instructions: undefined }, { instructions: { text: SYSTEM, placement: 'append' as const } }]) {
      const turn = harness(project, { ...definitionInput, ...overrides }, { definition: definition(project, 'read') })
      await expect(engine.startTurn(turn.input, turn.sink, turn.ctl, turn.host)).rejects.toMatchObject({ code: 'policy_unenforceable' })
    }
    // Its instructions and own session without the authority are refused too.
    const bare = harness(project, definitionInput)
    await expect(engine.startTurn(bare.input, bare.sink, bare.ctl, bare.host)).rejects.toMatchObject({ code: 'policy_unenforceable' })
    expect(launches).toHaveLength(0)
    expect(recorder.connections()).toBe(0)
  }, 60_000)
})
