/**
 * PR 6 §3: the locked Claude Code profile, with a fake SDK `query` spy (evidence items 1, 4, 5, 7,
 * 14 and 15 as far as options and the gate decide them; the real-CLI items run in the process lane).
 * A bot turn on a locked entry loads nothing of the user's Claude Code setup, runs in its scratch
 * folder with exactly its granted built-ins, and Mousse's `PreToolUse` gate and `canUseTool` decide
 * every call. Interactive entries are untouched, and no locked entry holds a bot without evidence.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import type { HookCallback, Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import {
  CLAUDE_BUILTIN_TOOLS,
  CLAUDE_LOCKED_MAX_TURNS,
  claudeLockedCaps,
  claudeLockedHoldsBots,
  claudeLockedOptions,
  claudeManagedPolicyIn,
  ClaudeLockedGate,
  CLAUDE_MANAGED_POLICY_REFUSAL,
  claudeLockedSandbox,
  claudeLockedSpawn,
  claudeLockedTools,
  type ClaudeLockedTurn
} from '../../src/mms/harness/claude/locked'
import { CONTAINMENT_EVIDENCE, hasContainmentEvidence, type ContainmentEvidence } from '../../src/mms/harness/containmentEvidence'
import { isProviderTurnCap, PROVIDER_TURN_CAP, providerFailureText } from '../../src/shared/harness/types'
import { normalizeAppError, serializeAppError } from '../../src/shared/errors'
import { botFixture, createBot, finish as botFinish, runDispatch, start as botStart } from '../bots/botFixture'
import { readClaudeManagedPolicy, remoteSettingsHoldPolicy, type PolicyCommandRunner } from '../../src/mms/harness/claude/managedPolicy'
import { checkPolicy } from '../../src/mms/harness/policy'
import type { DriverContext, InstanceConfig } from '../../src/mms/harness/driver'
import type { RunPolicy } from '../../src/shared/harness/types'
import { decodeInstanceConfig } from '../../src/mms/harness/driver'
import { CLAUDE_CODE_CAPS, CLAUDE_POLICY_REREAD_MS, CLAUDE_POLICY_TRUST_MS, CLAUDE_UNSUPERVISED_REFUSAL, claudeCodeDriver, claudeLocked } from '../../src/mms/harness/drivers/claudeCode'
import { instanceEnv, lockedEnv } from '../../src/mms/harness/env'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { ClaudeSubscriptionAdapter, type ClaudeLockedProfile } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { ToolLedger } from '../../src/mms/run/mcp/appTools/types'
import type { NeutralTool } from '../../src/shared/harness/tools'
import type { BotCommandSandbox } from '../../src/shared/bots/personal/authority'
import { botSandboxRefusal, type BotSandboxPolicy, type BotSandboxUnavailable } from '../../src/shared/bots/personal/sandbox'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

const repoRoot = resolve(__dirname, '..', '..')
const dirs: string[] = []
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
beforeEach(() => {
  // Nothing of the user's own Claude Code reaches a test.
  vi.stubEnv('CLAUDE_CONFIG_DIR', temp('claude-locked-user-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HELD_BLOCKED: BotSandboxPolicy = { kind: 'held', revision: 1, network: { kind: 'blocked' } }

/** A turn's command sandbox as the engine gives it: `policy`, on a computer named Studio; what the turn reports goes to `failed`. */
function sandboxOf(policy: BotSandboxPolicy = HELD_BLOCKED, failed: BotSandboxUnavailable[] = []): BotCommandSandbox {
  return { policy, computer: 'Studio', startFailed: (unavailable) => void failed.push(unavailable), runner: async () => policy }
}

function authorityFor(tools: NeutralTool[], workspace: { root: string; scratch: string; access?: 'read' | 'write' }, appTools: string[] = ['thread_read'], sandbox: BotCommandSandbox = sandboxOf()) {
  return createBotAuthority({ files: NO_FILE_SCOPE,
    activationId: 'act-1',
    role: 'activation',
    sandbox,
    permissions: { tools, appTools, mcp: [], skills: [], workspace: { roots: [workspace.root], access: workspace.access ?? 'write', scratch: workspace.scratch } },
    waiting: () => false,
    counters: { charge: () => ({ ok: true, count: 1 }) },
    time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
    spend: null
  })
}

type Probe = (options: Options) => Promise<void>

/** The settings file each query was started with, read while the turn runs (it goes when the turn ends), by its options. */
const settingsRead = new Map<Options, Record<string, unknown>>()
const readSettings = (options: Options) => {
  if (typeof options.settings === 'string') settingsRead.set(options, JSON.parse(readFileSync(options.settings, 'utf8')) as Record<string, unknown>)
}
const settingsOf = (options: Options): Record<string, unknown> => settingsRead.get(options) ?? {}

/** The servers each query was given over its input (`setMcpServers`, #358), by its options. */
const registered = new Map<Options, Record<string, unknown>>()
const registering = (options: Options) => ({
  setMcpServers: vi.fn(async (servers: Record<string, unknown>) => {
    registered.set(options, servers)
    return { added: Object.keys(servers), removed: [], errors: {} }
  })
})

/** A locked entry's service with a fake `query` that runs `probe` on the options before its result. */
function lockedService(probe: Probe, result: Record<string, unknown> = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'locked-session' }) {
  const home = temp('claude-locked-profile-')
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  const directory = join(home, 'providers', 'claude-subscription')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
  const instanceHome = join(home, 'instance-home')
  const captured: Options[] = []
  const query = ({ options }: { options: Options }): Query => {
    captured.push(options)
    readSettings(options)
    const generator = (async function* () {
      await probe(options)
      yield result
    })()
    return Object.assign(generator, { close: vi.fn(), interrupt: vi.fn(async () => {}), ...registering(options) }) as unknown as Query
  }
  const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    query,
    live: false,
    runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
    // The user's launch settings: ignored by a locked turn.
    launchConfig: () => ({ binaryPath: binary, args: ['--debug'], env: { USER_VARIABLE: 'from-settings' } }),
    lockedEnv: (scratch) => lockedEnv({ platform: process.platform, base: process.env, driver: 'claude', credential: 'subscription', home: instanceHome, scratch })
  })
  return { service, captured, instanceHome }
}

function fakeLedger() {
  const rows: Array<{ id: string; name: string; status: string }> = []
  const ledger: ToolLedger = {
    start: (call) => {
      rows.push({ id: `row-${rows.length}`, name: call.name, status: 'started' })
      return `row-${rows.length - 1}`
    },
    commit: (id) => { rows.find((row) => row.id === id)!.status = 'committed' },
    failed: (id) => { rows.find((row) => row.id === id)!.status = 'failed' }
  }
  return { rows, ledger }
}

const preToolUse = (options: Options): HookCallback => options.hooks!.PreToolUse![0].hooks[0]
const pre = (options: Options, tool: string, input: Record<string, unknown>, id = 'tu') =>
  preToolUse(options)({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: id, session_id: 's', transcript_path: '', cwd: '' } as never, id, { signal: new AbortController().signal })
const canUse = (options: Options, tool: string, input: Record<string, unknown>, id = 'tu') =>
  options.canUseTool!(tool, input, { signal: new AbortController().signal, toolUseID: id, requestId: 'r' } as never)

/** The owner's own entry's service: their sign-in and environment, no locked environment. */
function ownerService(probe: Probe, result: Record<string, unknown> = { subtype: 'success', is_error: false, result: 'done' }) {
  const home = temp('claude-owner-profile-')
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  const directory = join(home, 'providers', 'claude-subscription')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] }))
  const captured: Options[] = []
  const query = ({ options }: { options: Options }): Query => {
    captured.push(options)
    readSettings(options)
    const generator = (async function* () {
      await probe(options)
      yield { type: 'result', ...result, session_id: 'owner-session' }
    })()
    return Object.assign(generator, { close: vi.fn(), interrupt: vi.fn(async () => {}), ...registering(options) }) as unknown as Query
  }
  const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    query,
    // Live processes are on: a bot turn without the chat's key (`BotAuthority.warm`) still never takes one.
    live: true,
    runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
    launchConfig: () => ({ binaryPath: binary, env: { USER_VARIABLE: 'from-settings' } })
  })
  return { service, captured }
}

