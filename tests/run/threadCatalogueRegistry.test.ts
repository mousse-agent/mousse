/**
 * A thread's tool catalogue in the registry (docs/plans/local-tool-catalogue.md, "Calls"): on a catalogue turn the
 * thread's tools are listed hidden but the core set, `tool_catalogue` and `use_tool` are added, and a `use_tool` call
 * runs the tool it names through every check a direct call passes, under the same retry key. Off a catalogue turn
 * nothing changes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { McpToolDescriptor } from '../../src/shared/integrations'
import type { Thread } from '../../src/shared/types'
import { piDescription, THREAD_CATALOGUE, THREAD_CATALOGUE_DECLARATIONS, THREAD_CORE_TOOLS } from '../../src/mms/run/mcp/appTools/threadCatalogue'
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

  it('lists the thread\'s tools with all but the core set hidden, and adds tool_catalogue and use_tool; off, the list is as before', async () => {
    const { registry, run } = await setup()
    const listed = registry.listForTurn('parent', run.runId)
    const declared = listed.filter((tool) => !tool.hidden).map((tool) => tool.name)
    expect(declared.every((name) => THREAD_CORE_TOOLS.includes(name))).toBe(true)
    expect(declared).toEqual(expect.arrayContaining(['task_list', 'question_ask', 'tool_catalogue', 'use_tool']))
    expect(listed.filter((tool) => tool.hidden).map((tool) => tool.name)).toEqual(expect.arrayContaining(['thread_read', 'thread_create', 'request_answer']))
    // The catalogue's two tools as declared, never the bot's.
    expect(listed.find((tool) => tool.name === 'use_tool')).toMatchObject(THREAD_CATALOGUE_DECLARATIONS[1]!)
    const mcp = await registry.userMcpListingForTurn('parent', run.runId)
    expect(mcp).toEqual([expect.objectContaining({ name: 'linear__create_issue', server: 'linear', hidden: true })])
    fx!.dispose()
    const off = await setup({ catalogue: false })
    const plain = off.registry.listForTurn('parent', off.run.runId)
    expect(plain.some((tool) => tool.hidden)).toBe(false)
    expect(plain.map((tool) => tool.name)).not.toContain('use_tool')
    expect(plain.map((tool) => tool.name)).toEqual(listed.filter((tool) => !['tool_catalogue', 'use_tool'].includes(tool.name)).map((tool) => tool.name))
    expect(await off.registry.userMcpListingForTurn('parent', off.run.runId)).toEqual([{ name: 'linear__create_issue', description: linear.description, inputSchema: linear.inputSchema, class: 'mutation' }])
  })

  it('use_tool runs the tool it names as a direct call does: with no arguments, with them as a string, and with a stray clientRequestId dropped', async () => {
    const { call } = await setup()
    const direct = await call('thread_list', {})
    expect(direct.isError).toBeFalsy()
    expect(await call('use_tool', { tool: 'thread_list' })).toEqual(direct)
    expect(await call('use_tool', { tool: 'thread_list', arguments: '{}' })).toEqual(direct)
    expect(await call('use_tool', { tool: 'mcp__mousse__thread_list', arguments: { clientRequestId: 'mine' } })).toEqual(direct)
    // The shapes the registry gives some calls once they run are the same wrapped as direct.
    expect(await call('use_tool', { tool: 'thread_list', arguments: { scope: 'family' } })).toEqual(await call('thread_list', { scope: 'family' }))
    expect(await call('use_tool', { tool: 'thread_read', arguments: { view: 'delegations' } })).toEqual(await call('thread_read', { view: 'delegations' }))
  })

  it('a call through use_tool is the tool it names in the ledger, under the Pi call id; a nested clientRequestId is no retry key', async () => {
    const { call, ledger } = await setup()
    const first = await call('use_tool', { tool: 'task_create', arguments: { description: 'Ship it', clientRequestId: 'a' } }, 'pi-1')
    expect(first.isError).toBeFalsy()
    expect(ledger.start).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'pi-1', name: 'task_create', arguments: { description: 'Ship it' } }))
    await call('use_tool', { tool: 'task_create', arguments: { description: 'Ship it', clientRequestId: 'a' } }, 'pi-2')
    expect(ledger.start).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'pi-2', name: 'task_create' }))
  })

  it('repairs near misses as Pi does for a direct call, and refuses bad arguments with the schema', async () => {
    const { call } = await setup()
    // A number as a string and a null optional, repaired.
    expect((await call('use_tool', { tool: 'thread_list', arguments: { limit: '2', query: null } })).isError).toBeFalsy()
    const bad = await call('use_tool', { tool: 'thread_list', arguments: { limit: 'many' } })
    expect(bad.refusal?.refused.code).toBe('invalid_arguments')
    expect(bad.refusal?.message).toMatch(/Arguments: \{"type":"object"/)
    expect(bad.refusal?.message).not.toMatch(/clientRequestId/)
    const unparsed = await call('use_tool', { tool: 'thread_list', arguments: '{limit: 2' })
    expect(unparsed.refusal?.message).toMatch(/not valid JSON\. Arguments: /)
    // A blank string is not leaving the arguments out: it is refused as JSON that does not parse, and nothing runs.
    for (const blank of ['  ', '']) {
      const refusedBlank = await call('use_tool', { tool: 'thread_list', arguments: blank })
      expect(refusedBlank.refusal?.refused.code, JSON.stringify(blank)).toBe('invalid_arguments')
      expect(refusedBlank.refusal?.message).toMatch(/^The arguments of thread_list are not valid JSON\. Arguments: /)
    }
  })

  it('an argument refusal the gate gives (a variant\'s) carries the accepted fields too, as one at dispatch does', async () => {
    const { registry, run, call } = await setup()
    const at = { threadId: 'parent', runId: run.runId }
    const both = { kind: 'subagent', title: 'Surveyor', message: 'Survey it', prompt: 'Survey it' }
    const gate = registry.resolveCall('use_tool', { tool: 'thread_create', arguments: both, clientRequestId: 'pi-7' }, at)
    expect(gate).toHaveProperty('refused')
    const refusal = refusalOf((gate as { refused: { text: string; isError: true } }).refused)
    expect(refusal?.refused.code).toBe('invalid_arguments')
    // thread_create's schema is large: the refusal names its fields, not the whole schema (tool_catalogue gives that).
    expect(refusal?.message).toMatch(/^Give the task once, as message \(prompt is its older name\)\. Accepted fields: [^"]*\bmessage\b/)
    expect(refusal?.message).toContain('tool_catalogue')
    expect(refusal!.message.length).toBeLessThan(2000)
    expect(refusal?.message).not.toMatch(/clientRequestId/)
    // Dispatch refuses the same call with the same text.
    expect((await call('use_tool', { tool: 'thread_create', arguments: both })).refusal?.message).toBe(refusal?.message)
    // A direct call of the hidden tool (a model that remembers it) passes Pi's check and is refused the same way, at the
    // gate and at dispatch, under its old name too; a direct call off a catalogue turn is as before.
    const direct = registry.resolveCall('thread_create', { ...both, clientRequestId: 'pi-8' }, at)
    expect(refusalOf((direct as { refused: { text: string; isError: true } }).refused)?.message).toBe(refusal?.message)
    expect((await call('thread_create', both)).refusal?.message).toBe(refusal?.message)
    const old = registry.resolveCall('delegate_task', { ...both, clientRequestId: 'pi-9' }, at)
    expect(refusalOf((old as { refused: { text: string; isError: true } }).refused)?.message).toMatch(/\. Accepted fields: /)
    fx!.dispose()
    const off = await setup({ catalogue: false })
    const plain = off.registry.resolveCall('thread_create', { ...both, clientRequestId: 'pi-10' }, { threadId: 'parent', runId: off.run.runId })
    expect(refusalOf((plain as { refused: { text: string; isError: true } }).refused)?.message).toBe('Give the task once, as message (prompt is its older name).')
    expect((await off.call('thread_create', both)).refusal?.message).toBe('Give the task once, as message (prompt is its older name).')
  })

  it('a refusal the family page gives (a cursor it never gave) carries the schema too', async () => {
    const { call } = await setup()
    const wrapped = await call('use_tool', { tool: 'thread_list', arguments: { scope: 'family', cursor: 'not-a-cursor' } })
    expect(wrapped.refusal?.refused.code).toBe('invalid_arguments')
    expect(wrapped.refusal?.message).toMatch(/\. Arguments: \{"type":"object"/)
    // So does the direct call of the hidden tool; off a catalogue turn the refusal is as before.
    expect((await call('thread_list', { scope: 'family', cursor: 'not-a-cursor' })).refusal?.message).toBe(wrapped.refusal?.message)
    fx!.dispose()
    const off = await setup({ catalogue: false })
    const plain = await off.call('thread_list', { scope: 'family', cursor: 'not-a-cursor' })
    expect(plain.refusal?.refused.code).toBe('invalid_arguments')
    expect(plain.refusal?.message).not.toMatch(/Arguments:/)
  })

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

  it('refuses a nested use_tool, one of Pi\'s own tools and a name no tool has with catalogue answers, never a JSON-RPC error', async () => {
    const { call } = await setup()
    expect((await call('use_tool', { tool: 'use_tool', arguments: { tool: 'thread_list' } })).refusal?.message).toMatch(/never inside another use_tool/)
    expect((await call('use_tool', { tool: 'bash', arguments: { command: 'ls' } })).refusal?.message).toMatch(/call it directly/)
    const unknown = await call('use_tool', { tool: 'thread_lists' })
    expect(unknown.refusal?.refused.code).toBe('unknown_tool')
    expect(unknown.refusal?.message).toMatch(/The closest: thread_list/)
    expect(unknown.refusal?.message).toMatch(/- later: /)
    // A personal bot's own tool, as for a direct call.
    expect((await call('use_tool', { tool: 'work_start', arguments: {} })).refusal?.message).toMatch(/personal bot's tool/)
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

  it('the user\'s MCP tools run through use_tool, and the mcp group lists them by name and description', async () => {
    const { call, mcpCalls, registry, run } = await setup()
    await registry.userMcpListingForTurn('parent', run.runId)
    const made = await call('use_tool', { tool: 'linear__create_issue', arguments: '{"title": "Bug", "priority": "2"}' })
    expect(made.text).toBe('made Bug')
    expect(mcpCalls).toEqual([{ name: 'linear__create_issue', args: { title: 'Bug', priority: 2 } }])
    const entry = (await call('tool_catalogue', { group: 'mcp' })).text
    expect(entry).toMatch(/## linear\n- linear__create_issue: Create a Linear issue\./)
    expect(entry).not.toMatch(/More words/)
    expect((await call('tool_catalogue', { tool: 'linear__create_issue' })).text).toMatch(/Arguments: \{"type":"object","properties":\{"title"/)
  })

  it('tool_catalogue reads a group with its guidance and schemas, one tool, or the index', async () => {
    const { call } = await setup()
    const threads = (await call('tool_catalogue', { group: 'threads' })).text
    expect(threads).toMatch(/^# threads\nthread_list and thread_search find any thread/)
    expect(threads).toMatch(/## thread_read\n/)
    // Neither the guidance, the tools' descriptions nor their schemas ask for a clientRequestId (`threadUseTool` drops it).
    expect(threads).not.toMatch(/clientRequestId/)
    const delegation = (await call('tool_catalogue', { group: 'delegation' })).text
    expect(delegation).toMatch(/## thread_create/)
    expect(delegation).not.toMatch(/clientRequestId/)
    const create = (await call('tool_catalogue', { tool: 'thread_create' })).text
    expect(create).toMatch(/^# thread_create\n/)
    // The words around a dropped one stay.
    expect(create).toMatch(/the result's firstMessage is sent, failed \(the thread is still returned\) or uncertain \(that computer did not confirm it\)\./)
    expect(create).toMatch(/the result's firstMessage\.held\)\. Returns the thread's id/)
    expect((await call('tool_catalogue', {})).text).toMatch(/^Tool groups:\n- threads: /)
    expect((await call('tool_catalogue', { group: 'nope' })).text).toMatch(/^There is no group named nope\. Tool groups:/)
  })

  it('no lookup tells a Pi thread to pass or reuse a clientRequestId: every group entry and every catalogued tool by name', async () => {
    const { call, registry, run } = await setup()
    for (const group of THREAD_CATALOGUE) expect((await call('tool_catalogue', { group: group.id })).text, group.id).not.toMatch(/clientRequestId/)
    const catalogued = new Set(THREAD_CATALOGUE.flatMap((group) => group.tools))
    const looked = registry.listForTurn('parent', run.runId).filter((tool) => catalogued.has(tool.name))
    expect(looked.map((tool) => tool.name)).toEqual(expect.arrayContaining(['thread_create', 'thread_send', 'thread_archive']))
    for (const tool of looked) expect((await call('tool_catalogue', { tool: tool.name })).text, tool.name).not.toMatch(/clientRequestId/)
    // Every catalogued tool registered, whatever this thread lists (`schedule_delete` among them), as a lookup shows it.
    const registered = registry.list().filter((tool) => catalogued.has(tool.name))
    expect(registered.map((tool) => tool.name)).toContain('schedule_delete')
    for (const tool of registered) expect(piDescription(tool.description), tool.name).not.toMatch(/clientRequestId/)
  })

  it('a gate judges a use_tool call as the tool it names, with the arguments that will run', async () => {
    const { registry, run } = await setup()
    expect(registry.resolveCall('use_tool', { tool: 'thread_list', arguments: '{"limit": "3"}', clientRequestId: 'pi-9' }, { threadId: 'parent', runId: run.runId }))
      .toEqual({ name: 'thread_list', variant: 'thread_list', args: { limit: 3 }, via: 'use_tool' })
    expect(registry.resolveCall('use_tool', { tool: 'delegate_task', arguments: { prompt: 'x' } }, { threadId: 'parent', runId: run.runId }))
      .toMatchObject({ name: 'thread_create', via: 'use_tool' })
    expect(registry.resolveCall('use_tool', { tool: 'nope' }, { threadId: 'parent', runId: run.runId })).toHaveProperty('refused')
  })

  it('off a catalogue turn, use_tool is no thread\'s tool', async () => {
    const { call } = await setup({ catalogue: false })
    expect((await call('use_tool', { tool: 'thread_list' })).isError).toBe(true)
  })
})
