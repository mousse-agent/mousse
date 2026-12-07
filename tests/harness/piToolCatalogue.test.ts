import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdapterHost } from '../../src/mms/harness/adapter'
import { RunCounters, TurnBudget } from '../../src/mms/harness/budget'
import { PI_RPC_EXACT_CAPS } from '../../src/mms/harness/drivers/pi'
import { piModelSchema } from '../../src/mms/harness/drivers/pi/profile'
import type { PiMousseTool } from '../../src/mms/harness/pi/engine'
import { WriterEpisode } from '../../src/mms/harness/pi/episode'
import { sessionInstructions, turnPreamble } from '../../src/mms/run/mcp/appTools/assemble'
import type { UserMcpProxy } from '../../src/mms/run/mcp/appTools/registry'
import { THREAD_CORE_TOOLS } from '../../src/mms/run/mcp/appTools/threadCatalogue'
import type { McpToolDescriptor } from '../../src/shared/integrations'
import type { Thread } from '../../src/shared/types'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'
import { harness, script, setup, type SetupOptions, type Step } from './piRpcEngineFixture'
import type { RecordedRequest } from './piRpcFixture'

// A thread's tool catalogue on the real pinned Pi child (docs/plans/local-tool-catalogue.md, "Checks": prefix, turn line,
// Pi): Mousse's extension built from source, the real tool registry behind a local MCP endpoint, and an
// OpenAI-compatible mock on 127.0.0.1. Fake key only; nothing leaves the machine.

const cleanups: Array<() => unknown> = []
let fx: DelegationFixture | undefined
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  fx?.dispose()
  fx = undefined
})

const NOW = '2026-10-12T00:00:00.000Z'
const thread = (id: string, patch: Partial<Thread> = {}): Thread =>
  ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', ...patch }) as Thread

const LINEAR: McpToolDescriptor = {
  id: 'linear:create_issue', serverId: 'linear', installationId: 'linear', serverName: 'linear', toolName: 'create_issue',
  providerName: 'linear__create_issue', description: 'Create a Linear issue.',
  inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }
}

type Body = { messages: Array<{ role: string; content: unknown; tool_call_id?: string }>; tools?: Array<{ function: { name: string } }> }
const body = (request: RecordedRequest) => JSON.parse(request.body) as Body
const toolNames = (request: RecordedRequest) => (body(request).tools ?? []).map((tool) => tool.function.name)
/** The fixed prefix of a request: its tools and its system prompt, up to the final `<cwd>` line. */
const prefix = (request: RecordedRequest) => {
  const { tools, messages } = body(request)
  const system = String(messages.find((message) => message.role === 'system')?.content ?? '')
  return { tools: JSON.stringify(tools), system: system.slice(0, system.lastIndexOf('<cwd>')) }
}
/** Pi's own tools, declared on every turn. */
const PI_BUILTINS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
/** `text` in the shape Pi sent a message's content in: a string, or one text part. */
const userContent = (text: string, sent: unknown) => (typeof sent === 'string' ? text : [{ type: 'text', text }])
const toolResults = (request: RecordedRequest) => body(request).messages.filter((message) => message.role === 'tool').map((message) => String(message.content))

/**
 * A world of threads `parent` and `other`, each with a live run and a project of its own, over the real registry. The
 * user's MCP server (`LINEAR`) is enabled only in `mcpIn`'s project. Each turn runs on the real Pi child.
 */
