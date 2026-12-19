/**
 * The MCP relay at turn start (SPEC §15.5): the gateway attaches `mousse-relay` only when the driver
 * declares a relay and the turn's app context turns it on for that runtime, never for pi or a bot.
 * The relay rides on the turn's bearer without changing its generation, so turning it on or off, or
 * a new catalogue revision, keeps the token; the credential carries the driver's relay approvals.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TurnAppContext, TurnSpec } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { CODEX_CAPABILITIES } from '../../src/mms/harness/drivers/codex/adapter'
import type { AdapterHost, ProviderAdapter } from '../../src/mms/harness/adapter'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { McpCredentials, type BearerTurn } from '../../src/mms/run/mcp/McpCredentials'
import type { McpAttachmentProvider } from '../../src/mms/run/mcp/MousseMcpServer'
import { RunStore } from '../../src/mms/run/RunStore'
import { testHarness } from '../../src/mms/run/testkit/harness'
import type { McpRelayRuntime } from '../../src/shared/integrations'
import type { ProviderDriverKind } from '../../src/shared/providerInstances'
import { PI_TEST_CAPABILITIES } from '../support/piStub'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

const homes: string[] = []
const databases: ProfileDatabase[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const URL = 'http://127.0.0.1:1/mcp'
const RELAY_URL = 'http://127.0.0.1:1/mcp/relay'
/** Every relay runtime on, as `completeAppTurn` gives the effective map. */
const ALL_ON: Partial<Record<McpRelayRuntime, boolean>> = { claude: true, codex: true, cursor: true, acp: true, antigravity: true, grok: true }

/** A runtime that records the host it was given. */
function runtime(driver: ProviderDriverKind, capabilities: ProviderAdapter['capabilities']) {
  const hosts: AdapterHost[] = []
  const adapter: ProviderAdapter = {
    driver,
    capabilities,
    configured: () => true,
    startTurn: async (input, _sink, _ctl, host) => {
      hosts.push(host)
      return { text: 'ok', aborted: false, modelName: input.model, totalResponseTimeMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextSignature: 's', nativeMessages: [], providerRef: { provider: 'p' } }
    },
    interrupt: async () => 'not_active'
  }
  return { adapter, hosts }
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-relay-turn-start-'))
  homes.push(home)
  const db = new ProfileDatabase({ profileHome: home, clock: () => Date.parse('2026-10-30T00:00:00.000Z') })
  databases.push(db)
  const credentials = new McpCredentials(new RunStore(db))
  // The Mousse MCP server's `bearerForTurn`, over real credentials, without a listener.
  const bearers: BearerTurn[] = []
  const provider: McpAttachmentProvider = {
    bearerForTurn: (input) => {
      bearers.push(input)
      const { token, tokenHash } = credentials.bearerForTurn(input)
      return { url: URL, token, tokenHash, relayUrl: RELAY_URL }
    },
    turnEnded: (input) => credentials.turnEnded(input),
    revokeThread: () => {}
  }
  const claude = runtime('claude', CLAUDE_SUBSCRIPTION_CAPABILITIES)
  const codex = runtime('codex', CODEX_CAPABILITIES)
  // A pi runtime that attaches the Mousse MCP server, as the pi RPC engine does.
  const pi = runtime('pi', { ...PI_TEST_CAPABILITIES, mcp: true })
  let stored: unknown = { claude: { driver: 'claude', enabled: true }, codex: { driver: 'codex', enabled: true }, 'pi:fake': { driver: 'pi', enabled: true } }
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
  const harness = testHarness({ adapters: [pi.adapter, claude.adapter, codex.adapter], instances, profileHome: home })
  harness.setMcpAttachment(provider)
  const app = (overrides: Partial<TurnAppContext> = {}): TurnAppContext => ({
    turnToken: 'turn-token',
    mcpEligible: true,
    instructions: (mcp, relay) => ({ sessionInstructions: `mcp=${mcp} relay=${relay === true}`, turnPreamble: '' }),
    ...overrides
  })
  const spec = async (instanceId: string, app: TurnAppContext, runId: string): Promise<TurnSpec> => {
    const binding = await harness.bind(harness.resolveStored({ instanceId, llmProvider: '', model: 'm' }, { purpose: 'turn' }), { mode: 'agent' })
    const noop = () => {}
    return {
      binding,
      input: { runId, attemptId: 'a', threadId: 'thread-1', cwd: null, instanceId, model: 'm', llmProvider: instanceId, modelPinned: true, mode: 'agent', prompt: 'hi', messages: [], signal: new AbortController().signal },
      sink: { text: noop, thinking: noop, tool: noop, nativeMessages: noop, compaction: noop, retry: noop, progress: noop, usage: noop, providerRef: noop, providerMetrics: noop, lineEdits: noop },
      control: { delivery: noDelivery(), heartbeat: noop },
      host: { tools: {}, context: { recoverOverflow: () => null, prepareNativeContext: () => null, nativeHistoryAfterTurn: () => '' } },
      app
    }
  }
  let runs = 0
  const turn = async (instanceId: string, overrides: Partial<TurnAppContext> = {}) => harness.startTurn(await spec(instanceId, app(overrides), `run-${++runs}`)).result
  return { harness, credentials, bearers, claude, codex, pi, app, spec, turn }
}

describe('MCP relay at turn start', () => {
  it('attaches no relay when the runtime is off, absent from the map, or the turn has no relay context', async () => {
    const s = setup()
    await s.turn('claude', { relay: { revision: 'rev-1', runtimes: { ...ALL_ON, claude: false } } })
    await s.turn('claude', { relay: { revision: 'rev-1', runtimes: { codex: true } } })
    await s.turn('claude')
    for (const host of s.claude.hosts) {
      expect(host.bridge?.mcp).toEqual({ url: URL, token: expect.any(String) })
      expect(host.bridge?.sessionInstructions).toBe('mcp=true relay=false')
    }
    expect(s.bearers.map((bearer) => bearer.relay)).toEqual([undefined, undefined, undefined])
    expect(s.credentials.resolve(s.claude.hosts[0].bridge!.mcp!.token)).not.toHaveProperty('relay')
  })
})
