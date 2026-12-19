/**
 * The generic `acp` driver behind the gateway (agent CLIs plan §3): a Custom command is added and
 * checked with an `initialize`-only handshake, runs only for interactive purposes, and a sign-in
 * changed from outside between two turns forgets the thread's native session.
 */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpConnection } from '../../src/mms/harness/acp/connection'
import { acpDriver, returnsToThisComputer } from '../../src/mms/harness/drivers/acp'
import type { Harness, TurnSpec } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'
import { testHarness } from '../../src/mms/run/testkit/harness'
import type { TurnInput } from '../../src/mms/harness/adapter'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const homes: string[] = []
const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

type Update = Record<string, unknown>
const say = (text: string): Update => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })

/**
 * The connection as the SDK runs it over stdio: an update reaches `onUpdate` only after its handler chain (some
 * microtasks), while the answer to a request settles at once. An update written just before an answer lands after it.
 */
function lateUpdates(connection: AcpConnection): AcpConnection {
  let handler: AcpConnection['onUpdate']
  return Object.defineProperty(connection, 'onUpdate', {
    get: () => (update: unknown, sessionId?: string) => {
      let chain = Promise.resolve()
      for (let step = 0; step < 50; step++) chain = chain.then(() => undefined)
      void chain.then(() => handler?.(update, sessionId))
    },
    set: (next: AcpConnection['onUpdate']) => { handler = next }
  })
}

function fixture(authMethods: unknown[] = [], options: { starts?: () => boolean; lateUpdates?: boolean; updates?: Update[]; model?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-acp-driver-'))
  homes.push(home)
  const calls: string[] = []
  const sessionCwds: string[] = []
  const agent = inProcessAgent((app) => {
    app
      .onRequest(methods.agent.initialize, () => {
        calls.push('initialize')
        if (options.starts && !options.starts()) throw new Error('agent crashed on start')
        return { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: 'fake', version: '1.2.3' }, agentCapabilities: { loadSession: false }, authMethods: authMethods as never }
      })
      .onRequest(methods.agent.authenticate, () => {
        calls.push('authenticate')
        return {}
      })
      .onRequest(methods.agent.logout, () => {
        calls.push('logout')
        return {}
      })
      .onRequest(methods.agent.session.new, (c) => {
        calls.push('session/new')
        sessionCwds.push(c.params.cwd)
        return {
          sessionId: `s${calls.length}`,
          ...(options.model ? { configOptions: [{
            id: 'model', name: 'Model', category: 'model', type: 'select',
            currentValue: options.model, options: [{ value: options.model, name: 'Listed model' }]
          }] } : {})
        }
      })
      .onRequest(methods.agent.session.prompt, async (c) => {
        calls.push(`prompt ${c.params.sessionId}`)
        for (const update of options.updates ?? [say('hello')])
          await c.client.notify(methods.client.session.update, { sessionId: c.params.sessionId, update: update as never })
        return { stopReason: 'end_turn' }
      })
  })
  let stored: unknown = {}
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
  const notices: string[] = []
  let clock = Date.now()
  const connect = (request: Parameters<typeof agent.connect>[0]) => options.lateUpdates ? lateUpdates(agent.connect(request)) : agent.connect(request)
  const harness = testHarness({ drivers: [acpDriver({ connect: (_context, request) => connect(request) })], instances, profileHome: home, now: () => clock })
  harness.setLiveHost({ notice: (_threadId, text) => notices.push(text) })
  harnesses.push(harness)
  const sink = Object.fromEntries(['text', 'thinking', 'tool', 'nativeMessages', 'compaction', 'retry', 'progress', 'usage', 'providerRef', 'providerMetrics', 'lineEdits'].map((name) => [name, vi.fn()])) as unknown as TurnSpec['sink']
  // Each turn hands over the history the previous one committed (`hello` per turn).
  const spec = (binding: TurnSpec['binding'], previous?: TurnSpec['binding'], priorHistory = previous ? 'hello' : ''): TurnSpec => ({
    binding,
    ...(previous ? { previous } : {}),
    input: { threadId: 't', instanceId: binding.instanceId, llmProvider: '', model: binding.model, mode: 'agent', prompt: 'hi', cwd: home, headEntryId: priorHistory || null, priorHistory, signal: new AbortController().signal } as unknown as TurnInput,
    sink,
    control: { delivery: noDelivery(), heartbeat: () => {} } as unknown as TurnSpec['control'],
    host: { mcp: null, context: { headEntryIdAfterTurn: (text: string) => text } } as unknown as TurnSpec['host']
  })
  return { home, harness, calls, sessionCwds, agent, notices, spec, tick: (ms: number) => { clock += ms } }
}

