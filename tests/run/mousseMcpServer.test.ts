import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppToolTurns, ToolRegistry, type McpTurnBinding } from '../../src/mms/run/mcp/appTools'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import type { Socket } from 'node:net'
import { BOUNDARY_NOTICE_HEADER, COMPACT_TOOLS_LIST_BUDGET_BYTES, MCP_ERROR_CODES, MousseMcpServer, compactListedTool, compactListedTools, type McpToolBoundary } from '../../src/mms/run/mcp/MousseMcpServer'
import { runStdioBridge } from '../../src/mms/run/mcp/stdioBridge'
import { PassThrough } from 'node:stream'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import type { CallAttribution } from '../../src/mms/run/nativeHelpers'

async function rpc(url: string, token: string | null, body: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token === null ? {} : { Authorization: `Bearer ${token}` })
    },
    body: JSON.stringify(body)
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })

describe('MousseMcpServer (SPEC §15.1)', () => {
  let fx: DelegationFixture | undefined
  let server: MousseMcpServer | undefined
  afterEach(async () => {
    await server?.stop()
    server = undefined
    fx?.dispose()
    fx = undefined
  })

  const setup = async (hostOverrides: Parameters<typeof fakeAppToolHost>[0] = {}, options: { boundary?: McpToolBoundary; attribute?: (threadId: string, meta: unknown) => Promise<CallAttribution> } = {}) => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const credentials = new McpCredentials(fx.store)
    const fake = fakeAppToolHost(hostOverrides)
    const { registry, turns } = appToolRegistry(fx.engine, fake.host)
    server = new MousseMcpServer({ credentials, registry, ...(options.boundary ? { boundary: options.boundary } : {}), ...(options.attribute ? { attribute: options.attribute } : {}) })
    await server.start()
    const registered = turns.register(appTurn({ threadId: 'thread-a', runId: run.runId }))
    const bearer = (input: { runId?: string; instanceId?: string; binding?: McpTurnBinding; generation?: string } = {}) =>
      server!.bearerForTurn({
        threadId: 'thread-a', instanceId: input.instanceId ?? 'codex', runId: input.runId ?? run.runId,
        binding: input.binding ?? 'drained_turn', generation: input.generation ?? 'codex|default|0|0'
      })!
    const attachment = bearer()
    return { fx, run, credentials, server, attachment, bearer, turns, registered, ...fake }
  }

  describe('notices handed over with a tool result (McpToolBoundary)', () => {
    const stubBoundary = (onDeliver: () => void = () => undefined) => {
      const release = vi.fn()
      const boundary: McpToolBoundary = { deliver: vi.fn(() => (onDeliver(), { text: 'a subagent finished', release })) }
      return { boundary, release }
    }

    it('come as their own block after the tool\'s result, and stay delivered once the response is written', async () => {
      const { boundary, release } = stubBoundary()
      const { server, attachment } = await setup({}, { boundary })
      const read = await rpc(server.url, attachment.token, call(1, 'thread_read'))
      expect(JSON.parse(read.body.result.content[0].text).threadId).toBe('thread-a')
      expect(read.body.result.content[1]).toEqual({ type: 'text', text: `${BOUNDARY_NOTICE_HEADER}\n\na subagent finished` })
      expect(boundary.deliver).toHaveBeenCalledWith({ threadId: 'thread-a', runId: expect.any(String) })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(release).not.toHaveBeenCalled()
    })

    it('are released when the connection closes after they were handed over and before the response is written', async () => {
      // The connection drops at the one point that matters: inside `deliver`, before the server writes anything.
      let sockets: Set<Socket> = new Set()
      const { boundary, release } = stubBoundary(() => {
        for (const socket of sockets) socket.destroy()
      })
      const { server, attachment } = await setup({}, { boundary })
      sockets = (server as unknown as { sockets: Set<Socket> }).sockets
      await expect(rpc(server.url, attachment.token, call(1, 'thread_read'))).rejects.toThrow()
      expect(boundary.deliver).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))
    })
  })

  describe("a native helper's call under its hosting run's credential", () => {
    const withMeta = (id: number, name: string, meta: Record<string, unknown>, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: meta } })
    const attribution = (byToolUse: Record<string, CallAttribution>) => vi.fn(async (_threadId: string, meta: unknown) => byToolUse[String((meta as Record<string, unknown> | undefined)?.['claudecode/toolUseId'])] ?? { kind: 'host' as const })

    it('takes none of the run\'s notices; the run\'s own call keeps them', async () => {
      const boundary: McpToolBoundary = { deliver: vi.fn(() => ({ text: 'a subagent finished', release: () => undefined })) }
      const attribute = attribution({ toolu_h: { kind: 'helper', agentId: 'toolu_A' }, toolu_u: { kind: 'unattributed' } })
      const { server, attachment } = await setup({}, { boundary, attribute })
      for (const [id, toolUseId] of [[1, 'toolu_h'], [2, 'toolu_u']] as const) {
        // Reading the hosting thread is delegable: it works, with no notice handed over.
        const read = await rpc(server.url, attachment.token, withMeta(id, 'thread_read', { 'claudecode/toolUseId': toolUseId }))
        expect(JSON.parse(read.body.result.content[0].text).threadId).toBe('thread-a')
        expect(read.body.result.content).toHaveLength(1)
      }
      expect(boundary.deliver).not.toHaveBeenCalled()
      expect(attribute).toHaveBeenCalledWith('thread-a', { 'claudecode/toolUseId': 'toolu_h' })
      const own = await rpc(server.url, attachment.token, withMeta(3, 'thread_read', { 'claudecode/toolUseId': 'toolu_own' }))
      expect(own.body.result.content[1]).toEqual({ type: 'text', text: `${BOUNDARY_NOTICE_HEADER}\n\na subagent finished` })
    })
  })

  it('omits orchestration instructions on MCP initialize so adapters deliver sessionInstructions once', async () => {
    const { server, attachment } = await setup()
    const init = await rpc(server.url, attachment.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
    })
    expect(init.status).toBe(200)
    expect(init.body.result.instructions).toBeUndefined()
  })

  it('rejects a missing, invalid or revoked token with 401, and every call after revokeThread', async () => {
    const { server, attachment, credentials, run, bearer } = await setup()
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
    const missing = await rpc(server.url, null, list)
    expect(missing.status).toBe(401)
    expect(missing.body.error.code).toBe(MCP_ERROR_CODES.mousse_unauthorized)
    expect((await rpc(server.url, 'invalid', list)).status).toBe(401)
    expect((await rpc(server.url, attachment.token, list)).status).toBe(200)

    credentials.revokeForRun(run.runId)
    expect((await rpc(server.url, attachment.token, list)).status).toBe(401)

    const second = bearer({ instanceId: 'p' })
    expect(second.token).not.toBe(attachment.token)
    expect((await rpc(server.url, second.token, list)).status).toBe(200)
    server.revokeThread('thread-a')
    expect((await rpc(server.url, second.token, list)).status).toBe(401)
  })

  it('an old-epoch bearer reaches no handler during a newer run, nor after an engine or account switch', async () => {
    const { server, fx, run, bearer, turns, enqueued } = await setup()
    const old = bearer()
    // Turn N ended undrained (Stop): its bearer is rotated.
    server.turnEnded({ threadId: 'thread-a', runId: run.runId, tokenHash: old.tokenHash, settlement: { status: 'aborted' } })
    fx.engine.markTerminal(run.runId, 'interrupted')
    const next = await fx.runningRun('thread-a')
    turns.register(appTurn({ threadId: 'thread-a', runId: next.runId }))
    const fresh = bearer({ runId: next.runId })
    expect(fresh.token).not.toBe(old.token)
    expect((await rpc(server.url, old.token, call(1, 'thread_send', { content: 'late' }))).status).toBe(401)
    expect(enqueued).toEqual([])
    expect((await rpc(server.url, fresh.token, call(2, 'thread_send', { content: 'now' }))).body.result.isError).toBeUndefined()
    // A new runtime for the instance (an engine or account switch) is a new epoch: the bearer of the old one is closed.
    const switched = bearer({ runId: next.runId, generation: 'codex|default|1|0' })
    expect(switched.token).not.toBe(fresh.token)
    expect((await rpc(server.url, fresh.token, call(3, 'thread_send', { content: 'stale' }))).status).toBe(401)
    expect(enqueued.map((item) => (item.input as { content: string }).content)).toEqual(['now'])
  })

  it('a drained Codex turn keeps its bearer: the calls Mousse received match what the runtime announced', async () => {
    const { server, fx, run, bearer, turns } = await setup()
    const first = bearer()
    await rpc(server.url, first.token, call(1, 'task_list'))
    expect(server.turnEnded({ threadId: 'thread-a', runId: run.runId, tokenHash: first.tokenHash, settlement: { status: 'completed', drain: { mousseCalls: 1, toolsSettled: true } } })).toBe('kept')
    fx.engine.markTerminal(run.runId, 'completed')
    const next = await fx.runningRun('thread-a')
    turns.register(appTurn({ threadId: 'thread-a', runId: next.runId }))
    expect(bearer({ runId: next.runId }).token).toBe(first.token)
    expect((await rpc(server.url, first.token, call(2, 'task_list'))).body.result.isError).toBeUndefined()
  })

  it('a completed Codex turn whose Mousse call Codex never completed rotates, and the old bearer is refused next turn', async () => {
    const { server, fx, run, bearer, turns, enqueued } = await setup()
    const first = bearer()
    await rpc(server.url, first.token, call(1, 'task_list'))
    // Codex announced the call, Mousse answered it, but Codex sent no completion of its own (the
    // service closed the row when the turn ended): the turn is not proven drained.
    expect(server.turnEnded({ threadId: 'thread-a', runId: run.runId, tokenHash: first.tokenHash, settlement: { status: 'completed', drain: { mousseCalls: 1, toolsSettled: false } } })).toBe('rotated')
    fx.engine.markTerminal(run.runId, 'completed')
    const next = await fx.runningRun('thread-a')
    turns.register(appTurn({ threadId: 'thread-a', runId: next.runId }))
    const fresh = bearer({ runId: next.runId })
    expect(fresh.token).not.toBe(first.token)
    // A late call of turn N on its old bearer reaches nothing in turn N+1.
    expect((await rpc(server.url, first.token, call(2, 'thread_send', { content: 'late' }))).status).toBe(401)
    expect(enqueued).toEqual([])
  })

  it('sends a tool\'s images as MCP image content', async () => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const turns = new AppToolTurns()
    turns.register(appTurn({ threadId: 'thread-a', runId: run.runId }))
    const registry = new ToolRegistry({ activeRunId: (threadId) => fx!.store.getActiveRun(threadId)?.runId ?? null, turns })
    registry.register({ name: 'look', description: '', inputSchema: { type: 'object' }, access: 'reads', class: 'read', handler: () => ({ text: 'see', images: [{ data: 'AAAA', mimeType: 'image/png' }] }) })
    server = new MousseMcpServer({ credentials: new McpCredentials(fx.store), registry })
    await server.start()
    const { token } = server.bearerForTurn({ threadId: 'thread-a', instanceId: 'codex', runId: run.runId, binding: 'drained_turn', generation: 'g' })!
    const result = await rpc(server.url, token, call(1, 'look'))
    expect(result.body.result.content).toEqual([{ type: 'text', text: 'see' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }])
  })

  it('relays stdio JSON-RPC lines through the stdio bridge', async () => {
    const { server, attachment } = await setup()
    const input = new PassThrough()
    const output = new PassThrough()
    const lines: string[] = []
    output.on('data', (chunk) => lines.push(...String(chunk).split('\n').filter(Boolean)))
    const done = runStdioBridge({ url: server.url, token: attachment.token, input, output })
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    input.end()
    await done
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ jsonrpc: '2.0', id: 7, result: {} }])

    const denied = new PassThrough()
    const deniedOut: string[] = []
    const out = new PassThrough()
    out.on('data', (chunk) => deniedOut.push(...String(chunk).split('\n').filter(Boolean)))
    const relay = runStdioBridge({ url: server.url, token: 'wrong', input: denied, output: out })
    denied.end(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' })}\n`)
    await relay
    expect(JSON.parse(deniedOut[0])).toMatchObject({ id: 8, error: { code: MCP_ERROR_CODES.mousse_unauthorized } })
  })

  it('maps transport failures to HTTP statuses, an unknown tool to its JSON-RPC code, and a refused tool to a refusal result', async () => {
    const { server, attachment, bearer } = await setup()
    const post = (body: string, path = '/mcp') => fetch(`${server.url.replace(/\/mcp$/, '')}${path}`, {
      method: 'POST', body,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${attachment.token}` }
    })
    expect((await post('{}', '/elsewhere')).status).toBe(404)
    const malformed = await post('{not json')
    expect(malformed.status).toBe(400)
    expect((await malformed.json()).error.code).toBe(-32700)
    const oversized = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', padding: 'x'.repeat(4 * 1024 * 1024 + 1) }))
    expect(oversized.status).toBe(400)
    expect((await oversized.json()).error.message).toMatch(/request body too large/)

    const unknown = await rpc(server.url, attachment.token, call(2, 'no_such_tool'))
    // The codes are the wire contract provider runtimes see, so they are pinned literally (-32601 is JSON-RPC's method-not-found).
    expect(unknown.body.error).toMatchObject({ code: -32601, data: { reason: 'mousse_unknown_tool' } })
    // A tool that fails on its own input is a tool result the model can read, not a protocol error.
    const invalid = await rpc(server.url, attachment.token, call(4, 'task_update', { id: '' }))
    expect(invalid.body.error).toBeUndefined()
    expect(invalid.body.result.isError).toBe(true)
  })

  describe('in-flight tool calls', () => {
    /** Threads a and b each hold a live run and a `hang` tool that waits for its abort signal. */
    const hanging = async () => {
      fx = delegationFixture()
      await fx.runningRun('thread-a'); await fx.runningRun('thread-b')
      const started: string[] = [], reasons = new Map<string, string>()
      const turns = new AppToolTurns()
      const registry = new ToolRegistry({ activeRunId: (threadId) => fx!.store.getActiveRun(threadId)?.runId ?? null, turns })
      registry.register({
        name: 'hang', description: 'waits for its abort signal', inputSchema: { type: 'object' }, access: 'actsAsCaller', class: 'read',
        handler: (_args, ctx) => new Promise((resolve) => {
          started.push(ctx.caller.threadId)
          ctx.signal.addEventListener('abort', () => { reasons.set(ctx.caller.threadId, String((ctx.signal.reason as Error)?.message)); resolve({ text: 'aborted' }) }, { once: true })
        })
      })
      const credentials = new McpCredentials(fx.store)
      server = new MousseMcpServer({ credentials, registry })
      await server.start()
      const attach = (threadId: string) => {
        const runId = fx!.store.getActiveRun(threadId)!.runId
        turns.register(appTurn({ threadId, runId }))
        return { runId, ...server!.bearerForTurn({ threadId, instanceId: 'p', runId, binding: 'drained_turn', generation: 'g' })! }
      }
      const callHang = (token: string, signal?: AbortSignal) => fetch(server!.url, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
        body: JSON.stringify(call(1, 'hang'))
      })
      return { a: attach('thread-a'), b: attach('thread-b'), started, reasons, callHang, credentials }
    }

    it.each([
      ['turnEnded', (s: MousseMcpServer, runId: string) => s.turnEnded({ threadId: 'thread-a', runId, settlement: { status: 'completed' } }), 'The turn of thread thread-a ended'],
      ['revokeThread', (s: MousseMcpServer) => s.revokeThread('thread-a'), 'Thread thread-a credentials were revoked']
    ])('%s aborts that thread\'s in-flight call and no other thread\'s', async (_name, end, reason) => {
      const { a, b, started, reasons, callHang } = await hanging()
      const first = callHang(a.token), other = callHang(b.token)
      await vi.waitFor(() => expect(started.sort()).toEqual(['thread-a', 'thread-b']))
      end(server!, a.runId)
      await first.then((response) => response.text())
      expect(reasons.get('thread-a')).toBe(reason)
      expect(reasons.has('thread-b')).toBe(false)
      server!.turnEnded({ threadId: 'thread-b', runId: b.runId, settlement: { status: 'completed' } })
      await other.then((response) => response.text())
      expect(reasons.get('thread-b')).toBe('The turn of thread thread-b ended')
    })

    it('a call still running when its turn ends counts against the drained proof, so the bearer rotates', async () => {
      const { a, started, callHang } = await hanging()
      const pending = callHang(a.token)
      await vi.waitFor(() => expect(started).toEqual(['thread-a']))
      expect(server!.turnEnded({ threadId: 'thread-a', runId: a.runId, tokenHash: a.tokenHash, settlement: { status: 'completed', drain: { mousseCalls: 1, toolsSettled: true } } })).toBe('rotated')
      await pending.then((response) => response.text())
      const list = await rpc(server!.url, a.token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      expect(list.status).toBe(401)
    })

    it('stop aborts every in-flight call, and a closed client connection aborts its own call', async () => {
      const { a, b, started, reasons, callHang } = await hanging()
      const closing = new AbortController()
      const dropped = callHang(a.token, closing.signal).catch(() => undefined)
      await vi.waitFor(() => expect(started).toEqual(['thread-a']))
      closing.abort()
      await dropped
      await vi.waitFor(() => expect(reasons.has('thread-a')).toBe(true))
      const surviving = callHang(b.token).catch(() => undefined)
      await vi.waitFor(() => expect(started).toEqual(['thread-a', 'thread-b']))
      await server!.stop()
      await surviving
      expect(reasons.get('thread-b')).toBe('The Mousse MCP server stopped')
    })
  })

  describe('Antigravity budgeted schema rendering', () => {
    type ListedProperty = { type?: unknown; enum?: unknown[]; anyOf?: unknown[]; description?: string }
    type ListedEntry = {
      name: string
      description: string
      inputSchema: { type: 'object'; properties?: Record<string, ListedProperty>; required?: string[] }
    }
    const findTool = (tools: ListedEntry[], name: string): ListedEntry => {
      const found = tools.find((tool) => tool.name === name)
      expect(found, `expected tool ${name}`).toBeDefined()
      return found!
    }
    const payloadBytes = (tools: ListedEntry[]) => Buffer.byteLength(JSON.stringify({ tools }), 'utf8')

    it('keeps tools/list within the 64 KiB budget while preserving essential constraints and combined workspace enum', async () => {
      const { server, fx, run, bearer, turns } = await setup()
      const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }

      const codex = bearer({ instanceId: 'codex', generation: 'codex|default|0|0' })
      const codexTools = (await rpc(server.url, codex.token, list)).body.result.tools as ListedEntry[]

      fx.engine.markTerminal(run.runId, 'completed')
      const next = await fx.runningRun('thread-a')
      turns.register(appTurn({ threadId: 'thread-a', runId: next.runId }))
      const antigravity = bearer({ instanceId: 'antigravity', runId: next.runId, generation: 'antigravity|default|0|0' })
      const agyTools = (await rpc(server.url, antigravity.token, list)).body.result.tools as ListedEntry[]

      const codexBytes = payloadBytes(codexTools)
      const agyBytes = payloadBytes(agyTools)
      expect(agyBytes).toBeLessThanOrEqual(COMPACT_TOOLS_LIST_BUDGET_BYTES)
      expect(agyTools.map((tool) => tool.name)).toEqual(codexTools.map((tool) => tool.name))
      if (codexBytes > COMPACT_TOOLS_LIST_BUDGET_BYTES) {
        expect(agyBytes).toBeLessThan(codexBytes)
        expect(findTool(agyTools, 'thread_send').inputSchema.properties?.clientRequestId?.description).toBeUndefined()
      }

      // Exercise compaction directly on the real catalogue even if the fixture alone sits under 64 KiB.
      const compacted = codexTools.map((tool) => compactListedTool(tool)) as ListedEntry[]
      expect(payloadBytes(compacted)).toBeLessThan(codexBytes)
      expect(findTool(compacted, 'thread_send').inputSchema.properties?.clientRequestId?.description).toBeUndefined()

      for (const listed of [codexTools, agyTools, compacted]) {
        const workspace = findTool(listed, 'thread_create').inputSchema.properties?.workspace
        expect(workspace?.type).toBe('string')
        expect(workspace?.anyOf).toBeUndefined()
        expect(workspace?.enum).toEqual(expect.arrayContaining(['isolated', 'shared', 'project', 'new_worktree', 'existing_worktree']))
        expect(workspace?.description).toContain('isolated')
        expect(workspace?.description).toContain('shared')
        expect(workspace?.description).toContain('project')
        expect(workspace?.description).toContain('new_worktree')

        // Essential field rules previously deleted by the 50-char cap remain intact.
        expect(findTool(listed, 'thread_read').inputSchema.properties?.view?.description).toMatch(/delegations/i)
        expect(findTool(listed, 'thread_list').inputSchema.properties?.cursor?.description).toMatch(/nextCursor/)
        expect(findTool(listed, 'thread_send').inputSchema.properties?.runId?.description).toMatch(/active run/i)
        expect(findTool(listed, 'thread_wait').inputSchema.properties?.runId?.description).toMatch(/active run/i)
        expect(findTool(listed, 'question_ask').inputSchema.properties?.wait?.description).toMatch(/false:/i)
      }
    })

    it('steps down budgets by shedding tool and non-essential prose before essential constraints, without dropping tools', () => {
      const synthetic = [
        {
          name: 'sample_read',
          description: 'Read a sample resource with lots of verbose narrative prose. '.repeat(12),
          inputSchema: {
            type: 'object',
            required: ['mode'],
            properties: {
              mode: { anyOf: [{ type: 'string', const: 'fast' }, { type: 'string', const: 'full' }], description: 'Choose fast or full.' },
              view: { type: 'string', enum: ['summary', 'events', 'delegations'], description: 'Defaults to events. delegations: work delegated by your thread.' },
              cursor: { type: 'string', description: 'nextCursor of the page before, from the same thread and arguments.' },
              runId: { type: 'string', description: 'The running run to join or wait on; active run when omitted.' },
              wait: { type: 'boolean', description: 'true (default): wait for answers. false: ask and keep working.' },
              extraNote: { type: 'string', description: 'Verbose non-essential commentary that should be shed before essential field rules. '.repeat(4) },
              clientRequestId: { type: 'string', description: 'Reuse only to retry the same call.' }
            }
          }
        },
        {
          name: 'sample_other',
          description: 'Another tool with verbose top-level narrative text. '.repeat(12),
          inputSchema: {
            type: 'object',
            properties: {
              fluff: { type: 'string', description: 'More non-essential prose that should trim before essential constraints. '.repeat(4) }
            }
          }
        }
      ]

      const full = compactListedTools(synthetic, 100_000) as ListedEntry[]
      expect(full[0].inputSchema.properties?.extraNote?.description).toContain('Verbose non-essential')
      expect(full[0].inputSchema.properties?.clientRequestId?.description).toContain('retry the same call')

      // Budget 950 sits between the 100/180/48 profile (1172 bytes) and the 72/160/0 profile (922 bytes),
      // so non-essential prose drops before essential constraints are touched.
      const tightBudget = 950
      const tight = compactListedTools(synthetic, tightBudget) as ListedEntry[]
      expect(payloadBytes(tight)).toBeLessThanOrEqual(tightBudget)
      expect(tight.map((tool) => tool.name)).toEqual(['sample_read', 'sample_other'])
      expect(tight[0].inputSchema.properties?.mode).toMatchObject({ type: 'string', enum: ['fast', 'full'] })
      expect(tight[0].inputSchema.properties?.mode?.anyOf).toBeUndefined()
      expect(tight[0].inputSchema.properties?.clientRequestId?.description).toBeUndefined()
      expect(tight[0].inputSchema.properties?.extraNote?.description).toBeUndefined()
      expect(tight[0].inputSchema.properties?.view?.description).toMatch(/delegations/i)
      expect(tight[0].inputSchema.properties?.cursor?.description).toMatch(/nextCursor/)
      expect(tight[0].inputSchema.properties?.runId?.description).toMatch(/active run/i)
      expect(tight[0].inputSchema.properties?.wait?.description).toMatch(/false:/i)

      // Even an impossible budget keeps every tool and its structural schema intact.
      const minimal = compactListedTools(synthetic, 1) as ListedEntry[]
      expect(minimal.map((tool) => tool.name)).toEqual(['sample_read', 'sample_other'])
      expect(minimal[0].inputSchema.required).toEqual(['mode'])
      expect(minimal[0].inputSchema.properties?.mode).toMatchObject({ type: 'string', enum: ['fast', 'full'] })
    })
  })
})
