import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdapterHost } from '../../src/mms/harness/adapter'
import { PI_RPC_EXACT_CAPS } from '../../src/mms/harness/drivers/pi'
import { piModelSchema } from '../../src/mms/harness/drivers/pi/profile'
import type { PiMousseTool } from '../../src/mms/harness/pi/engine'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import type { AppToolHost, BotAppToolDeps } from '../../src/mms/run/mcp/appTools'
import { botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { BROWSER_AUTOMATION_TOOLS } from '../../src/shared/browser/automation'

const BROWSER_TOOL = BROWSER_AUTOMATION_TOOLS[0]!
import { RunCounters } from '../../src/mms/harness/budget'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'
import { harness, script, setup, type Step } from './piRpcEngineFixture'
import { createReadToolDefinition } from '@earendil-works/pi-coding-agent'
import { SLIM_BUILTIN_DESCRIPTIONS } from '../../src/mms/harness/pi/extension/slimBuiltins'
import type { RecordedRequest } from './piRpcFixture'

// A personal bot's tool catalogue on the real pinned Pi child (docs/plans/bot-context.md §15): the tools it holds beyond
// its core set are registered hidden, so no request declares them, yet a direct call of one runs; a name it holds no tool
// by gets its catalogue's answer (its groups, less the switched-off); a `use_tool` call shows as the tool it ran.
// Mousse's extension built from source, the real tool registry behind a local MCP endpoint, an OpenAI-compatible mock
// on 127.0.0.1. Fake key only; nothing leaves the machine.

const cleanups: Array<() => unknown> = []
let fx: DelegationFixture | undefined
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  fx?.dispose()
  fx = undefined
})

const THREAD = 'bot-run'
const JOB: CompileInput['botTools'] = {
  workWaiting: false, escalate: true, consult: false, memory: true, scheduled: false, frontDesk: false, watcherStart: false, threads: 'read', profiler: false,
  themes: false, owner: true, tasks: true, images: false, applets: false, subagents: true, questions: false, cards: false, bots: false, catalogue: 'use_tool'
}

type Body = { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> }
const body = (request: RecordedRequest) => JSON.parse(request.body) as Body
const toolNames = (request: RecordedRequest) => (body(request).tools ?? []).map((tool) => tool.function.name)
const toolResults = (request: RecordedRequest) => body(request).messages.filter((message) => message.role === 'tool').map((message) => String(message.content))