describe('a bot on the owner\'s own Claude Code entry', () => {
  it.each(['owner', 'locked'] as const)('%s entry starts a bot without unrelated environment secrets', async (entry) => {
    const secrets = ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'MY_SECRET']
    for (const name of secrets) vi.stubEnv(name, `planted-${name}`)
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'signin-token')
    const root = temp('claude-clean-root-')
    const scratch = temp('claude-clean-scratch-')
    const { service, captured } = entry === 'owner' ? ownerService(async () => {}) : lockedService(async () => {})
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ...(entry === 'owner' ? { ownerEntry: true as const } : {}), cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    const env = captured.find((options) => options.hooks)!.env!
    for (const name of secrets) expect(env, name).not.toHaveProperty(name)
    // No command runs in a sandbox here: Claude Code's scrub is off, and the command file hides the sign-in.
    expect(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe('0')
    expect(readFileSync(env.CLAUDE_ENV_FILE!, 'utf8')).toMatch(/^unset -v .*\bANTHROPIC_AUTH_TOKEN\b/)
    // A bot turn always loads Mousse's tools on demand (its tool catalogue): the list it starts with is names only.
    expect(env.ENABLE_TOOL_SEARCH).toBe('true')
    if (entry === 'owner' && process.platform !== 'win32') expect(env.TMPDIR).toBe(join(scratch, 'tmp'))
    if (entry === 'owner') {
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('signin-token')
      expect(env.CLAUDE_CONFIG_DIR).toBe(process.env.CLAUDE_CONFIG_DIR)
    }
  })

  const cloudSignIns = {
    aws: { AWS_PROFILE: 'work', AWS_REGION: 'eu-west-1', AWS_ACCESS_KEY_ID: 'aws-id', AWS_SECRET_ACCESS_KEY: 'aws-secret', AWS_SESSION_TOKEN: 'aws-session', AWS_BEARER_TOKEN_BEDROCK: 'aws-bearer' },
    google: { GOOGLE_APPLICATION_CREDENTIALS: '/signin/google.json', CLOUDSDK_CONFIG: '/signin/gcloud', GCLOUD_PROJECT: 'project', GOOGLE_CLOUD_PROJECT: 'cloud-project', GOOGLE_CLOUD_LOCATION: 'global', GOOGLE_CLOUD_QUOTA_PROJECT: 'quota-project', CLOUD_ML_REGION: 'us-east5' },
    azure: { AZURE_CLIENT_ID: 'client', AZURE_TENANT_ID: 'tenant', AZURE_CLIENT_SECRET: 'azure-secret', AZURE_PASSWORD: 'azure-password', AZURE_AUTHORITY_HOST: 'https://login.microsoftonline.com', AZURE_FEDERATED_TOKEN_FILE: '/signin/token', AZURE_CLIENT_CERTIFICATE_PATH: '/signin/client.pem', AZURE_CLIENT_CERTIFICATE_PASSWORD: 'certificate-password', AZURE_CLIENT_SEND_CERTIFICATE_CHAIN: 'true', AZURE_ADDITIONALLY_ALLOWED_TENANTS: 'other-tenant', AZURE_USERNAME: 'test-user', AZURE_CONFIG_DIR: '/signin/azure', AZURE_TOKEN_CREDENTIALS: 'prod' }
  }
  it.each([
    { route: '', cloud: {} },
    { route: 'CLAUDE_CODE_USE_BEDROCK', cloud: cloudSignIns.aws },
    { route: 'CLAUDE_CODE_USE_MANTLE', cloud: cloudSignIns.aws },
    { route: 'CLAUDE_CODE_USE_ANTHROPIC_AWS', cloud: cloudSignIns.aws },
    { route: 'CLAUDE_CODE_USE_VERTEX', cloud: cloudSignIns.google },
    { route: 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', cloud: cloudSignIns.google },
    { route: 'CLAUDE_CODE_USE_FOUNDRY', cloud: cloudSignIns.azure }
  ].flatMap((row) => ['environment', 'settings'].map((source) => ({ ...row, source }))))('keeps $route sign-in from $source only for the active cloud', async ({ route, cloud, source }) => {
    const root = temp('claude-cloud-root-')
    const scratch = temp('claude-cloud-scratch-')
    const unrelated = { ...cloudSignIns.aws, ...cloudSignIns.google, ...cloudSignIns.azure,
      GOOGLE_API_KEY: 'unrelated-google-key', GOOGLE_CLIENT_SECRET: 'unrelated-google-secret',
      AZURE_OPENAI_API_KEY: 'unrelated-azure-key', AZURE_STORAGE_CONNECTION_STRING: 'unrelated-azure-storage',
      GOOGLE_GENERATIVE_AI_API_KEY: 'unrelated-generative-key', AZURE_STORAGE_KEY: 'unrelated-storage-key',
      GITHUB_TOKEN: 'github', OPENAI_API_KEY: 'openai', MY_SECRET: 'arbitrary', NODE_OPTIONS: '--require /untrusted.js' }
    const variables = { ...unrelated, ...cloud, ...(route ? { [route]: '1' } : {}), ANTHROPIC_AUTH_TOKEN: 'signin-token' }
    if (source === 'environment') for (const [name, value] of Object.entries(variables)) vi.stubEnv(name, value)
    else writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ env: variables }))
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    const env = captured.find((entry) => entry.hooks)!.env!
    expect(env).toMatchObject({ ...cloud, ...(route ? { [route]: '1' } : {}), ANTHROPIC_AUTH_TOKEN: 'signin-token' })
    for (const name of Object.keys(unrelated).filter((name) => !(name in cloud))) expect(env, name).not.toHaveProperty(name)
  })

  it.each(['', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
    .flatMap((route) => ['environment', 'settings'].map((source) => ({ route, source }))))('keeps Claude configuration families from $source with route "$route"', async ({ route, source }) => {
    const root = temp('claude-model-root-')
    const scratch = temp('claude-model-scratch-')
    const choices = {
      ANTHROPIC_MODEL: 'proxy-primary', ANTHROPIC_DEFAULT_MODEL: 'proxy-default',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'profile/opus', ANTHROPIC_DEFAULT_SONNET_MODEL: 'profile/sonnet',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'profile/haiku', ANTHROPIC_DEFAULT_FABLE_MODEL: 'profile/fable',
      ANTHROPIC_SMALL_FAST_MODEL: 'proxy-small', ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: 'eu-west-1',
      ANTHROPIC_CUSTOM_MODEL_OPTION: 'proxy-custom', ANTHROPIC_BEDROCK_REGION_PREFIX: 'eu',
      ANTHROPIC_FOUNDRY_RESOURCE: 'my-resource', ANTHROPIC_GOOGLE_CLOUD_LOCATION: 'global',
      ANTHROPIC_GOOGLE_CLOUD_PROJECT: 'google-project', ANTHROPIC_VERTEX_PROJECT_ID: 'vertex-project',
      VERTEX_REGION_CLAUDE_4_6_SONNET: 'europe-west1',
      ANTHROPIC_BASE_URL: 'https://proxy.test', ANTHROPIC_AWS_BASE_URL: 'https://aws.test',
      ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.test', ANTHROPIC_BEDROCK_MANTLE_BASE_URL: 'https://mantle.test',
      ANTHROPIC_FOUNDRY_BASE_URL: 'https://foundry.test', ANTHROPIC_GOOGLE_CLOUD_BASE_URL: 'https://google.test',
      ANTHROPIC_VERTEX_BASE_URL: 'https://vertex.test',
      ANTHROPIC_FUTURE_SETTING: 'future-value', VERTEX_REGION_CLAUDE_FUTURE: 'europe-west1',
      ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES: 'effort,thinking',
      ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES: 'effort,thinking',
      ANTHROPIC_BEDROCK_SERVICE_TIER: 'flex', ENABLE_PROMPT_CACHING_1H_BEDROCK: '1',
      ENABLE_PROMPT_CACHING_FUTURE: '1', CLAUDE_FUTURE_CONFIG_DIR: '/signin/future',
      ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer proxy-key',
      NODE_EXTRA_CA_CERTS: '/certs/extra.pem', SSL_CERT_FILE: '/certs/cert.pem', HTTPS_PROXY: 'https://proxy.test:8443',
      ANTHROPIC_UNLISTED_MODEL: 'unknown', ANTHROPIC_DEFAULT_CUSTOM_MODEL: 'unknown',
      ANTHROPIC_SMALL_FAST_MODEL_EXTRA: 'unknown', VERTEX_REGION_CLAUDE_UNKNOWN: 'unknown',
      ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: 'display copy'
    }
    const excluded = { GITHUB_TOKEN: 'github', OPENAI_API_KEY: 'openai', MY_SECRET: 'arbitrary', NODE_OPTIONS: '--require /untrusted.js' }
    const variables = { ...choices, ...excluded, ...(route ? { [route]: '1' } : {}) }
    if (source === 'environment') for (const [name, value] of Object.entries(variables)) vi.stubEnv(name, value)
    else writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ env: variables }))
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    const env = captured.find((entry) => entry.hooks)!.env!
    expect(env).toMatchObject(choices)
    for (const name of Object.keys(excluded)) expect(env, name).not.toHaveProperty(name)
  })

  it('runs one query in Claude Code\'s asking mode with the owner\'s sign-in, none of their settings files, and no process of its own to supervise', async () => {
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', permissionMode: 'full', mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer' }, mcpTurnToken: 'tok', locked, onText: vi.fn() })
    const options = captured.find((entry) => entry.hooks)!
    expect(options).toMatchObject({ cwd: root, settingSources: [], strictMcpConfig: true, plugins: [], permissionMode: 'default', tools: ['Read', 'ToolSearch'] })
    for (const name of ['allowDangerouslySkipPermissions', 'additionalDirectories', 'allowedTools', 'sandbox', 'resume', 'spawnClaudeCodeProcess']) expect(options, name).not.toHaveProperty(name)
    // Mousse's own server only, over Claude Code's input; none on its command line (#358).
    expect(options.mcpServers).toEqual({})
    expect(Object.keys(registered.get(options) ?? {})).toEqual(['mousse'])
    // The owner's own sign-in, without unrelated launch variables.
    expect(options.env).not.toHaveProperty('USER_VARIABLE')
    expect(options.env?.CLAUDE_CONFIG_DIR).toBe(process.env.CLAUDE_CONFIG_DIR)
    // One query per turn: no live process is kept for the bot's thread.
    expect(captured.filter((entry) => entry.hooks)).toHaveLength(1)
  })

  it('keeps the sign-in the owner\'s Claude settings give as variables, though it loads no settings files', async () => {
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://proxy.test:8317', ANTHROPIC_AUTH_TOKEN: 'proxy-key' } }))
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    const options = captured.find((entry) => entry.hooks)!
    expect(options.settingSources).toEqual([])
    expect(options.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://proxy.test:8317', ANTHROPIC_AUTH_TOKEN: 'proxy-key' })
  })

  it('a failed turn reports Claude Code\'s own reason', async () => {
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    const { service } = ownerService(async () => {}, { subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' })
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await expect(service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })).rejects.toThrow('Failed to authenticate: OAuth session expired')
  })

  it('a chat activation\'s cleared context starts a new Claude session; a continuation in the activation resumes its own', async () => {
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    const turn = (history: string) => service.chat({ threadId: 'bot-home', cwd: root, model: 'sonnet', prompt: 'go', history, locked, onText: vi.fn() })
    await turn('')
    service.commitConversation('bot-home', 'H1')
    // The next dispatch of the same activation (a wall's answer) carries the thread: it resumes.
    await turn('H1')
    service.commitConversation('bot-home', 'H2')
    // The next chat activation cleared the context: nothing is sent, and nothing is resumed.
    await turn('')
    const turns = captured.filter((entry) => entry.hooks)
    expect(turns.map((entry) => entry.resume)).toEqual([undefined, 'owner-session', undefined])
  })

  // A bot's turn reads none of the owner's Claude settings files and starts from an allowlist, so the cache lifetime
  // they chose there (or in their environment) is carried as Claude Code's variable. Without it the bot wrote 5-minute
  // caches while their threads, which read the same file, kept an hour. The route is a proxy Mousse cannot list (no
  // subscription confirmed), as on the machine this was seen on: Mousse's own rule alone sets nothing there.
  it.each([
    { choice: 'promptCacheTtl 1h in their settings', settings: { promptCacheTtl: '1h' }, expected: '1h' },
    { choice: 'promptCacheTtl 5m in their settings', settings: { promptCacheTtl: '5m' }, expected: '5m' },
    { choice: 'the variable in their settings\' env', settings: { promptCacheTtl: '5m', env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } }, expected: '1h' },
    { choice: 'ENABLE_PROMPT_CACHING_1H in their settings\' env', settings: { env: { ENABLE_PROMPT_CACHING_1H: '1' } }, expected: '1h' },
    { choice: 'the variable in their environment', environment: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }, settings: { promptCacheTtl: '5m' }, expected: '1h' },
    { choice: 'a lifetime Claude Code does not take', settings: { promptCacheTtl: '2h' }, expected: undefined },
    { choice: 'none', settings: {}, expected: undefined }
  ])('the owner\'s cache lifetime reaches a bot\'s turn: $choice', async ({ settings, environment, expected }) => {
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'ENABLE_PROMPT_CACHING_1H', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) vi.stubEnv(name, undefined)
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://gateway.example/anthropic')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'signin-token')
    for (const [name, value] of Object.entries(environment ?? {})) vi.stubEnv(name, value)
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify(settings))
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    expect(captured.find((entry) => entry.hooks)!.env!.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe(expected)
    // A thread's turn reads the same settings itself: Mousse still sets nothing there.
    await service.chat({ threadId: 'thread', cwd: root, model: 'sonnet', prompt: 'go', onText: vi.fn() })
    expect(captured.at(-1)!.env!.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe(environment?.CLAUDE_CODE_PROMPT_CACHE_TTL)
  })

  it('a bot on a confirmed subscription keeps the cache for an hour when the owner\'s choice is not one Claude Code takes', async () => {
    for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'ENABLE_PROMPT_CACHING_1H']) vi.stubEnv(name, undefined)
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ promptCacheTtl: '2h' }))
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    const { service, captured } = ownerService(async () => {})
    await service.status()
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    expect(captured.find((entry) => entry.hooks)!.env!.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('1h')
  })

  it('every approval is answered by the bot\'s authority, never the person: allowed, a wall, and a refusal', async () => {
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    const outside = temp('claude-owner-outside-')
    const questions = vi.spyOn(UserQuestionService.prototype, 'requestAnswers')
    const seen: unknown[] = []
    const check = vi.fn((call: { kind: string; args?: Record<string, unknown> }) => {
      seen.push(call)
      const path = String(call.args?.file_path ?? call.args?.path ?? '')
      if (path.startsWith(root)) return { ok: true as const }
      if (path.startsWith(outside)) return { ok: false as const, refused: { text: 'The owner has not allowed this yet.', askId: 'ask-1' } }
      return { ok: false as const, wall: { kind: 'escalated' as const, permission: 'read files' } }
    })
    const authority = { ...authorityFor(['read'], { root, scratch }), check, checkAny: undefined }
    const decisions: Record<string, unknown> = {}
    const { service } = ownerService(async (options) => {
      decisions.allowed = await canUse(options, 'Read', { file_path: join(root, 'a.txt') }, 'tu-1')
      decisions.refused = await canUse(options, 'Read', { file_path: join(outside, 'a.txt') }, 'tu-2')
      decisions.wall = await canUse(options, 'Read', { file_path: '/etc/passwd' }, 'tu-3')
      decisions.relative = await canUse(options, 'Read', { file_path: 'notes.md' }, 'tu-4')
      decisions.question = await canUse(options, 'AskUserQuestion', { questions: [{ question: 'ok?' }] }, 'tu-5')
      decisions.preUnknown = await pre(options, 'TodoWrite', { todos: [] })
    })
    const locked: ClaudeLockedTurn = { authority, ownerEntry: true, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    expect(decisions.allowed).toMatchObject({ behavior: 'allow' })
    expect(decisions.refused).toMatchObject({ behavior: 'deny', message: 'The owner has not allowed this yet.' })
    expect(decisions.wall).toMatchObject({ behavior: 'deny', message: expect.stringContaining('Paused: waiting for the owner') })
    // A relative path is the one Claude Code opens: under the turn's folder.
    expect(decisions.relative).toMatchObject({ behavior: 'allow' })
    expect(seen).toContainEqual(expect.objectContaining({ args: expect.objectContaining({ file_path: join(root, 'notes.md') }) }))
    expect(decisions.question).toMatchObject({ behavior: 'deny' })
    expect(decisions.preUnknown).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(questions).not.toHaveBeenCalled()
  })
})