describe('the generic ACP driver', () => {
  it('runs a person’s turn, refuses delegation, and tells the thread it approves tools itself', async () => {
    const { harness, calls, notices, spec } = fixture()
    await harness.instances.add({ driver: 'acp', config: { displayName: 'Fake agent', binaryPath: process.execPath } })
    const resolved = harness.resolveStored({ instanceId: 'acp:fake-agent', llmProvider: '', model: 'default' }, { purpose: 'turn' })
    expect(resolved.llmProvider).toBe('')
    expect(() => harness.resolveStored({ instanceId: 'acp:fake-agent', llmProvider: '', model: 'default' }, { purpose: 'delegate_task' })).toThrow(/approves tools itself/)
    const binding = await harness.bind(resolved, { mode: 'agent', permissionMode: 'full' })
    await expect(harness.startTurn(spec(binding)).result).resolves.toMatchObject({ text: 'hello' })
    expect(calls.filter((call) => call.startsWith('prompt'))).toHaveLength(1)
    expect(notices).toEqual(['Fake agent approves tools itself.'])
  })

  it('keeps the reply an agent writes just before it answers the prompt', async () => {
    const { harness, spec } = fixture([], { lateUpdates: true })
    await harness.instances.add({ driver: 'acp', config: { displayName: 'Fake agent', binaryPath: process.execPath } })
    const binding = await harness.bind(harness.resolveStored({ instanceId: 'acp:fake-agent', llmProvider: '', model: 'default' }, { purpose: 'turn' }), { mode: 'agent', permissionMode: 'full' })
    await expect(harness.startTurn(spec(binding)).result).resolves.toMatchObject({ text: 'hello' })
  })

  it('never resumes across turns: the account is unknown, so each turn hands the history to a new session', async () => {
    const { harness, calls, spec } = fixture()
    await harness.instances.add({ driver: 'acp', config: { displayName: 'Fake agent', binaryPath: process.execPath } })
    const resolved = () => harness.resolveStored({ instanceId: 'acp:fake-agent', llmProvider: '', model: 'default' }, { purpose: 'turn' })
    const first = await harness.bind(resolved(), { mode: 'agent', permissionMode: 'full' })
    // Mousse cannot read which account an arbitrary agent runs as.
    expect(first.accountId).toBeUndefined()
    await harness.startTurn(spec(first)).result
    const second = await harness.bind(resolved(), { mode: 'agent', permissionMode: 'full' })
    await harness.startTurn(spec(second, first)).result
    expect(calls.filter((call) => call === 'session/new')).toHaveLength(2)
    const prompted = calls.filter((call) => call.startsWith('prompt'))
    expect(prompted).toHaveLength(2)
    expect(prompted[0]).not.toBe(prompted[1])
  })

  it('runs a standalone turn (cwd: null) in a private per-thread workspace inside the instance state dir', async () => {
    const { home, harness, sessionCwds, spec } = fixture()
    await harness.instances.add({ driver: 'acp', config: { displayName: 'Fake agent', binaryPath: process.execPath } })
    const binding = await harness.bind(harness.resolveStored({ instanceId: 'acp:fake-agent', llmProvider: '', model: 'default' }, { purpose: 'turn' }), { mode: 'agent', permissionMode: 'full' })
    const turn = spec(binding)
    turn.input.cwd = null
    turn.input.threadId = '../../outside'
    await expect(harness.startTurn(turn).result).resolves.toMatchObject({ text: 'hello' })
    const expected = harness.standaloneWorkspace('acp:fake-agent', '../../outside')
    expect(expected).toBeTruthy()
    expect(sessionCwds).toEqual([expected])
    expect(existsSync(expected!)).toBe(true)
    expect(statSync(expected!).isDirectory()).toBe(true)
    expect(relative(home, expected!).startsWith('..')).toBe(false)
  })
})

describe('a sign-in link an agent shows', () => {
  // Settings → Providers of another computer says to finish such a sign-in on the computer it runs on.
  it.each([
    ['a loopback page itself', 'http://127.0.0.1:8085/login', true],
    ['an OAuth link back to localhost', 'https://accounts.example/auth?redirect_uri=http%3A%2F%2Flocalhost%3A8085%2Foauth2callback&state=s', true],
    ['an OAuth link back to [::1]', 'https://accounts.example/auth?redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A9000%2F', true],
    // The URL parser writes [::ffff:127.0.0.1] as [::ffff:7f00:1].
    ['an IPv4-mapped loopback page', 'http://[::ffff:127.0.0.1]:8085/device', true],
    ['an IPv4-mapped loopback page in hex', 'http://[::ffff:7f01:203]:8085/device', true],
    ['an OAuth link back to an IPv4-mapped loopback', 'https://accounts.example/auth?redirect_uri=http%3A%2F%2F%5B%3A%3Affff%3A127.0.0.1%5D%3A9000%2F', true],
    ['a localhost name with a root dot', 'http://localhost.:8085/device', true],
    ['a name under localhost', 'http://agent.localhost:8085/device', true],
    ['an IPv4-mapped address that is not loopback', 'http://[::ffff:10.0.0.1]:8085/device', false],
    ['a name that only ends in localhost', 'https://notlocalhost.example/device', false],
    ["an OAuth link back to the provider's own page", 'https://accounts.example/auth?redirect_uri=https%3A%2F%2Fagent.example%2Fcallback', false],
    ['a device page', 'https://agent.example/device', false],
    ['not a link', 'open your browser', false]
  ])('ends on this computer for %s: %s', (_name, url, expected) => {
    expect(returnsToThisComputer(url)).toBe(expected)
  })
})
