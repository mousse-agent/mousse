/**
 * Bots run on the owner's own provider entries, through the gateway with the real Claude Code and
 * Codex drivers: the owner's signed-in Claude Code holds a bot (its approvals are answered by the
 * bot's authority), nothing is added for bots, and a signed-out entry is what the bot's Sign in
 * opens. A locked Claude Code entry (the locked profile, kept with its evidence) still holds a bot
 * on Linux on a recorded version only.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBotModelResolver } from '../../src/mms/bots/model/BotModelResolver'
import { BotChatService } from '../../src/mms/bots/chat/BotChatService'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { cursorDriver } from '../../src/mms/harness/drivers/cursor'
import { acpDriver } from '../../src/mms/harness/drivers/acp'
import { piDriver } from '../../src/mms/harness/drivers/pi'
import { createHarnessGateway } from '../../src/mms/harness/gateway'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { InstanceModel, RunPolicy } from '../../src/shared/harness/types'

const dirs: string[] = []
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
let ownerHome: string
beforeEach(() => {
  ownerHome = tempDir('mousse-owner-claude-')
  writeFileSync(join(ownerHome, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'owner-token', refreshToken: 'owner-refresh' } }))
  vi.stubEnv('CLAUDE_CONFIG_DIR', ownerHome)
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeClaude(version: string) {
  const dir = tempDir('mousse-fakeclaude-')
  mkdirSync(join(dir, 'node_modules', 'claude'), { recursive: true })
  const script = join(dir, 'node_modules', 'claude', 'cli.js')
  const versionFile = join(dir, 'version.txt')
  writeFileSync(versionFile, version)
  writeFileSync(join(dir, 'node_modules', 'claude', 'package.json'), JSON.stringify({ name: 'claude' }))
  writeFileSync(script, `#!/usr/bin/env node\nconsole.log(require('fs').readFileSync(${JSON.stringify(versionFile)}, 'utf8') + ' (Claude Code)')\n`)
  chmodSync(script, 0o755)
  return { binary: script }
}

const botPolicy: RunPolicy = { origin: 'bot', tools: { allow: ['Read'] }, approvals: 'grants', approve: 'host', authority: { kind: 'bot', digest: 'd' } }

function profile(options: { platform?: NodeJS.Platform; version?: string } = {}) {
  const profileHome = tempDir('mousse-bot-entries-')
  const claude = fakeClaude(options.version ?? '2.1.306')
  const questions = new UserQuestionService()
  const runAuth = async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })
  const builtIn = new ClaudeSubscriptionProviderService(profileHome, questions, { findBinary: () => claude.binary, runAuth })
  let stored: unknown = { claude: { driver: 'claude', enabled: true, config: { binaryPath: claude.binary } } }
  const instanceMap = new ProviderInstanceService({
    store: {
      read: () => ({ instances: stored, seedVersion: 1 }),
      write: (next) => { stored = next.instances }
    }
  })
  const harness = createHarnessGateway({
    profileHome,
    installationHome: profileHome,
    instanceMap,
    questions,
    shellPath: async () => ({ entries: [], source: 'failed' }),
    drivers: [
      piDriver(),
      claudeCodeDriver({
        builtIn: () => builtIn,
        platform: options.platform ?? 'linux',
        pty: { available: () => true },
        createService: (context, serviceOptions) => new ClaudeSubscriptionProviderService(context.profileHome, questions, { ...serviceOptions, runAuth })
      })
    ]
  })
  return { harness }
}

describe('canHoldBot on owner provider entries', () => {
  it('owner Claude Code entry holds a bot policy on every platform', async () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const p = profile({ platform })
      await p.harness.instances.recheck('claude')
      expect(p.harness.canHoldBot('claude', botPolicy), platform).toEqual({ ok: true })
    }
  })

  it('resolver picks a ready Pi entry that holds bots and returns no_provider when none can hold', async () => {
    const p = profile()
    const real = await p.harness.instances.snapshots({ kind: 'device' })
    const claude = { ...real.find((entry) => entry.instanceId === 'claude')!, auth: { state: 'signed_in', credential: 'subscription' }, runs: { state: 'yes' } } as InstanceSnapshot
    const pi = { ...claude, instanceId: 'pi:openai', driver: 'pi', auth: { state: 'signed_in', credential: 'api_key' } } as InstanceSnapshot
    const models: Record<string, InstanceModel[]> = {
      claude: [{ id: 'sonnet', label: 'Sonnet', source: 'catalog', capabilities: { efforts: [], images: true }, hidden: false, favorite: false } as InstanceModel],
      'pi:openai': [{ id: 'gpt-5.1', label: 'GPT-5.1', source: 'catalog', capabilities: { efforts: [], images: true }, hidden: false, favorite: false } as InstanceModel]
    }
    const withPi = createBotModelResolver({
      snapshots: async () => [pi],
      models: (id) => models[id] ?? [],
      hold: { canHoldBot: () => ({ ok: true as const }) }
    })
    expect(await withPi.resolve({ botId: 'b', pick: null, policy: botPolicy })).toMatchObject({ selection: { instanceId: 'pi:openai' } })
    const refused = createBotModelResolver({
      snapshots: async () => [claude],
      models: (id) => models[id] ?? [],
      hold: { canHoldBot: () => ({ ok: false as const, error: { code: 'policy_unenforceable', message: 'nope', missing: ['botControl'] } }) }
    })
    expect(await refused.resolve({ botId: 'b', pick: null, policy: botPolicy })).toEqual({ problem: 'no_provider' })
  })

  it('piDriver with RPC options exposes exact tool/bot control and platform containment, and canHoldBot admits a local-server Pi instance', () => {
    const rpc = (platform: NodeJS.Platform) => ({
      runtime: () => ({ root: '/unused', binary: '/unused', extension: '/unused' }),
      catalog: () => ({ revision: '1', models: [] }),
      platform
    })
    const posixPi = piDriver({ rpc: rpc('linux') })
    const macPi = piDriver({ rpc: rpc('darwin') })
    const winPi = piDriver({ rpc: rpc('win32') })
    const noRuntimePi = piDriver()
    expect(posixPi.caps({})).toMatchObject({ toolControl: 'exact', botControl: 'exact', containment: 'strong' })
    expect(macPi.caps({})).toMatchObject({ toolControl: 'exact', botControl: 'exact', containment: 'strong' })
    expect(winPi.caps({})).toMatchObject({ toolControl: 'exact', botControl: 'exact', containment: 'weak' })
    expect(noRuntimePi.caps({})).toMatchObject({ toolControl: 'approval_only', botControl: 'none', containment: 'weak' })

    const profileHome = tempDir('mousse-pi-local-')
    const questions = new UserQuestionService()
    const instanceMap = new ProviderInstanceService({
      store: {
        read: () => ({ instances: { 'pi:local-server-2': { driver: 'pi', enabled: true } }, seedVersion: 1 }),
        write: () => {}
      }
    })
    const harness = createHarnessGateway({
      profileHome,
      installationHome: profileHome,
      instanceMap,
      questions,
      shellPath: async () => ({ entries: [], source: 'failed' }),
      drivers: [posixPi]
    })
    expect(harness.canHoldBot('pi:local-server-2', botPolicy, 'qwen4-35b-a3b')).toEqual({ ok: true })
  })

  it('BotChatService.modelChoices includes ready Pi entries and lists acp/cursor under unavailableProviders with the checkPolicy reason', async () => {
    const profileHome = tempDir('mousse-model-choices-')
    const questions = new UserQuestionService()
    const instanceMap = new ProviderInstanceService({
      store: {
        read: () => ({
          instances: {
            'pi:local-server-2': { driver: 'pi', enabled: true },
            'acp:custom': { driver: 'acp', enabled: true },
            cursor: { driver: 'cursor', enabled: true }
          },
          seedVersion: 1
        }),
        write: () => {}
      }
    })
    const harness = createHarnessGateway({
      profileHome,
      installationHome: profileHome,
      instanceMap,
      questions,
      shellPath: async () => ({ entries: [], source: 'failed' }),
      drivers: [
        piDriver({
          rpc: {
            runtime: () => ({ root: '/unused', binary: '/unused', extension: '/unused' }),
            catalog: () => ({ revision: '1', models: [] }),
            platform: 'linux'
          }
        }),
        acpDriver(),
        cursorDriver()
      ]
    })
    const engine = { lastPicks: () => null, lastMade: () => undefined, events: new EventEmitter() } as never
    const store = {} as never
    const chat = new BotChatService(engine, {
      store,
      now: () => Date.now(),
      modelOptions: async () => [{ instanceId: 'pi:local-server-2', entry: 'Local', model: 'qwen4-35b-a3b', label: 'Qwen4', efforts: [] }],
      modelListing: async () => [
        { id: 'pi:local-server-2', instanceId: 'pi:local-server-2', label: 'Local', models: [{ id: 'qwen4-35b-a3b', label: 'Qwen4' }] },
        { id: 'acp:custom', instanceId: 'acp:custom', label: 'Custom ACP', models: [{ id: 'default', label: 'Default' }] },
        { id: 'cursor', instanceId: 'cursor', label: 'Grok Build', models: [{ id: 'default', label: 'Default' }] }
      ],
      canHoldBot: (instanceId, policy, model) => harness.canHoldBot(instanceId, policy, model)
    })
    const choices = await chat.modelChoices()
    expect(choices.providers.map((provider) => provider.instanceId)).toEqual(['pi:local-server-2'])
    expect(choices.unavailableProviders).toEqual([
      { instanceId: 'acp:custom', label: 'Custom ACP', reason: 'This agent can run tools without asking Mousse.' },
      { instanceId: 'cursor', label: 'Grok Build', reason: 'This agent can run tools without asking Mousse.' }
    ])
  })
})