/** compact: the chat lane (wake is the chat's) on the compact prompt profile. */
async function world(opts: { compact?: boolean; shell?: boolean; files?: string } = {}) {
  fx = delegationFixture()
  const runId = (await fx.runningRun(THREAD)).runId
  const fake = fakeAppToolHost({ botRole: () => 'activation' } as Partial<AppToolHost>)
  const wakes: Array<Record<string, unknown>> = []
  const deps = { host: { activationOf: () => ({ botId: 'b1', activationId: 'act-1', lane: 'chat' }), rows: () => ({}), wakes: { add: async (_bot: string, _activation: string, wake: Record<string, unknown>) => (wakes.push(wake), { wakeId: `w${wakes.length}`, dueAt: String(wake.dueAt) }) } }, models: { pickable: async () => [{ instanceId: 'pi:mock', entry: 'Mock', model: 'mock-model', label: 'Mock Model', efforts: [] }] }, activity: { onAppResult: () => undefined, onAllowed: () => undefined, drain: () => [] } } as unknown as BotAppToolDeps
  const { registry, turns } = appToolRegistry(fx.engine, fake.host, { bots: () => deps, botMemory: () => undefined })
  const asPi = (tool: { name: string; description: string; inputSchema: Record<string, unknown>; class: PiMousseTool['class']; hidden?: true }): PiMousseTool => ({
    name: tool.name, description: tool.description, inputSchema: piModelSchema(tool.inputSchema), class: tool.class, ...(tool.hidden ? { hidden: true as const } : {})
  })
  const { engine, recorder, project, scratch } = await setup(cleanups, {
    capabilities: { ...PI_RPC_EXACT_CAPS },
    onBotProcess: () => {},
    mousseTools: (threadId, run) => registry.listForTurn(threadId, run).map(asPi)
  })
  const botScratch = join(scratch, 'bot-scratch')
  mkdirSync(botScratch, { recursive: true })
  const base = botStarterManifest()
  const starter = opts.shell ? { ...base, tools: [...base.tools, 'shell'] } : base
  const compiled = compileBotThread({
    grant: starter, digest: botManifestDigest(starter), thread: {}, scratch: botScratch, profileHome: scratch,
    nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 600_000 }, botTools: { ...JOB, ...(opts.compact ? { frontDesk: true, subagents: false, promptProfile: 'compact' as const } : {}) }
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  // A files folder the bot's file tools may use (`BotAuthority.piFileCall`).
  const permissions = opts.files ? { ...compiled.permissions, workspace: { ...(compiled.permissions.workspace ?? { roots: [], access: 'read' as const, scratch: botScratch }), files: opts.files } } : compiled.permissions
  const authority = createBotAuthority({
    files: NO_FILE_SCOPE, activationId: 'act-1', role: 'activation', permissions, waiting: () => false,
    counters: new RunCounters(), time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null,
    catalogueOff: () => new Set(['automation'])
  })
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const call = JSON.parse(raw) as { id: string; params: { name: string; arguments: Record<string, unknown> } }
    const { clientRequestId, ...args } = call.params.arguments
    const outcome = await registry.call(call.params.name, args, {
      credential: { threadId: THREAD, runId, provider: 'pi', accessLevel: 'manage', binding: 'per_call', current: () => true },
      toolCallId: `mcp:${String(clientRequestId)}`,
      signal: new AbortController().signal
    }).catch((error: unknown) => ({ text: error instanceof Error ? error.message : String(error), isError: true }))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text: outcome.text }], isError: outcome.isError } }))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => new Promise<void>((done) => server.close(() => done())))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`

  const ledger: string[] = []
  const turn = async (steps: Step[]) => {
    turns.dropRun(runId)
    turns.register(appTurn({ threadId: THREAD, runId, turnToken: 'tt-bot', projectPath: project, bot: authority, approvals: 'never', piTools: true }))
    const before = recorder.requests.length
    recorder.respond(script(steps))
    const bridge: AdapterHost['bridge'] = { mcp: { url, token: 'fake' }, turnToken: 'tt-bot', sessionInstructions: 'You are a test bot.', turnPreamble: '', userMcp: 'proxy' }
    const h = harness(project, { threadId: THREAD, runId, prompt: 'Go' }, {
      bridge,
      bot: authority,
      tools: {
        resolveAppCall: (name, args) => registry.resolveCall(name, args, { threadId: THREAD, runId }),
        catalogueAnswer: (name, kind) => registry.catalogueAnswer(name, kind, { threadId: THREAD, runId }),
        // The run's tool ledger a bot's built-in call is recorded in before it runs.
        toolLedger: { start: (call: { id: string }) => `row-${call.id}`, commit: (row: string) => ledger.push(`commit ${row}`), failed: (row: string) => ledger.push(`failed ${row}`) } as never
      }
    })
    const outcome = await engine.startTurn(h.input, h.sink, h.ctl, h.host).then((result) => ({ result }), (error: unknown) => ({ error }))
    return { ...outcome, requests: recorder.requests.slice(before), events: h.events }
  }
  return { turn, registry, runId, wakes, ledger }
}

describe("a bot's tool catalogue on Pi (real pinned Pi child)", () => {
  it('declares no hidden tool, runs a direct call of one, answers an unknown name from its catalogue, and shows use_tool as the tool it ran', async () => {
    const { turn, registry, runId } = await world()
    const { result, requests, events } = await turn([
      { tool: { name: 'model_list', args: {} } },
      { tool: { name: 'files_reed', args: {} } },
      { tool: { name: 'use_tool', args: { tool: 'model_list', arguments: {} } } },
      { tool: { name: 'use_tool', args: { tool: 'model_list' } } },
      { tool: { name: 'use_tool', args: { tool: BROWSER_TOOL, arguments: {} } } },
      { text: 'done' }
    ] as Step[])
    expect(result).toMatchObject({ text: 'done' })
    const hidden = registry.listForTurn(THREAD, runId).filter((tool) => tool.hidden).map((tool) => tool.name)
    expect(hidden).toContain('model_list')
    expect(requests).toHaveLength(6)
    const declared = toolNames(requests[0]!)
    expect(declared).toEqual(expect.arrayContaining(['tool_catalogue', 'use_tool']))
    for (const name of hidden) expect(declared).not.toContain(name)
    for (const request of requests.slice(1)) expect(JSON.stringify(body(request).tools)).toBe(JSON.stringify(body(requests[0]!).tools))
    // The direct call of a hidden tool ran: neither Pi nor the gate refused it.
    const ran = (request: RecordedRequest) => toolResults(request).at(-1)!
    // The direct call and both use_tool forms ran model_list and returned its listing.
    for (const request of [requests[1]!, requests[3]!, requests[4]!]) expect(ran(request)).toContain('Mock Model')
    // An ungranted tool through use_tool gets the grant's reason, not a generic unavailable, and never its schema.
    expect(ran(requests[5]!)).toMatch(/"code":"not_granted".*you may not use the browser/)
    expect(ran(requests[5]!)).not.toContain('Arguments:')
    const unknown = toolResults(requests[2]!).at(-1)!
    expect(unknown).toMatch(/^You have no tool named files_reed\. The closest: files_read/)
    expect(unknown).toMatch(/^- threads:/m)
    expect(unknown).not.toMatch(/^- automation:/m)
    const titles = events.filter((event) => event.kind === 'tool').map((event) => event.title)
    expect(titles).toContain('Tool model_list')
    expect(titles).not.toContain('Tool use_tool')
  }, 120_000)

  // The compact profile (`BotPromptProfile`) declares a smaller core set; wake stays in it, slim. The bot reaches it
  // directly and through its group, and nothing it looks up or calls changes what a request declares or its instructions.
  it('on a compact turn, wake is declared slim and runs directly and through tool_catalogue then use_tool, with every request the same', async () => {
    const { turn, wakes } = await world({ compact: true })
    const { result, requests } = await turn([
      { tool: { name: 'wake', args: { inMinutes: 30, brief: 'Check the build.' } } },
      { tool: { name: 'tool_catalogue', args: { group: 'reminders' } } },
      { tool: { name: 'use_tool', args: { tool: 'wake', arguments: { inMinutes: 60, brief: 'Check the build again.' } } } },
      { text: 'done' }
    ] as Step[])
    expect(result).toMatchObject({ text: 'done' })
    expect(requests).toHaveLength(4)
    expect(toolNames(requests[0]!)).toContain('wake')
    const ran = (request: RecordedRequest) => toolResults(request).at(-1)!
    // The direct call ran: neither Pi nor the gate refused it.
    expect(ran(requests[1]!)).not.toMatch(/no tool named|not found|invalid_arguments|isError/i)
    // The group's entry gives wake with its full schema.
    expect(ran(requests[2]!)).toMatch(/^## wake$/m)
    expect(ran(requests[2]!)).toContain('"pr"')
    expect(ran(requests[3]!)).not.toMatch(/no tool named|not found|invalid_arguments/i)
    expect(wakes.map((wake) => wake.brief)).toEqual(['Check the build.', 'Check the build again.'])
    const system = (request: RecordedRequest) => JSON.stringify(body(request).messages.filter((message) => message.role === 'system'))
    for (const request of requests.slice(1)) {
      expect(JSON.stringify(body(request).tools)).toBe(JSON.stringify(body(requests[0]!).tools))
      expect(system(request)).toBe(system(requests[0]!))
    }
  }, 120_000)

  // Pi's file tools (the commands power) are declared slim on a compact turn and as Pi declares them on a full one; Pi
  // still checks and runs a call with its own definition.
  it("declares Pi's file tools slim on a compact turn only, and Pi still checks their calls", async () => {
    const declared = (request: RecordedRequest) => Object.fromEntries(((body(request).tools ?? []) as Array<{ function: { name: string; description: string; parameters: unknown } }>).map((tool) => [tool.function.name, tool.function]))
    const full = await world({ shell: true })
    const fullTurn = await full.turn([{ text: 'done' }] as Step[])
    const fullRead = declared(fullTurn.requests[0]!).read!
    expect(fullRead.description).toBe(createReadToolDefinition(process.cwd()).description)
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    fx?.dispose()
    const filesFolder = join(tmpdir(), `mousse-slim-files-${process.pid}-${Date.now()}`)
    mkdirSync(filesFolder, { recursive: true })
    cleanups.push(() => rmSync(filesFolder, { recursive: true, force: true }))
    const note = join(filesFolder, 'note.md')
    writeFileSync(note, 'slim read works\n')
    const { turn, ledger } = await world({ compact: true, shell: true, files: filesFolder })
    const { result, requests } = await turn([
      { tool: { name: 'read', args: { path: note } } },
      { tool: { name: 'read', args: {} } },
      { text: 'done' }
    ] as Step[])
    expect(result).toMatchObject({ text: 'done' })
    const tools = declared(requests[0]!)
    for (const name of ['read', 'edit', 'write', 'grep', 'find', 'ls']) {
      if (!tools[name]) continue
      expect(tools[name]!.description, name).toBe(SLIM_BUILTIN_DESCRIPTIONS[name as keyof typeof SLIM_BUILTIN_DESCRIPTIONS])
      expect(JSON.stringify(tools[name]!.parameters), name).not.toContain('"description"')
    }
    expect(tools.read).toBeDefined()
    expect(JSON.stringify(tools.read!.parameters).length).toBeLessThan(JSON.stringify(fullRead.parameters).length)
    const ran = (request: RecordedRequest) => toolResults(request).at(-1)!
    // The slim registration read the authorized file; a call without path failed Pi's own check.
    expect(ran(requests[1]!)).toContain('slim read works')
    expect(ledger).toEqual([expect.stringMatching(/^commit row-/)])
    expect(ran(requests[2]!)).toMatch(/^Validation failed for tool "read"/)
    for (const request of requests.slice(1)) expect(JSON.stringify(body(request).tools)).toBe(JSON.stringify(body(requests[0]!).tools))
  }, 180_000)
})
