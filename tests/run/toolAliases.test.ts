import { afterEach, describe, expect, it } from 'vitest'
import { claudeChildToolDenial } from '../../src/mms/harness/vendors/claude/childPolicy'
import { StaticAgentIntegrationLookup } from '../../src/mms/agentDefinitions/lookups'
import { resolveBuiltinToolGrants } from '../../src/shared/agents/grants'
import type { EffectiveAgentGrants } from '../../src/shared/agents/types'
import { definitionToolGranted, recordAuthorizedCall, takeAuthorizedCall, type DefinitionAuthority } from '../../src/mms/agentDefinitions/definitionGate'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { MousseMcpServer } from '../../src/mms/run/mcp/MousseMcpServer'
import type { AppToolTurn } from '../../src/mms/run/mcp/appTools'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

type RpcBody = { result?: { tools?: Array<{ name: string }>; content?: Array<{ type: string; text: string }>; isError?: boolean }; error?: { code: number } }

describe('public app tool names', () => {
  let fx: DelegationFixture | undefined
  let server: MousseMcpServer | undefined
  afterEach(async () => {
    await server?.stop()
    server = undefined
    fx?.dispose()
    fx = undefined
  })

  const setup = async (turn: Partial<AppToolTurn> = {}) => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const fake = fakeAppToolHost()
    const { registry, turns } = appToolRegistry(fx.engine, fake.host)
    server = new MousseMcpServer({ credentials: new McpCredentials(fx.store), registry })
    await server.start()
    turns.register(appTurn({ threadId: 'thread-a', runId: run.runId, ...turn }))
    const token = server.bearerForTurn({ threadId: 'thread-a', instanceId: 'codex', runId: run.runId, binding: 'drained_turn', generation: 'g' })!.token
    const rpc = async (method: string, params: Record<string, unknown>): Promise<RpcBody> => {
      const response = await fetch(server!.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      return (await response.json()) as RpcBody
    }
    const call = async (name: string, args: Record<string, unknown>) => {
      const body = await rpc('tools/call', { name, arguments: args })
      expect(body.error).toBeUndefined()
      return { isError: body.result!.isError === true, text: body.result!.content![0].text }
    }
    return { rpc, call, tasks: fake.tasks }
  }

  it('refuses an old name and keeps canonical retries idempotent', async () => {
    const { rpc, call, tasks } = await setup()
    const listed = (await rpc('tools/list', {})).result!.tools!.map((tool) => tool.name)
    expect(listed).toContain('task_create')
    expect(listed).not.toContain('create_task')
    const retired = await rpc('tools/call', { name: 'create_task', arguments: { description: 'Check the build' } })
    expect(retired.error).toMatchObject({ code: -32601 })
    expect(tasks.list()).toEqual([])

    const args = { description: 'Check the build', clientRequestId: 'retry-1' }
    const first = await call('task_create', args)
    expect(first.isError).toBe(false)
    expect(await call('task_create', args)).toEqual(first)
    expect(tasks.list().map((task) => task.description)).toEqual(['Check the build'])
  })
})

describe("an agent definition's saved grant of an old tool name", () => {
  const lookup = new StaticAgentIntegrationLookup({ builtinToolIds: ['skill_list', 'read'] })

  it('grants the new tool when the definition lists its tools', () => {
    const { grants } = resolveBuiltinToolGrants({ mode: 'explicit', allowlist: ['list_skills'] }, lookup)
    expect(grants.map((grant) => grant.id)).toEqual(['skill_list'])
  })

  it('keeps the new tool when the definition narrows the tools it inherits', () => {
    const { grants } = resolveBuiltinToolGrants({ mode: 'inherit', allowlist: ['list_skills'] }, lookup)
    expect(grants.map((grant) => grant.id)).toEqual(['skill_list'])
  })
})

