/**
 * What a thread's credential lists and what a turn may use (PR 2 §2 "Tool lists across turns"): the
 * list is stable for the thread whatever the turn's mode; the turn's own limits apply at call time.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { MousseMcpServer } from '../../src/mms/run/mcp/MousseMcpServer'
import type { BrowserRuntimePort } from '../../src/shared/browser/runtime'
import { canonicalToolName } from '../../src/shared/toolAliases'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { callTool, listTools } from './appToolVendorFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

/** The new tools listed for a read-only child through an old variant of theirs that was read-only-safe (`listsAsVariant`). */
const readOnlySafeVariants = (registry: { variantTools(): Array<{ name: string; readOnlySafe?: boolean }> }) =>
  new Set(registry.variantTools().filter((tool) => tool.readOnlySafe === true).map((tool) => canonicalToolName(tool.name)))

describe('listing and per-turn availability over the server', () => {
  let fx: DelegationFixture | undefined
  let server: MousseMcpServer | undefined
  afterEach(async () => {
    await server?.stop()
    server = undefined
    fx?.dispose()
    fx = undefined
  })

  const setup = async (hostOverrides: Parameters<typeof fakeAppToolHost>[0] = {}, turn: Partial<Parameters<typeof appTurn>[0]> = {}) => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const fake = fakeAppToolHost(hostOverrides)
    const { registry, turns } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'thread-a', runId: run.runId, ...turn }))
    server = new MousseMcpServer({ credentials: new McpCredentials(fx.store), registry })
    await server.start()
    const bearer = () =>
      server!.bearerForTurn({ threadId: 'thread-a', instanceId: 'codex', runId: run.runId, binding: 'drained_turn', generation: 'g' })!
    return { run, registry, bearer, ...fake }
  }

  it('a tool the turn cannot use now is a tool error that says why, not a protocol error', async () => {
    const browser: BrowserRuntimePort = { resolveTarget: () => ({ backend: 'managed-chromium' }), dispatch: async () => ({}) }
    const { bearer, host } = await setup({ browserRuntime: () => browser }, { settingsEnabled: (name) => name !== 'question_ask' })
    const mcp = bearer()
    const tools = await listTools(mcp)
    expect(tools).toEqual(expect.arrayContaining(['question_ask', 'browser_open']))
    const off = await callTool(mcp, 'question_ask', { questions: [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }] }] })
    expect(off).toMatchObject({ status: 200, error: undefined, isError: true })
    expect(refusalOf(off)).toMatchObject({ message: 'Tool "question_ask" is disabled in Settings → Skills & MCP.', refused: { code: 'unavailable' } })
    expect(host.askUser).not.toHaveBeenCalled()
    const unbound = await callTool(mcp, 'browser_open', {})
    expect(unbound).toMatchObject({ status: 200, error: undefined, isError: true })
    expect(refusalOf(unbound)?.message).toMatch(/^Browser tools are not bound for this turn/)
  })

  it('a read-only child lists only reads and read-only-safe tools, and the others are refused', async () => {
    const { bearer, registry } = await setup({ readOnlyThread: () => true })
    const mcp = bearer()
    const tools = await listTools(mcp)
    const viaVariant = readOnlySafeVariants(registry)
    const expected = registry.listFor({ readOnly: false }).filter((tool) => tool.access === 'reads' || tool.access === 'readsOthers' || tool.readOnlySafe || tool.messageIntent !== undefined || viaVariant.has(tool.name)).map((tool) => tool.name).sort()
    expect(tools).toEqual(expected)
    // thread_stop is listed for its subagent variant only: a Stop of a thread it names is refused, as before.
    expect(tools).toContain('thread_stop')
    expect(refusalOf(await callTool(mcp, 'thread_stop', { threadId: 'thread-b', runId: 'run-b' }))).toMatchObject({ code: 'mousse_read_only' })
    expect(tools).toEqual(expect.arrayContaining(['thread_read', 'queue_list', 'question_ask']))
    expect(tools).not.toContain('thread_fork')
    expect(tools).not.toContain('queue_enqueue')
    const refused = await callTool(mcp, 'queue_enqueue', { content: 'x' })
    expect(refusalOf(refused)).toMatchObject({ code: 'mousse_read_only', refused: { code: 'lacks_capability', lacks: 'threads.manage' } })
  })
})
