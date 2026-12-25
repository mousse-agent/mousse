import { claudeSettingsFile } from '../../harness/vendors/claude/claudeSettingsFile'
import { codexSettingsFile } from '../../harness/vendors/codex/codexConfigFile'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HarnessCaps } from '../../../shared/harness/types'
import { decodeInstanceConfig, type DriverRuntime, type DriverSettingsFile, type HarnessDriver } from '../../harness/driver'
import { createHarnessGateway, type Harness, type HarnessGatewayOptions } from '../../harness/gateway'
import { UserQuestionService } from '../../orchestrator/UserQuestionService'
import { ANTIGRAVITY_INSTANCE_ID, CLAUDE_INSTANCE_ID, CODEX_INSTANCE_ID } from '../../../shared/providerInstances'
import { ProviderInstanceService } from '../../harness/instanceMap'
import type { ProviderAdapter } from '../../harness/adapter'
import type { McpTurnBinding } from '../mcp/appTools/registry'
import { PI_DIRECT_FACTS } from '../../harness/oneShot/routes'

/** The turn binding each real driver declares (`harness/drivers/*`), for test drivers of the same kind. */
const TURN_BINDINGS: Partial<Record<ProviderAdapter['driver'], McpTurnBinding>> = { claude: 'per_call', codex: 'drained_turn', antigravity: 'drained_turn', acp: 'drained_turn', pi: 'per_call' }
/** Who asks before a relayed tool runs, as each real driver declares (`HarnessDriver.relay`); pi has no relay. */
const RELAY_APPROVALS: Partial<Record<ProviderAdapter['driver'], 'runtime' | 'mousse'>> = { claude: 'runtime', codex: 'mousse', cursor: 'mousse', acp: 'runtime', antigravity: 'runtime', opencode: 'runtime' }
// As the real Claude Code and Codex drivers declare.
const MCP_IMAGE_RESULTS: Partial<Record<ProviderAdapter['driver'], boolean>> = { claude: true, codex: true }
// As the real Claude Code driver declares: Mousse masks secrets in its tool results before it keeps them.
const MASKS_TOOL_RESULTS: Partial<Record<ProviderAdapter['driver'], boolean>> = { claude: true }
// The CLI's own settings file, as the real Claude Code and Codex drivers read and write it.
const SETTINGS_FILES: Partial<Record<ProviderAdapter['driver'], DriverSettingsFile>> = { claude: claudeSettingsFile, codex: codexSettingsFile }

/**
 * Test drivers over a plain `ProviderAdapter` (scripted, fake or replay adapters), so run-engine
 * tests drive the orchestrator through the real gateway. Capabilities are the adapter's own plus
 * the gateway's three, derived the way the drivers derive them.
 */
export function adapterDriver(adapter: ProviderAdapter, extra: Partial<HarnessCaps> & { runtime?: Partial<DriverRuntime>; mcpTurnBinding?: McpTurnBinding } = {}): HarnessDriver {
  const { runtime, mcpTurnBinding, ...caps } = extra
  const contextUsage: HarnessCaps['contextUsage'] = adapter.describe ? adapter.describe('').contextUsage : 'none'
  return {
    kind: adapter.driver,
    label: `Test ${adapter.driver}`,
    binaryNames: [],
    multiInstance: false,
    privateHome: false,
    canInstall: false,
    customModels: true,
    mcpTurnBinding: mcpTurnBinding ?? TURN_BINDINGS[adapter.driver],
    mcpImageResults: MCP_IMAGE_RESULTS[adapter.driver] ?? false,
    ...(MASKS_TOOL_RESULTS[adapter.driver] ? { masksToolResults: true } : {}),
    ...(RELAY_APPROVALS[adapter.driver] ? { relay: { approvals: RELAY_APPROVALS[adapter.driver]! } } : {}),
    // Only pi here, on its runtime's `oneShotTransport` (`pi:direct`): the test kit's vendor drivers stand for agents without one-shots.
    ...(adapter.driver === 'pi' ? { oneShotRoute: () => ({ route: { id: 'pi:direct' as const, facts: PI_DIRECT_FACTS } }) } : {}),
    ...(SETTINGS_FILES[adapter.driver] ? { settingsFile: SETTINGS_FILES[adapter.driver] } : {}),
    decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: false }),
    // Mousse-run tools (strong containment) are exact; the vendor-like test runtimes ask first.
    caps: () => ({ ...adapter.capabilities, contextUsage, toolControl: adapter.capabilities.containment === 'strong' ? 'exact' : 'approval_only', botControl: 'none', autoPermissionMode: false, budgets: 'unsupported', spendLimits: 'unsupported', ...caps }),
    create: () => ({
      adapter,
      configured: () => adapter.configured?.() ?? false,
      models: () => [],
      auth: async () => ({ state: 'unknown' }),
      stop: () => {},
      ...runtime
    })
  }
}

/**
 * Adds the agents on this computer's own setup (`claude`, `codex`, `antigravity`), as a person would in Add provider.
 * A new profile has no entries, so a test that runs on one of these adds them first. Entries it has stay as they are.
 */
export function withBuiltInAgents(instances = new ProviderInstanceService()): ProviderInstanceService {
  const present = instances.list()
  for (const driver of [ANTIGRAVITY_INSTANCE_ID, CLAUDE_INSTANCE_ID, CODEX_INSTANCE_ID] as const)
    if (!present[driver] && !instances.isRemoved(driver)) instances.setEntry(driver, { driver, enabled: true })
  return instances
}

/** A gateway for tests: adapters (and drivers) over an instance map, no login-shell capture. */
export function testHarness(options: {
  adapters?: ProviderAdapter[]
  drivers?: HarnessDriver[]
  instances?: ProviderInstanceService
  profileHome?: string
} & Partial<Omit<HarnessGatewayOptions, 'drivers' | 'instanceMap'>> = {}): Harness {
  const { adapters = [], drivers = [], instances, profileHome, ...rest } = options
  const home = profileHome ?? mkdtempSync(join(tmpdir(), 'mousse-harness-'))
  return createHarnessGateway({
    profileHome: home,
    installationHome: home,
    questions: new UserQuestionService(),
    shellPath: async () => ({ entries: [], source: 'failed' }),
    ...rest,
    instanceMap: instances ?? withBuiltInAgents(),
    drivers: [...adapters.map((adapter) => adapterDriver(adapter)), ...drivers]
  })
}