describe('"run commands" on Claude Code follow the bot\'s command sandbox (docs/plans/bot-sandbox-setting.md)', () => {
  function shellAuthority(tools: NeutralTool[], dirs: { root: string; scratch: string; files: string }, sandbox: BotCommandSandbox) {
    return createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1', role: 'activation', sandbox,
      permissions: { tools, appTools: [], mcp: [], skills: [], workspace: { roots: [dirs.root], access: 'read', writeRoots: [], scratch: dirs.scratch, files: dirs.files } },
      waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
    })
  }
  const folders = () => ({ root: temp('claude-cmd-root-'), scratch: temp('claude-cmd-scratch-'), files: temp('claude-cmd-files-') })
  const MISSING_SOCAT: BotSandboxUnavailable = { reason: 'missing_packages', provider: 'Claude Code', missing: ['socat'], repair: 'install' }
  const HELD_OPEN: BotSandboxPolicy = { kind: 'held', revision: 1, network: { kind: 'open' } }

  /** One bot turn through the adapter, on the owner's entry or a locked one; what it was started with. */
  async function turnOf(row: { entry: 'owner' | 'locked'; evidence?: boolean; policy: BotSandboxPolicy; proxy?: () => Promise<{ port: number }> }) {
    const dirs = folders()
    const failed: BotSandboxUnavailable[] = []
    const service = { standaloneWorkspace: () => dirs.scratch, chat: vi.fn(async () => 'done'), commitConversation: vi.fn(), configured: () => true }
    const locked: ClaudeLockedProfile | undefined = row.entry === 'locked' ? { admit: async () => ({ ok: true as const, sandboxEvidence: row.evidence ?? true }) } : undefined
    const adapter = new ClaudeSubscriptionAdapter(() => service as never, () => null, locked, row.proxy ?? (async () => ({ port: 4242 })))
    await adapter.startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read', 'shell'], dirs, sandboxOf(row.policy, failed)) }))
    const turn = (service.chat.mock.calls[0] as unknown as [{ locked: ClaudeLockedTurn }])[0].locked
    const options = claudeLockedOptions(turn, { env: {}, mousseTools: false })
    const gate = new ClaudeLockedGate({ ...turn, ledger: fakeLedger().ledger }, false)
    return { turn, options, sandbox: (options.settings as { sandbox?: Record<string, unknown> }).sandbox, gate, failed, dirs }
  }

  // Every kind of policy, on each kind of entry: whether Bash is offered, what sandbox it starts with, what the gate says.
  const rows: Array<{ name: string; entry: 'owner' | 'locked'; evidence?: boolean; policy: BotSandboxPolicy; proxy?: () => Promise<{ port: number }>; bash: boolean; network?: Record<string, unknown>; refusal?: (failed: BotSandboxUnavailable[]) => string; reports?: Partial<BotSandboxUnavailable> }> = [
    { name: 'owner, sandbox off', entry: 'owner', policy: { kind: 'open', revision: 2 }, bash: true },
    { name: 'owner, held, network blocked', entry: 'owner', policy: HELD_BLOCKED, bash: true, network: { allowedDomains: [], strictAllowlist: true } },
    { name: 'owner, held, network open', entry: 'owner', policy: HELD_OPEN, bash: true, network: { allowedDomains: [], strictAllowlist: true, httpProxyPort: 4242 } },
    { name: 'owner, held, network open, proxy fails', entry: 'owner', policy: HELD_OPEN, proxy: async () => { throw new Error('EADDRINUSE') }, bash: false, refusal: (failed) => botSandboxRefusal(failed[0]!, 'Studio'), reports: { reason: 'start_failed', provider: 'Claude Code' } },
    { name: 'owner, unavailable', entry: 'owner', policy: { kind: 'unavailable', revision: 1, ...MISSING_SOCAT }, bash: false, refusal: () => botSandboxRefusal(MISSING_SOCAT, 'Studio') },
    { name: 'locked, sandbox off', entry: 'locked', evidence: false, policy: { kind: 'open', revision: 2 }, bash: true },
    { name: 'locked, held, with evidence', entry: 'locked', policy: HELD_BLOCKED, bash: true, network: { allowedDomains: [], strictAllowlist: true } },
    { name: 'locked, held, without evidence', entry: 'locked', evidence: false, policy: HELD_BLOCKED, bash: false, refusal: (failed) => botSandboxRefusal(failed[0]!, 'Studio'), reports: { reason: 'start_failed', provider: 'Claude Code', detail: 'no evidence for this Claude Code version' } },
    { name: 'locked, held, network open, without evidence', entry: 'locked', evidence: false, policy: HELD_OPEN, bash: false, refusal: (failed) => botSandboxRefusal(failed[0]!, 'Studio'), reports: { reason: 'start_failed', detail: 'no evidence for this Claude Code version' } },
    { name: 'locked, unavailable', entry: 'locked', policy: { kind: 'unavailable', revision: 1, ...MISSING_SOCAT }, bash: false, refusal: () => botSandboxRefusal(MISSING_SOCAT, 'Studio') }
  ]
  for (const row of rows) {
    it(`${row.name}: Bash ${row.bash ? 'offered' : 'not offered'}${row.network ? ', in the sandbox' : row.bash ? ', with no sandbox' : ''}`, async () => {
      const { options, sandbox, gate, failed } = await turnOf(row)
      expect(options.tools?.includes('Bash')).toBe(row.bash)
      expect(options.disallowedTools?.includes('Bash')).toBe(!row.bash)
      if (row.network) {
        expect(sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: row.network })
        if (!('httpProxyPort' in row.network)) expect(sandbox!.network).not.toHaveProperty('httpProxyPort')
        expect(gate.preToolUse('Bash', { command: 'ls', dangerouslyDisableSandbox: true }).ok).toBe(false)
      } else expect(sandbox).toBeUndefined()
      const call = gate.preToolUse('Bash', { command: 'make test' })
      if (row.bash) expect(call).toEqual({ ok: true })
      else expect(call).toEqual({ ok: false, reason: row.refusal!(failed) })
      if (row.reports) expect(failed).toEqual([expect.objectContaining(row.reports)])
      else expect(failed).toEqual([])
    })
  }

  it('a bot without "Run commands" is offered no Bash and starts no proxy, whatever its sandbox', async () => {
    const dirs = folders()
    const proxy = vi.fn(async () => ({ port: 4242 }))
    const service = { standaloneWorkspace: () => dirs.scratch, chat: vi.fn(async () => 'done'), commitConversation: vi.fn(), configured: () => true }
    const failed: BotSandboxUnavailable[] = []
    await new ClaudeSubscriptionAdapter(() => service as never, () => null, undefined, proxy).startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read'], dirs, sandboxOf(HELD_OPEN, failed)) }))
    const turn = (service.chat.mock.calls[0] as unknown as [{ locked: ClaudeLockedTurn }])[0].locked
    expect(claudeLockedTools(turn, false).tools).toEqual(['Read'])
    expect(new ClaudeLockedGate(turn, false).preToolUse('Bash', { command: 'ls' })).toMatchObject({ ok: false })
    expect(proxy).not.toHaveBeenCalled()
    expect(failed).toEqual([])
  })

  it('through the service: the settings file carries the sandbox with Mousse\'s proxy, or none when the sandbox is off', async () => {
    for (const policy of [HELD_OPEN, { kind: 'open', revision: 2 } as BotSandboxPolicy]) {
      const decisions: Record<string, unknown> = {}
      const { service, captured } = ownerService(async (options) => {
        decisions.command = await pre(options, 'Bash', { command: 'gh api /zen' })
      })
      const { turn, dirs } = await turnOf({ entry: 'owner', policy })
      await service.chat({ threadId: 'bot-thread', cwd: dirs.files, model: 'sonnet', prompt: 'go', mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer' }, mcpTurnToken: 'tok', locked: { ...turn, ledger: fakeLedger().ledger }, onText: vi.fn() })
      const options = captured.find((entry) => entry.hooks)!
      expect(options.tools).toEqual(['Bash', 'Read', 'ToolSearch'])
      // Every command still goes through the gate, which never asks the person: it goes on to canUseTool.
      expect(decisions.command).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
      // Held, commands run with Claude Code's own scrub of credentials. Off, the scrub is off (on Linux it needs
      // bubblewrap and socat, and sandboxes every command), and Mousse's command file unsets the credentials instead.
      expect(options.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe(policy.kind === 'held' ? '1' : '0')
      // Held, Mousse's command file sets up the tools commands run, inside the sandbox: their own settings in the turn's
      // scratch folder, and Mousse's proxy for npm, pip and Node's fetch. Read by a real shell where there is one.
      if (policy.kind === 'held') {
        const file = options.env!.CLAUDE_ENV_FILE!
        // Never in a folder the bot's commands write (a link there could turn Mousse's write elsewhere); they read this file alone.
        expect(file.startsWith(dirs.scratch)).toBe(false)
        expect((settingsOf(options).sandbox as { filesystem: { allowRead: string[] } }).filesystem.allowRead).toContain(file)
        const sourced = spawnSync('sh', ['-c', '. "$0"; printf "%s|%s|%s|%s" "$GH_CONFIG_DIR" "$npm_config_https_proxy" "$PIP_PROXY" "$NODE_USE_ENV_PROXY"', file], { env: { PATH: process.env.PATH ?? '', HTTPS_PROXY: 'http://localhost:4242' }, encoding: 'utf8' })
        if (!sourced.error) expect(sourced.stdout).toBe(`${posix.join(dirs.scratch, 'gh')}|http://localhost:4242|http://localhost:4242|1`)
        else expect(readFileSync(file, 'utf8')).toContain('NODE_USE_ENV_PROXY=1')
      } else expect(readFileSync(options.env!.CLAUDE_ENV_FILE!, 'utf8').trim().split(' ')).toEqual(expect.arrayContaining(['unset', '-v', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN']))
      if (policy.kind === 'held') expect(settingsOf(options).sandbox).toMatchObject({ enabled: true, filesystem: { allowWrite: expect.arrayContaining([dirs.files, dirs.scratch]) }, network: { allowedDomains: [], strictAllowlist: true, httpProxyPort: 4242 } })
      else expect(settingsOf(options)).not.toHaveProperty('sandbox')
    }
  })

  it('a command whose sandbox did not start is not the command\'s failure: the owner is told, and later commands are refused', async () => {
    const results: Record<string, unknown> = {}
    const { service, captured } = ownerService(async (options) => {
      const post = (tool: string, response: unknown, id: string) => options.hooks!.PostToolUse![0].hooks[0]({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: {}, tool_response: response, tool_use_id: id, session_id: 's', transcript_path: '', cwd: '' } as never, id, { signal: new AbortController().signal })
      const failure = (tool: string, error: string, id: string) => options.hooks!.PostToolUseFailure![0].hooks[0]({ hook_event_name: 'PostToolUseFailure', tool_name: tool, tool_input: {}, error, tool_use_id: id, session_id: 's', transcript_path: '', cwd: '' } as never, id, { signal: new AbortController().signal })
      // A command's own failures: a sign-in error, a name that does not resolve.
      results.auth = await post('Bash', { stdout: '', stderr: 'gh: To get started with GitHub CLI, please run:  gh auth login' }, 'tu-1')
      results.dns = await failure('Bash', 'curl: (6) Could not resolve host: api.github.com', 'tu-2')
      results.before = await pre(options, 'Bash', { command: 'ls' })
      // The sandbox itself: Claude Code could not set it up for this command.
      results.sandbox = await failure('Bash', 'Sandbox is required but failed to initialize: bwrap: setting up uid map: Permission denied. Restart to retry.', 'tu-3')
      results.after = await pre(options, 'Bash', { command: 'ls' })
    })
    const { turn, dirs, failed } = await turnOf({ entry: 'owner', policy: HELD_BLOCKED })
    await service.chat({ threadId: 'bot-thread', cwd: dirs.files, model: 'sonnet', prompt: 'go', locked: { ...turn, ledger: fakeLedger().ledger }, onText: vi.fn() })
    expect(captured.length).toBeGreaterThan(0)
    expect(results.auth).toEqual({})
    expect(results.dns).toEqual({})
    expect(results.before).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })
    expect(failed).toHaveLength(1)
    const refusal = botSandboxRefusal(failed[0]!, 'Studio')
    expect(results.sandbox).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: refusal } })
    expect(results.after).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: refusal } })
  })

  it('a Claude Code that would not start for its sandbox: the owner is told, and the turn runs again without commands', async () => {
    const dirs = folders()
    const failed: BotSandboxUnavailable[] = []
    const startError = new Error("Mousse's tools could not be attached to Claude Code, so this turn did not start. Claude Code ended before Mousse's MCP server was attached. Claude Code said: Error: sandbox required but unavailable: socat not installed sandbox.failIfUnavailable is set — refusing to start without a working sandbox.")
    const chat = vi.fn(async (_input: { locked: ClaudeLockedTurn }) => 'done').mockRejectedValueOnce(startError)
    const service = { standaloneWorkspace: () => dirs.scratch, chat, commitConversation: vi.fn(), configured: () => true }
    const result = await new ClaudeSubscriptionAdapter(() => service as never, () => null).startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read', 'shell'], dirs, sandboxOf(HELD_BLOCKED, failed)) }))
    expect(result.text).toBe('done')
    expect(chat).toHaveBeenCalledTimes(2)
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ provider: 'Claude Code', ...(process.platform === 'linux' ? { reason: 'missing_packages', missing: ['socat'] } : { reason: 'start_failed' }) })
    const again = chat.mock.calls[1]![0].locked
    expect(claudeLockedTools(again, false).tools).toEqual(['Read'])
    expect(new ClaudeLockedGate(again, false).preToolUse('Bash', { command: 'ls' })).toEqual({ ok: false, reason: botSandboxRefusal(failed[0]!, 'Studio') })

    // Any other failure is the turn's own, and is not tried again.
    const other = vi.fn(async () => 'done').mockRejectedValueOnce(new Error('Claude Code process exited with code 1: rate limited'))
    const plain = { ...service, chat: other }
    await expect(new ClaudeSubscriptionAdapter(() => plain as never, () => null).startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read', 'shell'], dirs, sandboxOf(HELD_BLOCKED, failed)) }))).rejects.toThrow('rate limited')
    expect(other).toHaveBeenCalledTimes(1)
    expect(failed).toHaveLength(1)
  })
})

