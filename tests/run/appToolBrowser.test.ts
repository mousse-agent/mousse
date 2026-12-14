/**
 * The browser tools over MCP (PR 2 §2): a turn's trusted browser binding decides what runs, and a
 * vendor runtime gets the browser through Mousse's MCP server.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPolicyService } from '../../src/mms/execution/ExecutionPolicyService'
import type { BrowserExecutionBinding } from '../../src/mms/orchestrator/browser'
import { mainBrowserBinding } from '../../src/mms/platform/mainBrowserBinding'
import { McpCredentials } from '../../src/mms/run/mcp/McpCredentials'
import { MousseMcpServer } from '../../src/mms/run/mcp/MousseMcpServer'
import { BROWSER_AUTOMATION_TOOLS, type BrowserAutomationTool, type BrowserToolContext, type BrowserToolOutput } from '../../src/shared/browser/automation'
import type { BrowserRuntimePort } from '../../src/shared/browser/runtime'
import { refused } from '../../src/mms/run/mcp/appTools/refusal'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { callTool, listTools, VendorAdapter, vendorDaemon, type VendorDaemon } from './appToolVendorFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { waitFor } from './phase6Fixture'

const PROFILE = 'profile-1'
const PNG = 'iVBORw0KGgo='

/** A browser port that records what reached it; `hang` tools wait for their call's abort signal. */
function fakeBrowserPort(options: { hang?: BrowserAutomationTool[] } = {}) {
  const dispatched: Array<{ name: BrowserAutomationTool; args: unknown; context: BrowserToolContext }> = []
  const screenshots: Array<{ sessionId: string; artifactId: string }> = []
  const port: BrowserRuntimePort = {
    resolveTarget: () => ({ backend: 'managed-chromium' }),
    requestAccess: vi.fn(async () => 'already-allowed' as const),
    dispatch: async (context, name, args) => {
      dispatched.push({ name, args, context })
      if (options.hang?.includes(name))
        await new Promise<void>((resolve) => context.signal?.addEventListener('abort', () => resolve(), { once: true }))
      return {
        observation: { sessionId: 'session-1', tabId: 'tab-1', url: 'http://127.0.0.1/', title: 'Fixture', screenshot: { artifactId: 'shot-1', pixelWidth: 2, pixelHeight: 2 } }
      } as unknown as BrowserToolOutput
    },
    readScreenshot: async (_context, sessionId, artifactId) => {
      screenshots.push({ sessionId, artifactId })
      return { data: PNG, mimeType: 'image/png' }
    }
  }
  return { port, dispatched, screenshots }
}

/** A structured binding allowing every browser tool for `threadId`'s turn. */
function browserBinding(threadId: string, turnId: string, vision: boolean): BrowserExecutionBinding {
  const policy = new ExecutionPolicyService().snapshot(PROFILE, {
    allowedTools: [...BROWSER_AUTOMATION_TOOLS],
    allowedCapabilities: ['browser.session', 'browser.observe', 'browser.action', 'browser.extract', 'browser.task'],
    allowedEffects: ['read', 'external'],
    maxToolCalls: 100,
    maxElapsedMs: 60_000
  })
  return {
    execution: { profileId: PROFILE, threadId, turnId, runId: turnId, actor: { kind: 'main' }, policySnapshotId: policy.id, source: 'gui', cancellationId: turnId },
    policy,
    mode: 'structured',
    vision
  }
}