describe("an agent definition's grant of an old queue tool", () => {
  const holding = (...ids: string[]): EffectiveAgentGrants => ({ skills: [], mcpTools: [], builtinTools: ids.map((id) => ({ id, source: 'explicit' as const })), denied: [] })

  it('holds the one op of queue_update that tool was, and a grant of queue_update holds every op', () => {
    const rows: Array<[grant: string, called: string, args: Record<string, unknown>, held: boolean]> = [
      ['queue_edit', 'queue_update', { op: 'edit' }, true],
      ['queue_edit', 'queue_update', { op: 'send_now' }, false],
      ['queue_edit', 'queue_update', {}, false],
      ['queue_reorder', 'queue_update', { op: 'move' }, true],
      ['queue_reorder', 'queue_update', { op: 'remove' }, false],
      ['queue_promote_to_steer', 'queue_update', { op: 'send_now' }, true],
      ['queue_update', 'queue_update', { op: 'send_now' }, true],
    ]
    for (const [grant, called, args, held] of rows) expect(definitionToolGranted(called, holding(grant), [], args), `${grant} → ${called} ${JSON.stringify(args)}`).toBe(held)
  })

  it('stays that op when the definition is resolved: it never becomes all of queue_update', () => {
    const lookup = new StaticAgentIntegrationLookup({ builtinToolIds: ['queue_update'] })
    for (const mode of ['explicit', 'inherit'] as const) {
      const { grants } = resolveBuiltinToolGrants({ mode, allowlist: ['queue_edit'] }, lookup)
      expect(definitionToolGranted('queue_update', { skills: [], mcpTools: [], builtinTools: grants, denied: [] }, [], { op: 'send_now' }), mode).toBe(false)
    }
  })

  it("a runtime gate's approval of a call matches the approved canonical arguments only", () => {
    const authority = { grants: holding('queue_edit') } as DefinitionAuthority
    const call = { turnToken: 't', callId: 'c1', args: { op: 'edit', itemId: 'i1', content: 'x', expectedRevision: 'r1' } }
    recordAuthorizedCall(authority, { ...call, toolName: 'queue_update' })
    expect(takeAuthorizedCall(authority, { ...call, toolName: 'queue_update', args: { ...call.args, op: 'send_now' } })).toBe(false)
    recordAuthorizedCall(authority, { ...call, toolName: 'queue_update' })
    expect(takeAuthorizedCall(authority, { ...call, toolName: 'queue_update', args: { ...call.args, op: 'edit' } })).toBe(true)
  })
})

describe("a read-only Claude subagent's app tools", () => {
  it('allows the published read tools and refuses their old names', () => {
    for (const [old, renamed] of [['list_models', 'model_list'], ['load_skill', 'skill_load'], ['list_skills', 'skill_list'], ['list_computers', 'computer_list']]) {
      expect(claudeChildToolDenial({ readOnly: true }, `mcp__mousse__${renamed}`), renamed).toBeUndefined()
      expect(claudeChildToolDenial({ readOnly: true }, `mcp__mousse__${old}`), old).toEqual(expect.any(String))
    }
  })
})

describe("the thread family's old names", () => {
  const holding = (...ids: string[]): EffectiveAgentGrants => ({ skills: [], mcpTools: [], builtinTools: ids.map((id) => ({ id, source: 'explicit' as const })), denied: [] })

  it("in a definition's grant hold only their own variant of the new tool, and the new name holds every variant", () => {
    const rows: Array<[grant: string, called: string, args: Record<string, unknown>, held: boolean]> = [
      // A steer grant sends notes only.
      ['thread_steer', 'thread_send', { threadId: 't', content: 'Note', intent: 'note' }, true],
      ['thread_steer', 'thread_send', { threadId: 't', content: 'Do this', intent: 'work' }, false],
      ['thread_steer', 'thread_send', { threadId: 't', content: 'Do this' }, false],
      // A hide grant hides and shows, and never changes a subagent's access.
      ['thread_hide', 'thread_update', { threadId: 't', hidden: true }, true],
      ['thread_hide', 'thread_update', { threadId: 't', access: { readOnly: false } }, false],
      ['thread_hide', 'thread_stop', { threadId: 't', runId: 'r' }, false],
      ['thread_send', 'thread_send', { threadId: 't', content: 'Do this', intent: 'work' }, true],
      ['thread_interrupt', 'thread_stop', { threadId: 't', runId: 'r' }, true],
      // A delegate_task grant starts subagents and never a thread; a thread_create grant starts both.
      ['delegate_task', 'thread_create', { kind: 'subagent', title: 'A', prompt: 'p' }, true],
      ['delegate_task', 'thread_create', { kind: 'thread', projectId: 'p', title: 'A' }, false],
      ['delegate_task', 'thread_create', { projectId: 'p', title: 'A' }, false],
      ['thread_create', 'thread_create', { kind: 'subagent', title: 'A', prompt: 'p' }, true],
    ]
    for (const [grant, called, args, held] of rows) expect(definitionToolGranted(called, holding(grant), [], args), `${grant} → ${called} ${JSON.stringify(args)}`).toBe(held)
  })

  it("stay that variant when the definition is resolved: a steer grant never becomes all of thread_send", () => {
    const lookup = new StaticAgentIntegrationLookup({ builtinToolIds: ['thread_send', 'thread_update'] })
    for (const mode of ['explicit', 'inherit'] as const) {
      const { grants } = resolveBuiltinToolGrants({ mode, allowlist: ['thread_steer', 'thread_hide'] }, lookup)
      const builtinTools = { skills: [], mcpTools: [], builtinTools: grants, denied: [] }
      expect(definitionToolGranted('thread_send', builtinTools, [], { threadId: 't', content: 'Do this', intent: 'work' }), mode).toBe(false)
      expect(definitionToolGranted('thread_update', builtinTools, [], { threadId: 't', access: { readOnly: false } }), mode).toBe(false)
    }
  })
})