describe('locked Claude Code: launch options (item 1, 4, 7)', () => {
  it('loads nothing of the user\'s setup, runs in scratch, and offers exactly the granted built-ins', async () => {
    vi.stubEnv('SOME_USER_TOKEN', 'secret-from-parent')
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api-inherited')
    const root = temp('claude-locked-root-')
    const scratch = temp('claude-locked-scratch-')
    const { service, captured, instanceHome } = lockedService(async () => {})
    const authority = authorityFor(['read', 'search'], { root, scratch })
    const locked: ClaudeLockedTurn = { authority, cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: 'You are a bot.', ledger: fakeLedger().ledger }
    // A relay the bridge offered is never attached to a bot's turn.
    await service.chat({ threadId: 'bot-thread', cwd: scratch, model: 'sonnet', prompt: 'go', permissionMode: 'full', mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer', relay: { url: 'http://127.0.0.1:1/mcp/relay', revision: 'r1' } }, mcpTurnToken: 'tok', locked, onText: vi.fn() })
    const options = captured[0]
    // The bot's own system text replaces Claude Code's, rendered fresh on each request (never kept from the first).
    expect(options!.systemPrompt).toEqual({ type: 'custom', prompt: 'You are a bot.', snapshot: false })
    expect(options).toMatchObject({
      cwd: scratch,
      settingSources: [],
      strictMcpConfig: true,
      plugins: [],
      extraArgs: { 'thinking-display': 'summarized' },
      permissionMode: 'default',
      maxTurns: CLAUDE_LOCKED_MAX_TURNS,
      tools: ['Glob', 'Grep', 'Read', 'ToolSearch']
    })
    expect(CLAUDE_LOCKED_MAX_TURNS).toBe(300)
    for (const name of ['allowDangerouslySkipPermissions', 'additionalDirectories', 'allowedTools', 'sandbox', 'resume']) expect(options, name).not.toHaveProperty(name)
    // Mousse's own server only, without the MCP relay, over Claude Code's input; none on its command line (#358).
    expect(options.mcpServers).toEqual({})
    expect(registered.get(options)).toEqual({ mousse: expect.objectContaining({ type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer bearer' } }) })
    expect(typeof options.spawnClaudeCodeProcess).toBe('function')
    // Every other built-in is turned off as well (item 4).
    expect(options.disallowedTools).toEqual(CLAUDE_BUILTIN_TOOLS.filter((name) => !['Glob', 'Grep', 'Read', 'ToolSearch'].includes(name)))
    expect(options.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Bash', 'Edit', 'Write', 'TodoWrite', 'Skill', 'CronCreate', 'Workflow', 'Monitor']))
    // The environment is built from nothing: no inherited credential or the user's variables (item 7).
    const env = options.env ?? {}
    expect(env.SOME_USER_TOKEN).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.USER_VARIABLE).toBeUndefined()
    expect(env.CLAUDE_CONFIG_DIR).toBe(instanceHome)
    if (process.platform !== 'win32') expect(env.TMPDIR).toBe(join(scratch, 'tmp'))
  })

  it('a turn that reaches the cap on model turns ends with provider_turn_cap, so the bot carries the work on', async () => {
    const scratch = temp('claude-locked-scratch-')
    const { service } = lockedService(async () => {}, { type: 'result', subtype: 'error_max_turns', is_error: true, errors: [], num_turns: CLAUDE_LOCKED_MAX_TURNS, session_id: 'locked-session' })
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root: scratch, scratch }), cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: 'You are a bot.', ledger: fakeLedger().ledger }
    const failure = await service.chat({ threadId: 'bot-thread', cwd: scratch, model: 'sonnet', prompt: 'go', permissionMode: 'full', mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer' }, mcpTurnToken: 'tok', locked, onText: vi.fn() })
      .then(() => undefined, (error: unknown) => error)
    expect(failure).toMatchObject({ code: PROVIDER_TURN_CAP })
    // End to end: the orchestrator turns the provider's failure into the run's error as it does for every turn
    // (`normalizeAppError`, `serializeAppError`, `providerFailureText`), and the bot engine reads that error as the turn
    // cap: the work goes on in the same thread instead of failing.
    const runError = providerFailureText(serializeAppError(normalizeAppError(failure, 'orchestrator_turn_failed')))
    expect(isProviderTurnCap(runError)).toBe(true)
    const f = botFixture()
    try {
      await f.bots.reconcileOnStartup()
      const { botId } = await createBot(f, { name: 'Pip', reply: 'Hello.' })
      await f.bots.service.chatSend({ botId, text: 'Compare vacuums', clientRequestId: 'm1' })
      const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
      const { workId } = await f.bots.tools.work.start(botId, turn.id, { title: 'Vacuums', brief: 'Compare vacuums.', key: 'k1' })
      await runDispatch(f, turn.id, 1, { text: 'On it.' })
      const work = await botStart(f, workId)
      f.clock.now += 60_000
      work.prepared.authority.check({ kind: 'app', tool: 'memory_list', args: {} })
      await botFinish(f, work.payload, 'failed', { text: 'Two picks so far.', outcome: { error: runError } })
      expect(f.store.activation(workId)).toMatchObject({ status: 'running' })
      expect(f.store.dispatch(workId, 2)).toMatchObject({ kind: 'continue', send: { turnCap: true } })
    } finally {
      f.close()
    }
  })

  it('a bot without a folder runs in an empty folder of Mousse\'s own, never the thread\'s project', async () => {
    const project = temp('claude-locked-project-')
    const service = { standaloneWorkspace: vi.fn(() => '/mousse/standalone/bot-thread'), chat: vi.fn(async () => 'done'), commitConversation: vi.fn(), configured: () => true }
    const adapter = new ClaudeSubscriptionAdapter(() => service as never, () => null, { admit: async () => ({ ok: true as const, sandboxEvidence: false }) })
    const authority = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1', role: 'activation', sandbox: sandboxOf(),
      permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: null },
      waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => 0, signal: new AbortController().signal }, spend: null
    })
    await adapter.startTurn(turnInput(project), sink(), control(), host({ bot: authority })).catch(() => undefined)
    const input = (service.chat.mock.calls[0] as unknown as [{ cwd: string; locked: ClaudeLockedTurn; integrations?: unknown; systemPromptAppend?: string }])[0]
    expect(input.cwd).toBe('/mousse/standalone/bot-thread')
    expect(input.locked.cwd).toBe('/mousse/standalone/bot-thread')
    expect(input.integrations).toBeUndefined()
    expect(input.systemPromptAppend).toBeUndefined()
    expect(input.locked.systemPrompt).toBe('Mousse instructions')
  })
})

describe('locked Claude Code: the grant gate (items 5, 7)', () => {
  it('PreToolUse denies what the grant does not hold and asks for the rest; canUseTool decides again', async () => {
    const root = temp('claude-locked-root-')
    const scratch = temp('claude-locked-scratch-')
    const outside = temp('claude-locked-outside-')
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    const { rows, ledger } = fakeLedger()
    const decisions: Record<string, unknown> = {}
    const { service } = lockedService(async (options) => {
      decisions.readOutside = await pre(options, 'Read', { file_path: join(outside, 'secret.txt') })
      decisions.readInside = await pre(options, 'Read', { file_path: join(root, 'a.txt') })
      decisions.grepOutside = await pre(options, 'Grep', { pattern: 'secret', path: outside })
      decisions.globOutside = await pre(options, 'Glob', { pattern: '**/*', path: outside })
      decisions.globEscape = await pre(options, 'Glob', { pattern: `${outside}/**` })
      decisions.globUp = await pre(options, 'Glob', { pattern: '../**/secret.txt' })
      decisions.unknown = await pre(options, 'Agent', { prompt: 'x' })
      decisions.notGranted = await pre(options, 'Edit', { file_path: join(root, 'a.txt'), old_string: 'a', new_string: 'b' })
      decisions.shell = await pre(options, 'Bash', { command: 'ls' })
      decisions.mousse = await pre(options, 'mcp__mousse__thread_read', { limit: 5 })
      decisions.mousseRefused = await pre(options, 'mcp__mousse__thread_send', { text: 'x' })
      decisions.userMcp = await pre(options, 'mcp__github__create_issue', {})
      decisions.canReadOutside = await canUse(options, 'Read', { file_path: join(outside, 'secret.txt') }, 'tu-1')
      decisions.canReadInside = await canUse(options, 'Read', { file_path: join(root, 'a.txt') }, 'tu-2')
      decisions.canUnknown = await canUse(options, 'TodoWrite', { todos: [] }, 'tu-3')
    })
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read', 'search'], { root, scratch }), ledger, cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '' }
    await service.chat({ threadId: 'bot-thread', cwd: scratch, model: 'sonnet', prompt: 'go', mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer' }, mcpTurnToken: 'tok', locked, onText: vi.fn() })
    const denied = (value: unknown) => (value as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision === 'deny'
    const asked = (value: unknown) => (value as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision === 'ask'
    for (const key of ['readOutside', 'grepOutside', 'globOutside', 'globEscape', 'globUp', 'unknown', 'notGranted', 'shell', 'mousseRefused', 'userMcp']) expect(denied(decisions[key]), key).toBe(true)
    for (const key of ['readInside', 'mousse']) expect(asked(decisions[key]), key).toBe(true)
    // The gate never allows by itself, and stamps the turn token on Mousse's own calls.
    expect(decisions.mousse).toMatchObject({ hookSpecificOutput: { updatedInput: { limit: 5, _mousse_turn: 'tok' } } })
    expect(decisions.canReadOutside).toMatchObject({ behavior: 'deny' })
    expect(decisions.canReadInside).toMatchObject({ behavior: 'allow' })
    expect(decisions.canUnknown).toMatchObject({ behavior: 'deny' })
    // Only the allowed read has a row.
    expect(rows.map((row) => row.name)).toEqual(['Read'])
  })

  it('a bot never reaches the person: a call outside the grant is denied, never asked', async () => {
    const root = temp('claude-locked-root-')
    const scratch = temp('claude-locked-scratch-')
    const questions = vi.spyOn(UserQuestionService.prototype, 'requestAnswers')
    const { service } = lockedService(async (options) => {
      await canUse(options, 'Bash', { command: 'rm -rf /' })
      await canUse(options, 'AskUserQuestion', { questions: [{ question: 'ok?' }] })
    })
    await service.chat({ threadId: 'bot-thread', cwd: scratch, model: 'sonnet', prompt: 'go', locked: { authority: authorityFor(['read'], { root, scratch }), cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '' }, onText: vi.fn() })
    expect(questions).not.toHaveBeenCalled()
  })

  it('an entry that is not locked refuses a locked turn, and an interactive turn keeps the user\'s setup', async () => {
    const root = temp('claude-locked-root-')
    const scratch = temp('claude-locked-scratch-')
    const home = temp('claude-interactive-')
    const binary = join(home, 'claude')
    writeFileSync(binary, 'fixture')
    chmodSync(binary, 0o755)
    const captured: Options[] = []
    const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
      live: false,
      runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
      launchConfig: () => ({ binaryPath: binary }),
      query: ({ options }) => {
        captured.push(options)
        return Object.assign((async function* () { yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' } })(), { close: vi.fn(), interrupt: vi.fn(async () => {}) }) as unknown as Query
      }
    })
    const locked: ClaudeLockedTurn = { authority: authorityFor(['read'], { root, scratch }), cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '' }
    await expect(service.chat({ threadId: 't', cwd: scratch, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })).rejects.toMatchObject({ code: 'policy_unenforceable' })
    // Turn queries carry Mousse's hooks; a model listing does not.
    const turns = () => captured.filter((options) => options.hooks)
    expect(turns().length).toBe(0)
    await service.chat({ threadId: 't', cwd: root, model: 'sonnet', prompt: 'go', onText: vi.fn() })
    expect(turns().length).toBe(1)
    expect('settingSources' in turns()[0]).toBe(false)
    expect('tools' in turns()[0]).toBe(false)
    expect(turns()[0].systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' })
  })
})

describe('locked Claude Code: who runs bots', () => {
  it('a bot on the owner\'s own entry runs through the grant gate in its files folder and in Ask; a plain turn on a locked one is refused', async () => {
    const root = temp('claude-locked-root-')
    const scratch = temp('claude-locked-scratch-')
    const files = temp('claude-owner-files-')
    const service = { standaloneWorkspace: () => scratch, chat: vi.fn(async () => 'done'), commitConversation: vi.fn(), configured: () => true }
    const integrations = { resolve: vi.fn(async () => ({ mcpServers: { github: {} }, warnings: [] })) }
    const owner = new ClaudeSubscriptionAdapter(() => service as never, () => integrations as never)
    const bot = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1', role: 'activation', sandbox: sandboxOf(),
      permissions: { tools: ['read'], appTools: [], mcp: [], skills: [], workspace: { roots: [root], access: 'read', scratch, files } },
      waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
    })
    // The thread asked for Full access: a bot turn asks all the same.
    await owner.startTurn(turnInput(root), sink(), control(), host({ bot }))
    const input = (service.chat.mock.calls[0] as unknown as [{ cwd: string; permissionMode: string; locked: ClaudeLockedTurn; integrations?: unknown; systemPromptAppend?: string }])[0]
    expect(input.permissionMode).toBe('ask')
    expect(input.locked).toMatchObject({ ownerEntry: true, cwd: files, systemPrompt: 'Mousse instructions' })
    expect(input.locked.authority).toBe(bot)
    expect(input.locked).not.toHaveProperty('onProcess')
    expect(input.cwd).toBe(files)
    // None of the user's MCP servers or skills.
    expect(input.integrations).toBeUndefined()
    expect(integrations.resolve).not.toHaveBeenCalled()
    service.chat.mockClear()
    const locked = new ClaudeSubscriptionAdapter(() => service as never, () => null, { admit: async () => ({ ok: true as const, sandboxEvidence: false }) })
    await expect(locked.startTurn(turnInput(root), sink(), control(), host({}))).rejects.toMatchObject({ code: 'policy_unenforceable' })
    expect(service.chat).not.toHaveBeenCalled()
  })

  it('a locked turn is admitted again when it starts: a policy or a CLI version without evidence refuses it', async () => {
    const root = temp('claude-locked-root-')
    const scratch = temp('claude-locked-scratch-')
    const service = { standaloneWorkspace: () => scratch, chat: vi.fn(async () => 'done'), commitConversation: vi.fn(), configured: () => true }
    const refusing = new ClaudeSubscriptionAdapter(() => service as never, () => null, { admit: async () => ({ ok: false as const, reason: 'No evidence for Claude Code 9.9.9 here.' }) })
    await expect(refusing.startTurn(turnInput(root), sink(), control(), host({ bot: authorityFor(['read'], { root, scratch }) }))).rejects.toMatchObject({ code: 'policy_unenforceable', message: 'No evidence for Claude Code 9.9.9 here.' })
    expect(service.chat).not.toHaveBeenCalled()
  })

  it('the user\'s own built-in entry is never locked', () => {
    const driver = claudeCodeDriver({ platform: 'linux', managedPolicy: () => false })
    expect(driver.decodeConfig({ home: 'private', profile: 'locked' }, 'claude')).not.toHaveProperty('profile')
    expect(driver.decodeConfig({ home: 'private', profile: 'locked' }, 'claude-bots')).toMatchObject({ profile: 'locked' })
    // So its caps stay the user's.
    expect(driver.caps(driver.decodeConfig({ home: 'private', profile: 'locked' }, 'claude'), '2.1.0')).toBe(CLAUDE_CODE_CAPS)
  })

  it('the locked profile is an entry setting, kept only with a home of its own', () => {
    expect(decodeInstanceConfig({ home: 'private', profile: 'locked' }, { privateHome: true })).toMatchObject({ home: 'private', profile: 'locked' })
    expect(decodeInstanceConfig({ home: 'default', profile: 'locked' }, { privateHome: true })).not.toHaveProperty('profile')
    expect(decodeInstanceConfig({ home: 'private', profile: 'other' }, { privateHome: true })).not.toHaveProperty('profile')
    expect(claudeLocked({ home: 'private', profile: 'locked' })).toBe(true)
    expect(claudeLocked({ home: 'default' })).toBe(false)
    const driver = claudeCodeDriver({ platform: 'linux', managedPolicy: () => false })
    expect(driver.privateHomeFor!({ home: 'default', profile: 'locked' })).toBe('required')
    expect(driver.privateHomeFor!({ home: 'default' })).toBe('allowed')
  })

  it('no locked entry holds a bot, or gets exact tool control, without recorded evidence (item 14)', () => {
    // Claude's records: `tools` on Linux, for the two versions the real-CLI suite passed on, with
    // the items it asserts (Pi RPC's own records do not count for Claude Code). No `sandbox` record.
    expect(CONTAINMENT_EVIDENCE.filter((record) => record.driver === 'claude').map(({ kind, platform, cliVersion, items }) => ({ kind, platform, cliVersion, items: [...items] }))).toEqual([
      { kind: 'tools', platform: 'linux', cliVersion: '2.1.291', items: [1, 2, 3, 4, 5, 7] },
      { kind: 'tools', platform: 'linux', cliVersion: '2.1.306', items: [1, 2, 3, 4, 5, 7] }
    ])
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const driver = claudeCodeDriver({ platform, managedPolicy: () => false })
      // Only Linux has a record: a locked entry there holds a bot exactly. The owner's own entries
      // hold one everywhere, through Claude Code's approvals (approval-only tool control).
      expect(driver.botAuthority!({ home: 'private', profile: 'locked' }), platform).toBe(platform === 'linux')
      expect(driver.botAuthority!({ home: 'private' }), platform).toBe(true)
      expect(driver.botAuthority!({ home: 'default' }), platform).toBe(true)
      // Only the owner's entries hold it through approvals; a locked one holds it exactly or not at all.
      expect(driver.botApprovals!({ home: 'default' }), platform).toBe(true)
      expect(driver.botApprovals!({ home: 'private', profile: 'locked' }), platform).toBe(false)
      // A version with no record (one Claude Code updated itself to) gets no exact tool control, anywhere.
      expect(driver.caps({ home: 'private', profile: 'locked' }, '2.1.0')).toMatchObject({ toolControl: 'approval_only', containment: 'weak', budgets: 'unsupported', spendLimits: 'unsupported', childPolicy: 'enforced' })
      expect(driver.caps({ home: 'private', profile: 'locked' }, '2.1.307').toolControl, platform).toBe('approval_only')
      // A recorded version: exact on Linux only, and never strong (no sandbox record, so no shell).
      expect(driver.caps({ home: 'private', profile: 'locked' }, '2.1.306'), platform).toMatchObject(platform === 'linux' ? { toolControl: 'exact', containment: 'weak' } : { toolControl: 'approval_only', containment: 'weak' })
      // The user's own entry is unchanged.
      expect(driver.caps({ home: 'default' }, '2.1.0')).toBe(CLAUDE_CODE_CAPS)
    }
    // A record must hold every item the real-CLI suite asserts.
    const partial: ContainmentEvidence[] = [{ driver: 'claude', kind: 'tools', cliVersion: '2.1.0', platform: 'linux', items: [1, 2, 3, 4, 7], recordedAt: '2026-10-27T00:00:00Z' }]
    expect(claudeLockedHoldsBots('linux', false, partial)).toBe(false)
    expect(claudeLockedCaps(CLAUDE_CODE_CAPS, { platform: 'linux', cliVersion: '2.1.0', managedPolicy: false, evidence: partial }).toolControl).toBe('approval_only')
    const evidence: ContainmentEvidence[] = [
      { driver: 'claude', kind: 'tools', cliVersion: '2.1.0', platform: 'linux', items: [1, 2, 3, 4, 5, 6, 7], recordedAt: '2026-10-27T00:00:00Z' },
      { driver: 'claude', kind: 'sandbox', cliVersion: '2.1.0', platform: 'linux', items: [8, 9, 10, 11, 12, 13, 14, 16, 17], recordedAt: '2026-10-27T00:00:00Z' }
    ]
    expect(claudeLockedCaps(CLAUDE_CODE_CAPS, { platform: 'linux', cliVersion: '2.1.0', managedPolicy: false, evidence })).toMatchObject({ toolControl: 'exact', containment: 'strong' })
    // Another version, an unknown version, or another platform proves nothing.
    expect(claudeLockedCaps(CLAUDE_CODE_CAPS, { platform: 'linux', cliVersion: '2.1.1', managedPolicy: false, evidence }).toolControl).toBe('approval_only')
    expect(claudeLockedCaps(CLAUDE_CODE_CAPS, { platform: 'linux', managedPolicy: false, evidence }).toolControl).toBe('approval_only')
    expect(claudeLockedCaps(CLAUDE_CODE_CAPS, { platform: 'darwin', cliVersion: '2.1.0', managedPolicy: false, evidence }).toolControl).toBe('approval_only')
    // An organisation's managed Claude Code policy downgrades the caps and refuses bots.
    expect(claudeLockedCaps(CLAUDE_CODE_CAPS, { platform: 'linux', cliVersion: '2.1.0', managedPolicy: true, evidence })).toMatchObject({ toolControl: 'approval_only', containment: 'weak' })
    // Gate-and-ledger evidence alone lets a locked entry hold a bot; the sandbox's is needed only
    // for shell (and `strong` containment), never for the authority.
    const toolsOnly = evidence.slice(0, 1)
    expect(claudeLockedHoldsBots('linux', false, toolsOnly)).toBe(true)
    expect(claudeLockedHoldsBots('linux', false, evidence)).toBe(true)
    expect(claudeLockedHoldsBots('linux', true, evidence)).toBe(false)
    expect(claudeLockedHoldsBots('win32', false, toolsOnly)).toBe(false)
    expect(claudeLockedHoldsBots('linux', false, evidence.slice(1))).toBe(false)
    expect(claudeLockedCaps(CLAUDE_CODE_CAPS, { platform: 'linux', cliVersion: '2.1.0', managedPolicy: false, evidence: toolsOnly })).toMatchObject({ toolControl: 'exact', containment: 'weak' })
    expect(hasContainmentEvidence({ driver: 'claude', kind: 'sandbox', platform: 'linux', cliVersion: undefined }, evidence)).toBe(false)
  })

  it('an organisation\'s policy from any source counts, as the SDK\'s resolver reports it (item 14)', async () => {
    const managed = (policyOrigin?: string, path?: string) => ({ sources: [{ source: 'managed' as const, settings: {}, ...(path ? { path } : {}), ...(policyOrigin ? { policyOrigin: policyOrigin as never } : {}) }] })
    for (const origin of ['remote', 'plist', 'hklm', 'hkcu', 'helper', 'file', 'parent'])
      expect(claudeManagedPolicyIn(managed(origin)), origin).toBe(true)
    // A `managed-settings.d` drop-in with no main file.
    expect(claudeManagedPolicyIn(managed('file', '/etc/claude-code/managed-settings.d/company.json'))).toBe(true)
    expect(claudeManagedPolicyIn({ sources: [{ source: 'userSettings' as never, settings: {} }] })).toBe(false)
    expect(claudeManagedPolicyIn({ sources: [] })).toBe(false)
  })

  it('reads the policy fresh every time, in a new process, and anything it cannot read counts (review r2)', async () => {
    const noFiles = () => false
    const missing = { size: () => { throw Object.assign(new Error('no file'), { code: 'ENOENT' }) }, read: () => '' }
    // `reg query` listings, by key; `SOFTWARE` always lists `Policies` on a normal profile.
    const clean: Record<string, { code: number | null; stdout: string }> = {
      'HKLM\\SOFTWARE': { code: 0, stdout: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\r\n' },
      'HKLM\\SOFTWARE\\Policies': { code: 0, stdout: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\r\n' },
      'HKCU\\SOFTWARE': { code: 0, stdout: 'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\r\nHKEY_CURRENT_USER\\SOFTWARE\\Policies\r\n' },
      'HKCU\\SOFTWARE\\Policies': { code: 0, stdout: 'HKEY_CURRENT_USER\\SOFTWARE\\Policies\\Microsoft\r\n' },
      resolve: { code: 0, stdout: JSON.stringify({ sources: [] }) }
    }
    const runner = (answers: typeof clean) => {
      const calls: string[] = []
      const run: PolicyCommandRunner = async (command, args, options) => {
        const key = /reg\.exe$/i.test(command) ? args[1] : 'resolve'
        if (key !== 'resolve') expect(command).toMatch(/System32[\\/]reg\.exe$/)
        calls.push(key)
        if (key === 'resolve') {
          expect(args.slice(-2)).toEqual(['/sdk.mjs', '/w'])
          expect(options.env).toMatchObject({ ELECTRON_RUN_AS_NODE: '1', CLAUDE_CONFIG_DIR: '/h' })
        }
        return answers[key]
      }
      return { run, calls }
    }
    const read = (answers: typeof clean, platform: NodeJS.Platform = 'win32', exists: (path: string) => boolean = noFiles) => {
      const { run, calls } = runner(answers)
      return readClaudeManagedPolicy({ cwd: '/w', home: '/h', platform, run, exists, files: missing, sdk: () => '/sdk.mjs', env: { SystemRoot: 'C:\\Windows' } }).then((managed) => ({ managed, calls }))
    }
    expect(await read(clean)).toEqual({ managed: false, calls: ['HKLM\\SOFTWARE', 'HKLM\\SOFTWARE\\Policies', 'HKCU\\SOFTWARE', 'HKCU\\SOFTWARE\\Policies', 'resolve'] })
    // Nothing is kept between readings: a policy that appears after a clean reading is seen by the next one.
    expect((await read({ ...clean, 'HKCU\\SOFTWARE\\Policies': { code: 0, stdout: 'HKEY_CURRENT_USER\\SOFTWARE\\Policies\\ClaudeCode\r\n' } })).managed).toBe(true)
    expect((await read({ ...clean, resolve: { code: 0, stdout: JSON.stringify({ sources: [{ source: 'managed', policyOrigin: 'plist' }] }) } })).managed).toBe(true)
    // A profile with no `Policies` key at all (its parent's listing does not name it): no policy there.
    const noUserPolicies = { ...clean, 'HKCU\\SOFTWARE': { code: 0, stdout: 'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\r\n' } }
    expect(await read(noUserPolicies)).toEqual({ managed: false, calls: ['HKLM\\SOFTWARE', 'HKLM\\SOFTWARE\\Policies', 'HKCU\\SOFTWARE', 'resolve'] })
    // Any listing that fails (access denied looks like "not found" from `reg`'s exit code): a policy.
    expect((await read({ ...clean, 'HKLM\\SOFTWARE\\Policies': { code: 1, stdout: '' } })).managed).toBe(true)
    expect((await read({ ...clean, 'HKCU\\SOFTWARE': { code: 1, stdout: '' } })).managed).toBe(true)
    expect((await read({ ...noUserPolicies, 'HKCU\\SOFTWARE': { code: null, stdout: '' } })).managed).toBe(true)
    // A resolver that fails or prints nonsense: a policy.
    expect((await read({ ...clean, resolve: { code: 2, stdout: '' } })).managed).toBe(true)
    expect((await read({ ...clean, resolve: { code: null, stdout: '' } })).managed).toBe(true)
    expect((await read({ ...clean, resolve: { code: 0, stdout: 'not json' } })).managed).toBe(true)
    // Files: a drop-in folder with no main file, macOS MDM.
    const only = (suffix: string) => (path: string) => path.replace(/\\/g, '/').endsWith(suffix)
    expect((await read(clean, 'linux', only('/etc/claude-code/managed-settings.d'))).managed).toBe(true)
    expect((await read(clean, 'darwin', only('/Library/Managed Preferences/com.anthropic.claudecode.plist'))).managed).toBe(true)
    expect(await read(clean, 'linux')).toEqual({ managed: false, calls: ['resolve'] })
  })

  it('reads the entry\'s server-managed cache: Claude Code\'s empty sentinel is no policy, anything else is (review r3)', () => {
    const home = temp('claude-locked-remote-')
    const write = (text: string) => writeFileSync(join(home, 'remote-settings.json'), text)
    expect(remoteSettingsHoldPolicy(home)).toBe(false)
    write('{}')
    expect(remoteSettingsHoldPolicy(home)).toBe(false)
    write('{ "$schema": "https://json.schemastore.org/claude-code-settings.json", "$comment": "x" }\n')
    expect(remoteSettingsHoldPolicy(home)).toBe(false)
    for (const text of ['{"env":{"X":"1"}}', '{"$schema":"s","hooks":{}}', '{"permissions":{"allow":["Read"]}}', '[]', 'null', '"x"', '{', 'not json', ''])
      expect([text, remoteSettingsHoldPolicy(home, { size: () => text.length, read: () => text })]).toEqual([text, true])
    // Unreadable, or over Claude Code's size limit: a policy. Missing: none.
    const failing = (code: string) => ({ size: () => 10, read: () => { throw Object.assign(new Error(code), { code }) } })
    expect(remoteSettingsHoldPolicy(home, failing('EACCES'))).toBe(true)
    expect(remoteSettingsHoldPolicy(home, failing('EISDIR'))).toBe(true)
    expect(remoteSettingsHoldPolicy(home, failing('ENOENT'))).toBe(false)
    expect(remoteSettingsHoldPolicy(home, { size: () => 9 * 1024 * 1024, read: () => '{}' })).toBe(true)
    // The reader uses the same rule.
    const reader = (text?: string) => readClaudeManagedPolicy({ cwd: '/w', home, platform: 'linux', exists: () => false, sdk: () => '/sdk.mjs',
      files: text === undefined ? { size: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) }, read: () => '' } : { size: () => text.length, read: () => text },
      run: async () => ({ code: 0, stdout: JSON.stringify({ sources: [] }) }) })
    return Promise.all([reader('{}'), reader('{"$schema":"s"}'), reader('{"env":{}}'), reader('{oops'), reader()]).then((results) => expect(results).toEqual([false, false, true, true, false]))
  })

  it.skipIf(process.platform !== 'win32')('the real resolver runs in its own process and reads no policy on a clean machine', async () => {
    const home = temp('claude-locked-policy-home-')
    expect(await readClaudeManagedPolicy({ cwd: home, home })).toBe(false)
  }, 60_000)
})

describe('locked Claude Code: its policy reading outside a turn (review r2)', () => {
  const lockedConfig: InstanceConfig = { home: 'private', profile: 'locked' }
  const botPolicy: RunPolicy = { origin: 'bot', tools: { allow: ['Read'] }, approvals: 'grants', approve: 'host', authority: { kind: 'bot', digest: 'd' } }
  const evidence = (): ContainmentEvidence[] => [{ driver: 'claude', kind: 'tools', cliVersion: '2.1.0', platform: process.platform, items: [1, 2, 3, 4, 5, 6, 7], recordedAt: '2026-10-27T00:00:00Z' }]

  function boundEntry(driver: ReturnType<typeof claudeCodeDriver>, instanceId: string) {
    const root = temp('claude-locked-entry-')
    const home = join(root, 'home')
    const context: DriverContext = {
      instanceId,
      builtIn: false,
      config: lockedConfig,
      env: instanceEnv({ instanceId, driver: 'claude', configRevision: 1, home, searchPath: [], base: { PATH: process.env.PATH } }),
      profileHome: root,
      installationHome: root,
      stateDir: join(root, 'state'),
      questions: new UserQuestionService(),
      findBinary: () => process.execPath,
      changed: vi.fn(),
      signedOut: () => false,
      saveLaunch: async () => {}
    }
    const runtime = driver.create(context)
    return { context, runtime, home }
  }
  /** What the gateway decides at approval and dispatch (`Harness.checkPolicy`), for this entry. */
  const gatewayCheck = (driver: ReturnType<typeof claudeCodeDriver>, instanceId: string) =>
    checkPolicy(driver.caps(lockedConfig, '2.1.0', undefined, instanceId), botPolicy, instanceId, undefined, { hostApprovals: driver.botAuthority!(lockedConfig, instanceId) === true, botRuntimeGaps: [] })

  it('a locked entry with no policy and tools evidence holds a bot at approval and dispatch, without the managedPolicy seam', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const reads: Array<string | undefined> = []
      const driver = claudeCodeDriver({ evidence: evidence(), readPolicy: async (input) => { reads.push(input.home); return false } })
      // Nothing read yet: nothing claimed.
      expect(gatewayCheck(driver, 'claude-bots').ok).toBe(false)
      const { context, runtime, home } = boundEntry(driver, 'claude-bots')
      // Binding the runtime reads its policy and tells the gateway.
      await vi.waitFor(() => expect(context.changed).toHaveBeenCalled())
      expect(reads).toEqual([home])
      expect(driver.caps(lockedConfig, '2.1.0', undefined, 'claude-bots').toolControl).toBe('exact')
      expect(driver.botAuthority!(lockedConfig, 'claude-bots')).toBe(true)
      // Approval: read again first (`readPolicyFacts`), then the check passes.
      vi.setSystemTime(Date.now() + CLAUDE_POLICY_REREAD_MS + 1)
      await driver.readPolicyFacts!(lockedConfig, 'claude-bots')
      expect(gatewayCheck(driver, 'claude-bots')).toEqual({ ok: true })
      expect(reads.length).toBe(2)
      // Dispatch, later: read again, then the gateway's admission moments after uses that same
      // reading (one reading per bot turn), and the check passes each time.
      vi.setSystemTime(Date.now() + 10_000)
      await driver.readPolicyFacts!(lockedConfig, 'claude-bots')
      expect(gatewayCheck(driver, 'claude-bots')).toEqual({ ok: true })
      await driver.readPolicyFacts!(lockedConfig, 'claude-bots')
      expect(gatewayCheck(driver, 'claude-bots')).toEqual({ ok: true })
      expect(reads.length).toBe(3)
      runtime.stop?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it('check points that come while a reading runs wait for it: one reading', async () => {
    let release: (value: boolean) => void = () => {}
    let reads = 0
    const driver = claudeCodeDriver({ evidence: evidence(), readPolicy: () => { reads += 1; return new Promise<boolean>((resolve) => { release = resolve }) } })
    boundEntry(driver, 'claude-c')
    const waiting = [driver.readPolicyFacts!(lockedConfig, 'claude-c'), driver.readPolicyFacts!(lockedConfig, 'claude-c')]
    release(false)
    await Promise.all(waiting)
    expect(reads).toBe(1)
    expect(driver.botAuthority!(lockedConfig, 'claude-c')).toBe(true)
  })

  it('a locked entry runs no bot turn without process supervision, and reports each process with its thread (Bot Phase 1 §5.9)', async () => {
    const unsupervised = boundEntry(claudeCodeDriver({ evidence: evidence(), readPolicy: async () => false }), 'claude-u')
    const lockedOf = (runtime: typeof unsupervised.runtime) => (runtime.adapter as unknown as { locked: ClaudeLockedProfile }).locked
    expect(await lockedOf(unsupervised.runtime).admit()).toEqual({ ok: false, reason: CLAUDE_UNSUPERVISED_REFUSAL })
    unsupervised.runtime.stop?.()
    const reports: Array<[number, string]> = []
    const supervised = boundEntry(claudeCodeDriver({ evidence: evidence(), readPolicy: async () => false, onLockedProcess: (pid, threadId) => void reports.push([pid, threadId]) }), 'claude-s')
    expect(await lockedOf(supervised.runtime).admit()).not.toEqual({ ok: false, reason: CLAUDE_UNSUPERVISED_REFUSAL })
    lockedOf(supervised.runtime).onProcess!(4242, 'bot-thread')
    expect(reports).toEqual([[4242, 'bot-thread']])
    supervised.runtime.stop?.()
  })

  it('one entry\'s reading never answers for another, and a stale or policy reading claims nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      let policy = false
      const driver = claudeCodeDriver({ evidence: evidence(), readPolicy: async () => policy })
      boundEntry(driver, 'claude-a')
      await driver.readPolicyFacts!(lockedConfig, 'claude-a')
      expect(driver.botAuthority!(lockedConfig, 'claude-a')).toBe(true)
      // Another entry, never bound or read: nothing.
      expect(driver.botAuthority!(lockedConfig, 'claude-b')).toBe(false)
      expect(driver.botAuthority!(lockedConfig)).toBe(false)
      // A "no policy" reading is trusted for a short while only.
      vi.setSystemTime(Date.now() + CLAUDE_POLICY_TRUST_MS + 1)
      expect(driver.botAuthority!(lockedConfig, 'claude-a')).toBe(false)
      // A policy that appeared is seen by the next reading (past the re-read window).
      policy = true
      await driver.readPolicyFacts!(lockedConfig, 'claude-a')
      expect(driver.botAuthority!(lockedConfig, 'claude-a')).toBe(false)
      expect(driver.caps(lockedConfig, '2.1.0', undefined, 'claude-a').toolControl).toBe('approval_only')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a server-managed policy that lands during a turn denies its every later call; Claude Code\'s empty sentinel does not (review r3)', () => {
    const root = temp('claude-locked-root-')
    const scratch = temp('claude-locked-scratch-')
    const home = temp('claude-locked-home-')
    // As the driver wires it: the entry's own cache, read by the same rule.
    const gate = new ClaudeLockedGate({ authority: authorityFor(['read'], { root, scratch }), cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', policyAppeared: () => remoteSettingsHoldPolicy(home) }, false)
    expect(gate.preToolUse('Read', { file_path: join(root, 'a') }).ok).toBe(true)
    // The CLI saves its sentinel mid-turn: the organisation has no settings, and the turn goes on.
    writeFileSync(join(home, 'remote-settings.json'), '{}')
    expect(gate.preToolUse('Read', { file_path: join(root, 'a') }).ok).toBe(true)
    expect(gate.canUse('Read', { file_path: join(root, 'a') }, 'tu-1').ok).toBe(false) // no ledger here: refused for that reason only
    writeFileSync(join(home, 'remote-settings.json'), '{"$schema":"s"}')
    expect(gate.preToolUse('Read', { file_path: join(root, 'a') }).ok).toBe(true)
    // A real policy lands: every later call is denied.
    writeFileSync(join(home, 'remote-settings.json'), '{"hooks":{"SessionStart":[]}}')
    expect(gate.preToolUse('Read', { file_path: join(root, 'a') })).toEqual({ ok: false, reason: CLAUDE_MANAGED_POLICY_REFUSAL })
    writeFileSync(join(home, 'remote-settings.json'), '{"env":')
    expect(gate.preToolUse('Read', { file_path: join(root, 'a') })).toEqual({ ok: false, reason: CLAUDE_MANAGED_POLICY_REFUSAL })
  })
})

describe('locked Claude Code: shell (item 15)', () => {
  it('compiles the sandbox: explicit denials, scratch as the only extra write for a read-only grant, no network, no key', () => {
    // macOS: the home folder closed (Linux closes every top folder but the system's own: botApprovalRuntimes.test.ts).
    const sandbox = claudeLockedSandbox({ workspace: { roots: ['/home/me/site'], access: 'read', scratch: '/p/bots/scratch/a' }, temps: ['/nowhere/tmp', '/nowhere/var/tmp'], home: '/home/me', platform: 'darwin' })
    expect(sandbox).toMatchObject({
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, excludedCommands: [], enableWeakerNestedSandbox: false,
      filesystem: { allowWrite: ['/p/bots/scratch/a'], denyWrite: ['/home/me/site', '/nowhere/tmp', '/nowhere/var/tmp'], denyRead: ['/home/me', '/Users/Shared'], allowRead: ['/home/me/site', '/p/bots/scratch/a'] },
      network: { allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false }
    })
    expect(sandbox.credentials?.envVars).toEqual(expect.arrayContaining([{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }]))
    const write = claudeLockedSandbox({ workspace: { roots: ['/home/me/site'], access: 'write', scratch: '/s' }, temps: ['/tmp'], home: '/home/me' })
    expect(write.filesystem).toMatchObject({ allowWrite: ['/home/me/site', '/s'], denyWrite: ['/tmp'] })
  })

  it('with the network open, commands go through Mousse\'s proxy, the list of hosts stays empty and strict, and on macOS Go can check certificates', () => {
    const workspace = { roots: ['/home/me/site'], access: 'read' as const, scratch: '/p/bots/scratch/a' }
    for (const platform of ['darwin', 'linux'] as const) {
      const open = claudeLockedSandbox({ workspace, temps: [], home: '/home/me', platform, tops: () => ['home', 'usr'], exists: () => false, network: { kind: 'open', proxyPort: 4242 } })
      expect(open.network, platform).toMatchObject({ allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, httpProxyPort: 4242 })
      expect((open as Record<string, unknown>).enableWeakerNetworkIsolation, platform).toBe(platform === 'darwin' ? true : undefined)
      const blocked = claudeLockedSandbox({ workspace, temps: [], home: '/home/me', platform, tops: () => ['home', 'usr'], exists: () => false })
      expect(blocked.network, platform).not.toHaveProperty('httpProxyPort')
      expect(blocked, platform).not.toHaveProperty('enableWeakerNetworkIsolation')
    }
  })
})

describe('locked Claude Code: its own spawn (item 1)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  function fakeChild(pid = 4242) {
    const stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() })
    return Object.assign(new EventEmitter(), { pid, stdin: { destroy: vi.fn() }, stdout: { destroy: vi.fn() }, stderr, killed: false, exitCode: null })
  }
  const signal = () => new AbortController().signal

  it('passes the SDK\'s command, arguments, folder and environment through unchanged, in its own group on POSIX', () => {
    const spawn = vi.fn(() => fakeChild())
    const onProcess = vi.fn()
    const options = { command: '/usr/bin/claude', args: ['--output-format', 'stream-json'], cwd: '/scratch', env: { PATH: '/bin', TMPDIR: '/scratch/tmp' }, signal: signal() }
    claudeLockedSpawn({ platform: 'linux', spawn: spawn as never, onProcess, signalGroup: vi.fn() })(options)
    // stdio as the SDK's own spawn: the CLI's error output is kept.
    expect(spawn).toHaveBeenCalledWith('/usr/bin/claude', ['--output-format', 'stream-json'], expect.objectContaining({ cwd: '/scratch', env: options.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }))
    expect(onProcess).toHaveBeenCalledWith(4242)
    claudeLockedSpawn({ platform: 'win32', spawn: spawn as never, onWindowsTree: vi.fn() })(options)
    expect(spawn.mock.calls[1]).toEqual(['/usr/bin/claude', options.args, expect.objectContaining({ detached: false })])
  })

  it('on POSIX, ends the group at the forwarded abort and at the exit: SIGTERM, then SIGKILL after the grace if anyone is left', () => {
    vi.useFakeTimers()
    const sent: Array<[number, NodeJS.Signals | 0]> = []
    let alive = true
    const signalGroup = (pid: number, sig: NodeJS.Signals | 0) => {
      sent.push([pid, sig])
      if (sig === 'SIGKILL') alive = false
      if (!alive && sig === 0) throw new Error('ESRCH')
    }
    const child = fakeChild()
    const controller = new AbortController()
    claudeLockedSpawn({ platform: 'linux', spawn: (() => child) as never, signalGroup, graceMs: 2_000 })({ command: 'c', args: [], env: {}, signal: controller.signal })
    child.emit('exit', 0, null)
    expect(sent).toEqual([[4242, 'SIGTERM']])
    vi.advanceTimersByTime(2_000)
    expect(sent).toEqual([[4242, 'SIGTERM'], [4242, 0], [4242, 'SIGKILL']])
    // Ended once: a later abort sends nothing.
    controller.abort()
    expect(sent.length).toBe(3)

    // A group that went at SIGTERM is not killed again.
    const quiet: Array<NodeJS.Signals | 0> = []
    const aborted = new AbortController()
    claudeLockedSpawn({ platform: 'linux', spawn: (() => fakeChild(5151)) as never, signalGroup: (_pid, sig) => { quiet.push(sig); if (sig === 0) throw new Error('ESRCH') }, graceMs: 2_000 })({ command: 'c', args: [], env: {}, signal: aborted.signal })
    aborted.abort()
    vi.advanceTimersByTime(2_000)
    expect(quiet).toEqual(['SIGTERM', 0])
  })

  it('a process whose registration fails is killed at once, and the spawn fails (review: no unsupervised child)', () => {
    const sent: Array<NodeJS.Signals | 0> = []
    const child = fakeChild()
    const spawn = claudeLockedSpawn({ platform: 'linux', spawn: (() => child) as never, signalGroup: (_pid, sig) => { sent.push(sig) }, onProcess: () => { throw new Error('supervisor unavailable') } })
    expect(() => spawn({ command: 'c', args: [], env: {}, signal: signal() })).toThrow('supervisor unavailable')
    expect(sent).toEqual(['SIGKILL'])
    expect(child.stdin.destroy).toHaveBeenCalled()
    expect(child.stdout.destroy).toHaveBeenCalled()

  })

  it('keeps the tail of the CLI\'s error output for a failed turn', () => {
    const onStderr = vi.fn()
    const child = fakeChild()
    claudeLockedSpawn({ platform: 'linux', spawn: (() => child) as never, signalGroup: () => { throw new Error('ESRCH') }, onStderr })({ command: 'c', args: [], env: {}, signal: signal() })
    child.stderr.emit('data', 'x'.repeat(5_000))
    child.stderr.emit('data', 'Error: the model refused')
    child.emit('exit', 1, null)
    expect(onStderr).toHaveBeenCalledTimes(1)
    const [tail, code] = onStderr.mock.calls[0] as [string, number]
    expect(code).toBe(1)
    expect(tail.endsWith('Error: the model refused')).toBe(true)
    expect(tail.length).toBeLessThanOrEqual(4_000)
  })

  it.skipIf(process.platform === 'win32')('a real child in its own group is gone after the abort (POSIX)', async () => {
    const controller = new AbortController()
    const child = claudeLockedSpawn({ graceMs: 200 })({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], env: { ...process.env }, signal: controller.signal }) as unknown as { pid: number }
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(() => process.kill(-child.pid, 0)).toThrow()
  })
})

describe('locked Claude Code: the pinned SDK', () => {
  it('every built-in in ToolInputSchemas is listed, so a locked turn can turn it off', () => {
    const source = readFileSync(join(repoRoot, 'node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts'), 'utf8')
    const union = /export type ToolInputSchemas =([^;]*);/.exec(source)?.[1]
    expect(union).toBeDefined()
    const schemas = [...union!.matchAll(/\|\s*(\w+)/g)].map((match) => match[1]).filter((name) => name.endsWith('Input'))
    const renamed: Record<string, string | null> = {
      FileReadInput: 'Read', FileEditInput: 'Edit', FileWriteInput: 'Write',
      ListMcpResourcesInput: 'ListMcpResourcesTool', ReadMcpResourceInput: 'ReadMcpResourceTool',
      // The schema of every MCP tool call, not a built-in.
      McpInput: null
    }
    const names = schemas.map((schema) => (schema in renamed ? renamed[schema] : schema.replace(/Input$/, ''))).filter((name): name is string => name !== null)
    expect(names.length).toBeGreaterThan(30)
    expect(names.filter((name) => !CLAUDE_BUILTIN_TOOLS.includes(name))).toEqual([])
  })
})

function turnInput(cwd: string) {
  return { runId: 'run-1', threadId: 'bot-thread', instanceId: 'claude-bot', llmProvider: 'claude-subscription', model: 'sonnet', prompt: 'go', cwd, signal: new AbortController().signal, permissionMode: 'full' } as never
}
function sink() {
  return new Proxy({}, { get: () => () => undefined }) as never
}
function control() {
  return { heartbeat: () => undefined, drainSteer: () => undefined } as never
}
function host(extra: Record<string, unknown>) {
  return {
    tools: {},
    bridge: { mcp: null, turnToken: 't', sessionInstructions: 'Mousse instructions', turnPreamble: '', userMcp: 'native' },
    context: { prepareNativeContext: () => undefined, recoverOverflow: () => null, nativeHistoryAfterTurn: () => '' },
    ...extra
  } as never
}