async function world(options: { mcpIn?: 'parent' | 'other'; localModel?: SetupOptions['localModel']; refreshLocal?: SetupOptions['refreshLocal'] } = {}) {
  fx = delegationFixture()
  const runs = { parent: (await fx.runningRun('parent')).runId, other: (await fx.runningRun('other')).runId }
  const searches = vi.fn(() => [])
  const fake = fakeAppToolHost({
    threadMeta: (id) => thread(id),
    listThreads: () => [thread('parent'), thread('other')],
    listProjects: () => [{ id: 'p1', name: 'One' }],
    searchThreads: searches,
    threadMessages: () => [],
    threadActivity: () => ({ queuedCount: 0, pendingQuestions: [] })
  })
  let mcpProject = ''
  const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const userMcp: UserMcpProxy = {
    list: async (projectPath) => (projectPath === mcpProject ? [LINEAR] : []),
    allowed: async () => ({ allowed: true }),
    call: async (name, args) => (mcpCalls.push({ name, args }), { content: [{ type: 'text', text: 'made it' }] } as never)
  }
  const { registry, turns } = appToolRegistry(fx.engine, fake.host, { options: { userMcp } })
  const asPi = (tool: { name: string; description: string; inputSchema: Record<string, unknown>; class: PiMousseTool['class']; hidden?: true; server?: string }): PiMousseTool => ({
    name: tool.name, description: tool.description, inputSchema: piModelSchema(tool.inputSchema), class: tool.class,
    ...(tool.hidden ? { hidden: true as const } : {}), ...(tool.server ? { server: tool.server } : {})
  })
  const { engine, recorder, project, scratch } = await setup(cleanups, {
    capabilities: { ...PI_RPC_EXACT_CAPS },
    ...(options.localModel ? { localModel: options.localModel } : {}),
    ...(options.refreshLocal ? { refreshLocal: options.refreshLocal } : {}),
    mousseTools: (threadId, runId) => registry.listForTurn(threadId, runId).map(asPi),
    userMcpTools: async (threadId, runId) => (await registry.userMcpListingForTurn(threadId, runId)).map(asPi)
  })
  const projects = { parent: project, other: join(scratch, 'other-project') }
  mkdirSync(projects.other, { recursive: true })
  if (options.mcpIn) mcpProject = projects[options.mcpIn]
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const call = JSON.parse(raw) as { id: string; params: { name: string; arguments: Record<string, unknown> } }
    const { clientRequestId, ...args } = call.params.arguments
    const who = (Object.keys(runs) as Array<keyof typeof runs>).find((id) => turns.get(runs[id])?.attemptToken === args._mousse_turn || turns.get(runs[id])?.turnToken === args._mousse_turn) ?? 'parent'
    const outcome = await registry.call(call.params.name, args, {
      credential: { threadId: who, runId: runs[who], provider: 'pi', accessLevel: 'manage', binding: 'per_call', current: () => true },
      toolCallId: `mcp:${String(clientRequestId)}`,
      signal: new AbortController().signal
    }).catch((error: unknown) => ({ text: error instanceof Error ? error.message : String(error), isError: true }))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text: outcome.text }], isError: outcome.isError } }))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => new Promise<void>((done) => server.close(() => done())))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`

  /** One turn of `who`, its model answering with `steps`; the catalogue on unless `catalogue` is false. */
  const turn = async (who: 'parent' | 'other', steps: Step[], turnOptions: { catalogue?: boolean; maxToolCalls?: number } = {}) => {
    const catalogue = turnOptions.catalogue !== false
    const runId = runs[who]
    turns.dropRun(runId)
    turns.register(appTurn({ threadId: who, runId, turnToken: `tt-${who}`, projectPath: projects[who], ...(catalogue ? { threadCatalogue: true as const } : {}) }))
    const registered = turns.get(runId)!
    const usable = registry.usableNow(registered)
    const before = recorder.requests.length
    recorder.respond(script(steps))
    const bridge: AdapterHost['bridge'] = {
      mcp: { url, token: 'fake' },
      turnToken: `tt-${who}`,
      sessionInstructions: sessionInstructions({ mcp: true, ...(catalogue ? { threadCatalogue: true } : {}) }),
      turnPreamble: turnPreamble({ loadedSkills: [], usableTools: catalogue ? usable.filter((name) => THREAD_CORE_TOOLS.includes(name)) : usable, ...(catalogue ? { usableGroups: ['threads'] } : {}) }),
      userMcp: 'proxy',
      // As the gateway sends a catalogue turn: its texts with the catalogue off beside them (`TurnBridge.catalogueOff`).
      ...(catalogue ? { threadCatalogue: true as const, catalogueOff: { sessionInstructions: sessionInstructions({ mcp: true }), turnPreamble: turnPreamble({ loadedSkills: [], usableTools: usable }) } } : {})
    }
    const counters = new RunCounters()
    const h = harness(projects[who], { threadId: who, runId, prompt: 'Go' }, {
      bridge,
      tools: {
        resolveAppCall: (name, args) => registry.resolveCall(name, args, { threadId: who, runId }),
        catalogueAnswer: (name, kind) => registry.catalogueAnswer(name, kind, { threadId: who, runId })
      },
      ...(turnOptions.maxToolCalls ? { budget: new TurnBudget({ maxToolCalls: turnOptions.maxToolCalls }, counters) } : {})
    })
    const outcome = await engine.startTurn(h.input, h.sink, h.ctl, h.host).then((result) => ({ result }), (error: unknown) => ({ error }))
    return { ...outcome, requests: recorder.requests.slice(before), events: h.events, counters }
  }
  return { turn, registry, runs, searches, mcpCalls, projects, scratch, delegation: fake.delegation, setMcpIn: (who: 'parent' | 'other') => void (mcpProject = projects[who]) }
}

describe("a thread's tool catalogue on Pi (real pinned Pi child)", () => {
  it('declares only the core set, keeps the fixed prefix byte-identical through a lookup, use_tool and a direct call of a hidden tool, and runs them', async () => {
    const { turn, searches } = await world()
    const { result, requests, events } = await turn('parent', [
      { tool: { name: 'tool_catalogue', args: { group: 'threads' } } },
      { tool: { name: 'use_tool', args: { tool: 'thread_search', arguments: '{"query": "login"}' } } },
      // A model that remembers a hidden tool after compaction calls it directly: it still runs.
      { tool: { name: 'thread_search', args: { query: 'again' } } },
      { text: 'done' }
    ])
    expect(result).toMatchObject({ text: 'done' })
    expect(requests).toHaveLength(4)
    const declared = toolNames(requests[0]!)
    const mousse = declared.filter((name) => !['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'].includes(name))
    expect(mousse.every((name) => THREAD_CORE_TOOLS.includes(name))).toBe(true)
    expect(mousse).toEqual(expect.arrayContaining(['tool_catalogue', 'use_tool', 'task_list', 'question_ask']))
    expect(declared).not.toContain('thread_search')
    for (const request of requests.slice(1)) expect(prefix(request)).toEqual(prefix(requests[0]!))
    // The base text and the index are the system prompt's; no tool is listed there.
    expect(prefix(requests[0]!).system).toContain('Tool groups:\n- threads: ')
    expect(toolResults(requests[1]!)[0]).toMatch(/^# threads\n/)
    expect(searches).toHaveBeenCalledTimes(2)
    // The use_tool call shows as the tool it ran.
    expect(events.filter((event) => event.kind === 'tool').map((event) => event.title)).toEqual(expect.arrayContaining(['Tool thread_search']))
    expect(events.some((event) => event.kind === 'tool' && event.title === 'Tool use_tool')).toBe(false)
  }, 120_000)

  it('two threads in different projects, one with a user MCP server enabled, send the same prefix up to <cwd>; the turn line names the server', async () => {
    const { turn, mcpCalls } = await world({ mcpIn: 'other' })
    const parent = await turn('parent', [{ text: 'hi' }])
    const other = await turn('other', [{ tool: { name: 'use_tool', args: { tool: 'linear__create_issue', arguments: { title: 'Bug' } } } }, { text: 'filed' }])
    expect(other.result).toMatchObject({ text: 'filed' })
    expect(prefix(other.requests[0]!)).toEqual(prefix(parent.requests[0]!))
    expect(toolNames(other.requests[0]!)).not.toContain('linear__create_issue')
    expect(mcpCalls).toEqual([{ name: 'linear__create_issue', args: { title: 'Bug' } }])
    const userText = (request: RecordedRequest) => JSON.stringify(body(request).messages.filter((message) => message.role === 'user'))
    expect(userText(other.requests[0]!)).toContain("The user's MCP servers (group mcp): linear (linear__create_issue).")
    expect(userText(parent.requests[0]!)).not.toContain('MCP servers')
  }, 120_000)

  it('a Chat only local model is sent no tool, and its turn line names no MCP server it could not call', async () => {
    const { turn } = await world({ mcpIn: 'parent', localModel: () => ({ tools: 'none', images: false, loadedWindow: 32768, loaded: true }) })
    const { result, requests } = await turn('parent', [{ text: 'hi' }])
    expect(result).toMatchObject({ text: 'hi' })
    expect(body(requests[0]!).tools ?? []).toEqual([])
    const userText = JSON.stringify(body(requests[0]!).messages.filter((message) => message.role === 'user'))
    expect(userText).not.toMatch(/MCP servers|linear__create_issue/)
  }, 120_000)

  it('a model found Chat only when the dispatch reads the server again gets the switch-off texts, from the same facts as its tools', async () => {
    // The orchestrator saw the model with tools and built the catalogue's texts; the dispatch's refresh finds it Chat only.
    let tools: 'reported' | 'none' = 'reported'
    const { turn } = await world({
      mcpIn: 'parent',
      localModel: () => ({ tools, images: false, loadedWindow: 32768, loaded: true }),
      refreshLocal: async () => void (tools = 'none')
    })
    const { result, requests } = await turn('parent', [{ text: 'hi' }])
    expect(result).toMatchObject({ text: 'hi' })
    const sent = body(requests[0]!)
    expect(sent.tools ?? []).toEqual([])
    const system = String(sent.messages.find((message) => message.role === 'system')?.content ?? '')
    expect(system).toContain(sessionInstructions({ mcp: true }))
    expect(system).not.toMatch(/Tool groups:|tool_catalogue|use_tool/)
    const userText = JSON.stringify(sent.messages.filter((message) => message.role === 'user'))
    expect(userText).not.toMatch(/tool_catalogue|use_tool|group mcp|linear__create_issue/)
  }, 120_000)

  it('a setting that adds a tool between turns of a thread (a user MCP server enabled) leaves its fixed prefix as it was', async () => {
    const { turn, setMcpIn } = await world()
    const first = await turn('parent', [{ text: 'one' }])
    setMcpIn('parent')
    const second = await turn('parent', [{ tool: { name: 'use_tool', args: { tool: 'linear__create_issue', arguments: { title: 'Bug' } } } }, { text: 'two' }])
    expect(second.result).toMatchObject({ text: 'two' })
    for (const request of second.requests) expect(prefix(request)).toEqual(prefix(first.requests[0]!))
  }, 120_000)

  it('a batch of use_tool of a delegation and a read runs one call at a time, in order, and quiesces before the delegation; so does its old name', async () => {
    const quiesced = vi.spyOn(WriterEpisode.prototype, 'quiesce')
    const { turn, delegation } = await world()
    const { result, requests } = await turn('parent', [
      { tools: [{ name: 'use_tool', args: { tool: 'thread_create', arguments: { kind: 'subagent', title: 'Surveyor', message: 'Survey the run engine' } } }, { name: 'read', args: { path: 'notes.txt' } }] },
      { tools: [{ name: 'use_tool', args: { tool: 'delegate_task', arguments: { title: 'Second', prompt: 'Survey again' } } }] },
      { text: 'done' }
    ])
    expect(result).toMatchObject({ text: 'done' })
    expect(delegation.delegateTask).toHaveBeenCalledTimes(2)
    // Each delegation waited for the parent's writers first; the read did not.
    expect(quiesced).toHaveBeenCalledTimes(2)
    expect(toolResults(requests[1]!)).toHaveLength(2)
    quiesced.mockRestore()
  }, 120_000)

  it('a call Pi refuses before the gate is answered by the catalogue and counts once: an unknown name, a hidden tool\'s bad arguments', async () => {
    const { turn } = await world()
    const { result, requests, counters } = await turn('parent', [
      { tools: [{ name: 'thread_lists', args: {} }, { name: 'thread_search', args: { limit: 'many', query: 'x' } }] },
      { text: 'done' }
    ], { maxToolCalls: 5 })
    expect(result).toMatchObject({ text: 'done' })
    const [unknown, bad] = toolResults(requests[1]!)
    expect(unknown).toMatch(/^There is no tool named thread_lists here\. The closest: thread_list/)
    expect(bad).toMatch(/^The arguments do not match thread_search's schema\. Arguments: \{"type":"object"/)
    expect(counters.toolCalls).toBe(2)
  }, 120_000)

  it('with one call left, an unknown name then a direct call: the unknown name is charged first, and the direct call is refused', async () => {
    const { turn, searches } = await world()
    const { error } = await turn('parent', [
      { tools: [{ name: 'no_such_tool', args: {} }, { name: 'thread_search', args: { query: 'x' } }] },
      { text: 'never sent' }
    ], { maxToolCalls: 1 })
    expect(error).toMatchObject({ code: 'budget_exhausted', details: { limit: { kind: 'tool_calls', limit: 1 } } })
    expect(searches).not.toHaveBeenCalled()
  }, 120_000)

  it('with the catalogue off, every tool is declared as before, and a copied use_tool call gets Pi\'s own text, uncharged', async () => {
    const { turn, registry } = await world()
    const { result, requests, counters } = await turn('parent', [{ tool: { name: 'use_tool', args: { tool: 'thread_search', arguments: { query: 'x' } } } }, { text: 'done' }], { catalogue: false, maxToolCalls: 5 })
    expect(result).toMatchObject({ text: 'done' })
    expect(toolNames(requests[0]!)).toEqual(expect.arrayContaining(registry.listForTurn('parent', undefined).map((tool) => tool.name)))
    expect(toolNames(requests[0]!)).not.toContain('use_tool')
    expect(toolResults(requests[1]!)).toEqual(['Tool use_tool not found'])
    expect(counters.toolCalls).toBe(0)
    expect(prefix(requests[0]!).system).not.toContain('Tool groups:')
  }, 120_000)

  it('with the catalogue off, the complete request carries every tool as the registry lists it, today\'s text and today\'s turn line', async () => {
    const { turn, registry, runs } = await world({ mcpIn: 'parent' })
    const { result, requests } = await turn('parent', [{ text: 'done' }], { catalogue: false })
    expect(result).toMatchObject({ text: 'done' })
    const sent = body(requests[0]!) as Body & { tools: Array<{ type: string; function: { name: string; description: string; parameters: unknown } }> }
    // Every Mousse and user MCP tool as written, its schema as Pi's model reads it (`piModelSchema`), none hidden or added.
    const listed = [...registry.listForTurn('parent', runs.parent), ...await registry.userMcpListingForTurn('parent', runs.parent)]
    expect(listed.map((tool) => tool.name)).toContain('linear__create_issue')
    const mousse = sent.tools.filter((tool) => !PI_BUILTINS.includes(tool.function.name))
    expect(mousse.map((tool) => ({ name: tool.function.name, description: tool.function.description, parameters: tool.function.parameters })))
      .toEqual(listed.map((tool) => ({ name: tool.name, description: tool.description, parameters: piModelSchema(tool.inputSchema) })))
    expect(sent.tools.every((tool) => tool.type === 'function')).toBe(true)
    // The system text holds today's instructions word for word; the message is today's turn line, then the prompt.
    const [system, user, ...rest] = sent.messages
    expect(rest).toEqual([])
    expect(String(system!.content)).toContain(sessionInstructions({ mcp: true }))
    expect(String(system!.content)).not.toMatch(/Tool groups:|tool_catalogue|use_tool/)
    const usable = registry.usableNow(appTurn({ threadId: 'parent', runId: runs.parent }))
    expect(JSON.stringify(user!.content)).toBe(JSON.stringify(userContent(`${turnPreamble({ loadedSkills: [], usableTools: usable })}\n\nGo`, user!.content)))
  }, 120_000)

  it('switched off after a catalogue turn, a thread sends the complete request a thread that never had it sends', async () => {
    // The control: a thread whose turns never had the catalogue.
    const control = await world({ mcpIn: 'parent' })
    const c1 = await control.turn('parent', [{ text: 'one' }], { catalogue: false })
    const c2 = await control.turn('parent', [{ text: 'two' }], { catalogue: false })
    fx?.dispose()
    // The same thread switched on for a turn, with a lookup and a hidden tool's call, then off again.
    const subject = await world({ mcpIn: 'parent' })
    const s1 = await subject.turn('parent', [{ text: 'one' }], { catalogue: false })
    const on = await subject.turn('parent', [{ tool: { name: 'tool_catalogue', args: { group: 'threads' } } }, { tool: { name: 'use_tool', args: { tool: 'thread_list' } } }, { text: 'mid' }])
    expect(on.result).toMatchObject({ text: 'mid' })
    expect(toolNames(on.requests[0]!)).not.toContain('thread_list')
    const s2 = await subject.turn('parent', [{ text: 'two' }], { catalogue: false })
    for (const turnOf of [c1, c2, s1, s2]) expect(turnOf.requests).toHaveLength(1)
    // Each request in full, its folders written as placeholders (each world has its own), and the second turn's without the
    // history before its own message (the subject's has the catalogue turn in it).
    const placed = (request: RecordedRequest, where: { projects: Record<string, string>; scratch: string }) =>
      request.body.split(where.projects.parent).join('<project>').split(where.projects.other).join('<other>').split(where.scratch).join('<scratch>')
    const latest = (text: string) => {
      const parsed = JSON.parse(text) as Body
      return JSON.stringify({ ...parsed, messages: [parsed.messages[0], parsed.messages.at(-1)] })
    }
    expect(placed(s1.requests[0]!, subject)).toBe(placed(c1.requests[0]!, control))
    expect(latest(placed(s2.requests[0]!, subject))).toBe(latest(placed(c2.requests[0]!, control)))
    // Off again, the hidden tools are declared again, and nothing says the catalogue.
    expect(toolNames(s2.requests[0]!)).toContain('thread_list')
    expect(s2.requests[0]!.body).not.toMatch(/Tool groups:/)
  }, 240_000)
})
