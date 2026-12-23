/**
 * A thread's tool catalogue in the registry (docs/plans/local-tool-catalogue.md, "Calls"): on a catalogue turn the
 * thread's tools are listed hidden but the core set, `tool_catalogue` and `use_tool` are added, and a `use_tool` call
 * runs the tool it names through every check a direct call passes, under the same retry key. Off a catalogue turn
 * nothing changes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { McpToolDescriptor } from '../../src/shared/integrations'
import type { Thread } from '../../src/shared/types'
import type { UserMcpProxy } from '../../src/mms/run/mcp/appTools/registry'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

const linear: McpToolDescriptor = {
  id: 'linear:create_issue', serverId: 'linear', installationId: 'linear', serverName: 'linear', toolName: 'create_issue',
  providerName: 'linear__create_issue', description: 'Create a Linear issue.\nMore words.',
  inputSchema: { type: 'object', properties: { title: { type: 'string' }, priority: { type: 'integer' } }, required: ['title'] }
}

const NOW = '2026-10-12T00:00:00.000Z'
const thread = (id: string, patch: Partial<Thread> = {}): Thread =>
  ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread

describe('a thread\'s tool catalogue in the registry', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const setup = async (options: { catalogue?: boolean; readOnly?: boolean; settingsOff?: string[]; askApproval?: ReturnType<typeof vi.fn> } = {}) => {
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const threads = new Map<string, Thread>([['parent', thread('parent')], ['other', thread('other', { name: 'Fix the login page' })]])
    const ledger = { start: vi.fn((_call: { name: string }) => 'inv'), commit: vi.fn(), failed: vi.fn() }
    const fake = fakeAppToolHost({
      threadMeta: (id) => threads.get(id),
      listThreads: () => [...threads.values()],
      listProjects: () => [{ id: 'p1', name: 'One' }],
      searchThreads: () => [],
      threadMessages: () => [],
      threadActivity: () => ({ queuedCount: 0, pendingQuestions: [] }),
      toolLedger: () => ledger,
      ...(options.readOnly ? { readOnlyThread: () => true } : {})
    })
    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = []
    const userMcp: UserMcpProxy = {
      list: async () => [linear],
      allowed: async () => ({ allowed: true }),
      call: async (name, args) => {
        mcpCalls.push({ name, args })
        return { content: [{ type: 'text', text: `made ${String(args.title)}` }] } as never
      }
    }
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host, {
      options: { userMcp, ...(options.askApproval ? { permissionModeFor: () => 'ask' as const, askApproval: options.askApproval as never } : {}) }
    })
    turns.register(appTurn({
      threadId: 'parent', runId: run.runId,
      ...(options.catalogue === false ? {} : { threadCatalogue: true as const }),
      settingsEnabled: (name) => !options.settingsOff?.includes(name)
    }))
    let calls = 0
    const call = async (name: string, args: Record<string, unknown>, toolCallId = `pi-call-${++calls}`) => {
      const outcome = await registry.call(name, args, request({ threadId: 'parent', runId: run.runId, toolCallId }))
      return { ...outcome, refusal: refusalOf(outcome) }
    }
    return { registry, run, call, mcpCalls, ledger }
  }

  it('an approval through use_tool names the tool it runs', async () => {
    const askApproval = vi.fn(async () => ({ permission: 'reject' }))
    const { call } = await setup({ askApproval })
    const refused = await call('use_tool', { tool: 'thread_return', arguments: {} })
    expect(refused.refusal?.refused.code).toBe('not_approved')
    expect(refused.refusal?.message).toMatch(/did not approve thread_return/)
    expect(askApproval).toHaveBeenCalledWith('parent', expect.anything(), expect.objectContaining({ approval: expect.objectContaining({ tool: expect.objectContaining({ name: 'thread_return' }) }) }))
  })

  it('a tool turned off in Settings is refused with its reason, not its schema', async () => {
    const { call } = await setup({ settingsOff: ['task_create'] })
    const off = await call('use_tool', { tool: 'task_create', arguments: { description: 42 } })
    expect(off.refusal?.refused.code).toBe('unavailable')
    expect(off.refusal?.message).toMatch(/disabled in Settings/)
    expect(off.refusal?.message).not.toMatch(/Arguments:/)
    // Arguments that do not parse, or a blank string, get the same reason: the Settings refusal comes before any parse.
    for (const given of ['{', '  ']) {
      const unparsed = await call('use_tool', { tool: 'task_create', arguments: given })
      expect(unparsed.refusal?.refused.code, given).toBe('unavailable')
      expect(unparsed.refusal?.message).toMatch(/disabled in Settings/)
      expect(unparsed.refusal?.message).not.toMatch(/Arguments:|not valid JSON/)
    }
  })

  it('a read-only subagent is refused through use_tool as for a direct call, and can still read a group', async () => {
    const { call, registry, run } = await setup({ readOnly: true })
    const direct = await call('thread_fork', {})
    const wrapped = await call('use_tool', { tool: 'thread_fork', arguments: {} })
    expect(direct.isError).toBe(true)
    expect(wrapped.isError).toBe(true)
    expect(registry.listForTurn('parent', run.runId).map((tool) => tool.name)).toEqual(expect.arrayContaining(['tool_catalogue', 'use_tool']))
    expect((await call('tool_catalogue', { group: 'threads' })).text).toMatch(/^# threads/)
  })

  it('a gate judges a use_tool call as the tool it names, with the arguments that will run', async () => {
    const { registry, run } = await setup()
    expect(registry.resolveCall('use_tool', { tool: 'thread_list', arguments: '{"limit": "3"}', clientRequestId: 'pi-9' }, { threadId: 'parent', runId: run.runId }))
      .toEqual({ name: 'thread_list', variant: 'thread_list', args: { limit: 3 }, via: 'use_tool' })
    expect(registry.resolveCall('use_tool', { tool: 'thread_create', arguments: { kind: 'subagent', title: 'Reader', message: 'x' } }, { threadId: 'parent', runId: run.runId }))
      .toMatchObject({ name: 'thread_create', via: 'use_tool' })
    expect(registry.resolveCall('use_tool', { tool: 'nope' }, { threadId: 'parent', runId: run.runId })).toHaveProperty('refused')
  })
})