describe('browser tools over MCP', () => {
  let fx: DelegationFixture | undefined
  let server: MousseMcpServer | undefined
  afterEach(async () => {
    await server?.stop()
    server = undefined
    fx?.dispose()
    fx = undefined
  })

  const setup = async (input: { runtime?: boolean; vision?: boolean; bound?: boolean; settingsEnabled?: (name: string) => boolean; threadCatalogue?: boolean } = {}) => {
    fx = delegationFixture()
    const run = await fx.runningRun('thread-a')
    const browser = fakeBrowserPort()
    const fake = fakeAppToolHost(input.runtime === false ? {} : { browserRuntime: () => browser.port })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({
      threadId: 'thread-a',
      runId: run.runId,
      ...(input.bound === false ? {} : { browser: browserBinding('thread-a', run.runId, input.vision ?? true) }),
      ...(input.settingsEnabled ? { settingsEnabled: input.settingsEnabled } : {}),
      ...(input.threadCatalogue ? { threadCatalogue: true } : {})
    }))
    const ctx = (signal?: AbortSignal) => request({ threadId: 'thread-a', runId: run.runId, ...(signal ? { signal } : {}) })
    return { run, registry, ctx, ...browser }
  }

  it('a vision binding returns the screenshot as an image, also as MCP image content through the server', async () => {
    const { registry, ctx, dispatched, screenshots, run } = await setup({ vision: true })
    const outcome = await registry.call('browser_screenshot', { sessionId: 'session-1' }, ctx())
    expect(outcome.isError).toBeFalsy()
    expect(outcome.images).toEqual([{ data: PNG, mimeType: 'image/png' }])
    expect(dispatched.map((call) => call.name)).toEqual(['browser_screenshot'])
    expect(dispatched[0].context).toMatchObject({ vision: true, target: { backend: 'managed-chromium' }, execution: { threadId: 'thread-a', turnId: run.runId } })
    expect(screenshots).toEqual([{ sessionId: 'session-1', artifactId: 'shot-1' }])

    server = new MousseMcpServer({ credentials: new McpCredentials(fx!.store), registry })
    await server.start()
    const bearer = server.bearerForTurn({ threadId: 'thread-a', instanceId: 'codex', runId: run.runId, binding: 'drained_turn', generation: 'g' })!
    const result = await callTool(bearer, 'browser_screenshot', { sessionId: 'session-1' })
    expect(result.error).toBeUndefined()
    expect(result.isError).toBeUndefined()
    expect(result.content).toEqual([{ type: 'text', text: expect.any(String) }, { type: 'image', data: PNG, mimeType: 'image/png' }])
  })

  it('browser_observe with includeScreenshot delivers the image to a vision turn', async () => {
    const { registry, ctx, screenshots } = await setup({ vision: true })
    const observed = await registry.call('browser_observe', { sessionId: 'session-1', includeScreenshot: true }, ctx())
    expect(observed.isError).toBeFalsy()
    expect(observed.images).toEqual([{ data: PNG, mimeType: 'image/png' }])
    expect(screenshots).toEqual([{ sessionId: 'session-1', artifactId: 'shot-1' }])
    // Without includeScreenshot nothing is read.
    const plain = await registry.call('browser_observe', { sessionId: 'session-1' }, ctx())
    expect(plain.images).toBeUndefined()
    expect(screenshots).toHaveLength(1)
  })

  it('a non-vision catalogue turn is shown and held to its own browser schema, not the widest listing', async () => {
    const { registry, ctx, dispatched } = await setup({ vision: false, threadCatalogue: true })
    const entry = (await registry.call('tool_catalogue', { tool: 'browser_act' }, ctx())).text
    expect(entry).toMatch(/^# browser_act/)
    expect(entry).not.toContain('"image-point"')
    const point = { sessionId: 'session-1', tabId: 'tab-1', generation: 1, observationId: 'o', controlLeaseId: 'l', action: { type: 'click', target: { kind: 'image-point', point: { x: 1, y: 2 } } } }
    const refusedPoint = await registry.call('use_tool', { tool: 'browser_act', arguments: point }, ctx())
    expect(refusalOf(refusedPoint)?.refused.code).toBe('invalid_arguments')
    expect(dispatched).toEqual([])
    // A vision turn's catalogue offers image-point targets.
    fx!.dispose()
    const seeing = await setup({ vision: true, threadCatalogue: true })
    expect((await seeing.registry.call('tool_catalogue', { tool: 'browser_act' }, seeing.ctx())).text).toContain('"image-point"')
  })

  it('without vision no image comes back, and browser_screenshot is refused before it reaches the port', async () => {
    const { registry, ctx, dispatched, screenshots } = await setup({ vision: false })
    const observed = await registry.call('browser_observe', { sessionId: 'session-1', includeScreenshot: true }, ctx())
    expect(observed.isError).toBeFalsy()
    expect(observed.images).toBeUndefined()
    expect(dispatched.map((call) => call.name)).toEqual(['browser_observe'])
    expect(dispatched[0].context.vision).toBe(false)

    const shot = await registry.call('browser_screenshot', { sessionId: 'session-1' }, ctx())
    expect(shot).toMatchObject({ isError: true, text: expect.stringMatching(/require a model with image input support/) })
    expect(shot.images).toBeUndefined()
    expect(dispatched.map((call) => call.name)).toEqual(['browser_observe'])
    expect(screenshots).toEqual([])
  })

  it('a turn with no binding is told the browser is not bound, and nothing is dispatched', async () => {
    const { registry, ctx, dispatched, port } = await setup({ bound: false })
    const outcome = await registry.call('browser_open', { url: 'http://127.0.0.1/' }, ctx())
    expect(refusalOf(outcome)?.message).toMatch(/^Browser tools are not bound for this turn/)
    expect(dispatched).toEqual([])
    expect(port.requestAccess).not.toHaveBeenCalled()
  })

  it('Settings turning browser_open off returns the disabled text; the other tools still run', async () => {
    const { registry, ctx, dispatched } = await setup({ settingsEnabled: (name) => name !== 'browser_open' })
    const off = await registry.call('browser_open', { url: 'http://127.0.0.1/' }, ctx())
    expect(off).toEqual(refused('unavailable', 'Tool "browser_open" is disabled in Settings → Skills & MCP.'))
    expect(dispatched).toEqual([])
    expect((await registry.call('browser_tabs', { sessionId: 'session-1' }, ctx())).isError).toBeFalsy()
    expect(dispatched.map((call) => call.name)).toEqual(['browser_tabs'])
  })


  it('the call\'s abort signal is the one dispatch receives', async () => {
    const { registry, ctx, dispatched } = await setup()
    const controller = new AbortController()
    await registry.call('browser_find', { sessionId: 'session-1', query: 'Name' }, ctx(controller.signal))
    expect(dispatched[0].context.signal).toBe(controller.signal)
  })

  it('lists the browser tools only when the host has a browser runtime', async () => {
    const { registry } = await setup()
    const listed = registry.listForThread('thread-a').map((tool) => tool.name).filter((name) => name.startsWith('browser_'))
    expect(listed.sort()).toEqual([...BROWSER_AUTOMATION_TOOLS].sort())
    fx!.dispose()
    const bare = await setup({ runtime: false })
    expect(bare.registry.listForThread('thread-a').some((tool) => tool.name.startsWith('browser_'))).toBe(false)
    const outcome = await bare.registry.call('browser_open', {}, bare.ctx())
    expect(refusalOf(outcome)?.message).toMatch(/^Browser runtime is not bound/)
  })
})

describe('browser tools of a vendor turn', () => {
  let d: VendorDaemon | undefined
  afterEach(async () => {
    await d?.dispose()
    d = undefined
  })

  it('a Claude-shaped turn gets the factory\'s binding in its app turn, and its MCP call reaches the port', async () => {
    const browser = fakeBrowserPort()
    const seen: { turn?: unknown; tools?: string[]; result?: Awaited<ReturnType<typeof callTool>>; factory: unknown[] } = { factory: [] }
    const vendor = new VendorAdapter(async ({ input, mcp }) => {
      seen.turn = d!.orch.appToolTurns.get(input.runId)
      seen.tools = await listTools(mcp!)
      seen.result = await callTool(mcp!, 'browser_screenshot', { sessionId: 'session-1' })
      return 'Looked.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setBrowserRuntime(browser.port)
    d.orch.setMainAgentBrowserFactory((turn) => {
      seen.factory.push(turn)
      return browserBinding(turn.threadId, turn.turnId, true)
    })
    const response = await d.send('Take a look')
    expect(response.runId).toBeTruthy()
    expect(seen.factory).toEqual([expect.objectContaining({ threadId: d.thread.id, mode: 'agent' })])
    expect(seen.turn).toMatchObject({ runId: response.runId, browser: { mode: 'structured', vision: true, execution: { threadId: d.thread.id } } })
    expect(seen.tools).toEqual(expect.arrayContaining([...BROWSER_AUTOMATION_TOOLS]))
    expect(seen.result!.error).toBeUndefined()
    expect(seen.result!.isError).toBeUndefined()
    expect(seen.result!.content!.at(-1)).toEqual({ type: 'image', data: PNG, mimeType: 'image/png' })
    expect(browser.dispatched.map((call) => call.name)).toEqual(['browser_screenshot'])
    expect(browser.dispatched[0].context.execution.threadId).toBe(d.thread.id)
    // The usable-tools note names the browser tools this turn may use.
    expect(vendor.bridges[0].turnPreamble).toMatch(/Usable now: .*browser_open/)
  }, 30_000)

  it('with the production binding factory, vision comes from the selected native model', async () => {
    const browser = fakeBrowserPort()
    const seen: Array<{ turn?: unknown; result?: Awaited<ReturnType<typeof callTool>> }> = []
    const vendor = new VendorAdapter(async ({ input, mcp }) => {
      seen.push({ turn: d!.orch.appToolTurns.get(input.runId), result: await callTool(mcp!, 'browser_screenshot', { sessionId: 'session-1' }) })
      return 'Looked.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setBrowserRuntime(browser.port)
    // The factory the profile installs: its binding starts with `vision: false`.
    const services = {
      profileId: 'profile-1',
      settings: { get: () => d!.settings() },
      threads: d.store,
      projects: { getProject: () => undefined },
      modeRegistry: { getModeSync: () => undefined }
    } as unknown as Parameters<typeof mainBrowserBinding>[0]
    d.orch.setMainAgentBrowserFactory((turn) => mainBrowserBinding(services, { ...turn, source: 'gui' }))
    // Claude Code hands MCP images to its models.
    await d.send('Take a look')
    expect(seen[0].turn).toMatchObject({ browser: { mode: 'structured', vision: true } })
    expect(seen[0].result!.content!.at(-1)).toEqual({ type: 'image', data: PNG, mimeType: 'image/png' })
    // A custom model the user said reads no images: the screenshot is refused before dispatch.
    const harness = (d.orch as unknown as { harness: { instances: { setModelPrefs(id: string, patch: unknown): Promise<unknown> } } }).harness
    await harness.instances.setModelPrefs('claude', { custom: [{ id: 'vendor-model', capabilities: { efforts: [], images: false } }] })
    await d.send('Look again')
    expect(seen[1].turn).toMatchObject({ browser: { vision: false } })
    expect(seen[1].result).toMatchObject({ isError: true, text: expect.stringMatching(/require a model with image input support/) })
    // The turn preamble offers a screenshot only when it can reach the model.
    expect(vendor.bridges[0].turnPreamble).toMatch(/Usable now: .*browser_screenshot/)
    expect(vendor.bridges[1].turnPreamble).toMatch(/Usable now: .*browser_observe/)
    expect(vendor.bridges[1].turnPreamble).not.toMatch(/browser_screenshot/)
    expect(browser.dispatched.map((call) => call.name)).toEqual(['browser_screenshot'])
  }, 30_000)

  it('without a browser binding the vendor turn is told why, and nothing reaches the port', async () => {
    const browser = fakeBrowserPort()
    let result: Awaited<ReturnType<typeof callTool>> | undefined
    const vendor = new VendorAdapter(async ({ mcp }) => {
      result = await callTool(mcp!, 'browser_open', {})
      return 'Tried.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setBrowserRuntime(browser.port)
    await d.send('Open the browser')
    expect(result!.error).toBeUndefined()
    expect(refusalOf(result)?.message).toMatch(/^Browser tools are not bound for this turn/)
    expect(browser.dispatched).toEqual([])
    expect(vendor.bridges[0].turnPreamble).not.toMatch(/browser_open/)
  }, 30_000)

  it('closing the MCP request aborts the signal dispatch was given', async () => {
    const browser = fakeBrowserPort({ hang: ['browser_wait'] })
    let outcome: unknown
    const vendor = new VendorAdapter(async ({ mcp }) => {
      const closing = new AbortController()
      const pending = callTool(mcp!, 'browser_wait', { sessionId: 'session-1' }, { signal: closing.signal }).catch((error: unknown) => error)
      await waitFor(() => browser.dispatched.length === 1, 'the browser_wait dispatch')
      expect(browser.dispatched[0].context.signal?.aborted).toBe(false)
      closing.abort()
      outcome = await pending
      await waitFor(() => browser.dispatched[0].context.signal?.aborted === true, 'the dispatch signal to abort')
      return 'Stopped waiting.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setBrowserRuntime(browser.port)
    d.orch.setMainAgentBrowserFactory((turn) => browserBinding(turn.threadId, turn.turnId, false))
    await d.send('Wait for the page')
    expect(outcome).toBeInstanceOf(Error)
    expect(browser.dispatched.map((call) => call.name)).toEqual(['browser_wait'])
    expect(browser.dispatched[0].context.signal?.aborted).toBe(true)
  }, 30_000)

  it('steering a turn started without a browser grant binds browser tools for a person steer, not an agent steer', async () => {
    const browser = fakeBrowserPort()
    const factoryCalls: Array<{ source?: string; fromAnotherComputer?: boolean }> = []
    let beforeSteer: Awaited<ReturnType<typeof callTool>> | undefined
    let afterAgentSteer: Awaited<ReturnType<typeof callTool>> | undefined
    let afterPersonSteer: Awaited<ReturnType<typeof callTool>> | undefined
    const vendor = new VendorAdapter(async ({ mcp, control }) => {
      // Initial turn had no browser grant.
      beforeSteer = await callTool(mcp!, 'browser_open', {})
      // An agent steer must not grant browser tools.
      d!.orch.steerThread(d!.thread.id, 'agent steer', undefined, undefined, { kind: 'agent', threadId: 'other', title: 'Other' })
      expect(control.drainSteerEntry?.()?.text).toBe('agent steer')
      afterAgentSteer = await callTool(mcp!, 'browser_open', {})
      // A person steer binds browser tools on the active turn.
      d!.orch.steerThread(d!.thread.id, 'use the mousse browser')
      expect(control.drainSteerEntry?.()?.text).toBe('use the mousse browser')
      afterPersonSteer = await callTool(mcp!, 'browser_open', {})
      return 'Done.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setBrowserRuntime(browser.port)
    d.orch.setMainAgentBrowserFactory((turn) => {
      factoryCalls.push({ source: turn.source, fromAnotherComputer: turn.fromAnotherComputer })
      // Only a GUI-rooted turn/steer gets a browser binding (simulating a remote-agent-started turn).
      return turn.source === 'gui' ? browserBinding(turn.threadId, turn.turnId, true) : undefined
    })
    await d.orch.send({ content: 'Initial turn', mode: 'agent' }, false, { threadId: d.thread.id, clientRequestId: `steer-${Math.random()}`, source: 'agent-message' })
    expect(refusalOf(beforeSteer)?.message).toMatch(/^Browser tools are not bound for this turn/)
    expect(refusalOf(afterAgentSteer)?.message).toMatch(/^Browser tools are not bound for this turn/)
    expect(afterPersonSteer!.error).toBeUndefined()
    expect(afterPersonSteer!.isError).toBeUndefined()
    expect(browser.dispatched.map((call) => call.name)).toEqual(['browser_open'])
    expect(factoryCalls).toEqual([
      { source: 'agent-message', fromAnotherComputer: undefined },
      { source: 'gui', fromAnotherComputer: undefined }
    ])
  }, 30_000)

  it('steering from another computer passes fromAnotherComputer when binding browser tools', async () => {
    const browser = fakeBrowserPort()
    const factoryCalls: Array<{ source?: string; fromAnotherComputer?: boolean }> = []
    let afterRemoteSteer: Awaited<ReturnType<typeof callTool>> | undefined
    const vendor = new VendorAdapter(async ({ mcp, control }) => {
      d!.orch.steerThread(d!.thread.id, 'open browser from laptop', undefined, undefined, undefined, undefined, undefined, { sentFrom: 'laptop' })
      expect(control.drainSteerEntry?.()?.text).toBe('open browser from laptop')
      afterRemoteSteer = await callTool(mcp!, 'browser_open', {})
      return 'Done.'
    })
    d = await vendorDaemon([vendor])
    d.orch.setBrowserRuntime(browser.port)
    d.orch.setMainAgentBrowserFactory((turn) => {
      factoryCalls.push({ source: turn.source, fromAnotherComputer: turn.fromAnotherComputer })
      return turn.source === 'gui' ? browserBinding(turn.threadId, turn.turnId, false) : undefined
    })
    await d.orch.send({ content: 'Initial turn', mode: 'agent' }, false, { threadId: d.thread.id, clientRequestId: `steer-${Math.random()}`, source: 'agent-message' })
    expect(afterRemoteSteer!.error).toBeUndefined()
    expect(afterRemoteSteer!.isError).toBeUndefined()
    expect(factoryCalls).toEqual([
      { source: 'agent-message', fromAnotherComputer: undefined },
      { source: 'gui', fromAnotherComputer: true }
    ])
  }, 30_000)
})
