/**
 * A bot turn on Claude Code's owner entry, with a fake SDK `query` spy: it loads nothing of the
 * user's Claude Code setup, runs in the bot's files folder with exactly its granted built-ins, and
 * Mousse's `PreToolUse` gate and `canUseTool` decide every call. Interactive turns are untouched.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import type { HookCallback, Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import {
  CLAUDE_BUILTIN_TOOLS,
  CLAUDE_BOT_MAX_TURNS,
  claudeBotOptions,
  ClaudeBotGate,
  claudeBotSandbox,
  claudeBotTools,
  type ClaudeBotTurn
} from '../../src/mms/harness/claude/botTurn'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { ClaudeSubscriptionAdapter } from '../../src/mms/harness/drivers/claudeCode/adapter'
import type { ToolLedger } from '../../src/mms/run/mcp/appTools/types'
import type { NeutralTool } from '../../src/shared/harness/tools'
import type { BotCommandSandbox } from '../../src/shared/bots/personal/authority'
import { botSandboxRefusal, type BotSandboxPolicy, type BotSandboxUnavailable } from '../../src/shared/bots/personal/sandbox'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { noDelivery } from '../../src/mms/orchestrator/DeliveryController'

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
  const serve = () => new ClaudeSubscriptionProviderService(home, new UserQuestionService(), {
    query,
    // Live processes are on: a bot turn without the chat's key (`BotAuthority.warm`) still never takes one.
    live: true,
    runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
    launchConfig: () => ({ binaryPath: binary, env: { USER_VARIABLE: 'from-settings' } })
  })
  return { service: serve(), serve, captured }
}

describe('a bot on the owner\'s own Claude Code entry', () => {
  it('starts a bot without unrelated environment secrets', async () => {
    const secrets = ['GITHUB_TOKEN', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'MY_SECRET']
    for (const name of secrets) vi.stubEnv(name, `planted-${name}`)
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'signin-token')
    const root = temp('claude-clean-root-')
    const scratch = temp('claude-clean-scratch-')
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeBotTurn = { authority: authorityFor(['read'], { root, scratch }), cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    const env = captured.find((options) => options.hooks)!.env!
    for (const name of secrets) expect(env, name).not.toHaveProperty(name)
    expect(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe('0')
    expect(readFileSync(env.CLAUDE_ENV_FILE!, 'utf8')).toMatch(/^unset -v .*\bANTHROPIC_AUTH_TOKEN\b/)
    expect(env.ENABLE_TOOL_SEARCH).toBe('true')
    if (process.platform !== 'win32') expect(env.TMPDIR).toBe(join(scratch, 'tmp'))
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('signin-token')
    expect(env.CLAUDE_CONFIG_DIR).toBe(process.env.CLAUDE_CONFIG_DIR)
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
    const locked: ClaudeBotTurn = { authority: authorityFor(['read'], { root, scratch }), cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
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
    const locked: ClaudeBotTurn = { authority: authorityFor(['read'], { root, scratch }), cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    const env = captured.find((entry) => entry.hooks)!.env!
    expect(env).toMatchObject(choices)
    for (const name of Object.keys(excluded)) expect(env, name).not.toHaveProperty(name)
  })

  it('goes on in a copy of its session after a turn whose end the service before did not see', async () => {
    const root = temp('claude-copy-root-')
    const { service, serve, captured } = ownerService(async () => {})
    const locked: ClaudeBotTurn = { authority: authorityFor(['read'], { root, scratch: temp('claude-copy-scratch-') }), cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    const turn = { threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() }
    await service.chat(turn)
    const next = serve()
    next.commitConversation('bot-thread', 'h1')
    await next.chat({ ...turn, headEntryId: 'h1' })
    expect(captured.filter((options) => options.hooks).at(-1)).toMatchObject({ resume: 'owner-session', forkSession: true, sessionId: expect.any(String) })
  })

  it('runs one query in Claude Code\'s asking mode with the owner\'s sign-in, none of their settings files, and no process of its own to supervise', async () => {
    const root = temp('claude-owner-root-')
    const scratch = temp('claude-owner-scratch-')
    const { service, captured } = ownerService(async () => {})
    const locked: ClaudeBotTurn = { authority: authorityFor(['read'], { root, scratch }), cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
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
    const locked: ClaudeBotTurn = { authority: authorityFor(['read'], { root, scratch }), cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
    await service.chat({ threadId: 'bot-thread', cwd: root, model: 'sonnet', prompt: 'go', locked, onText: vi.fn() })
    const options = captured.find((entry) => entry.hooks)!
    expect(options.settingSources).toEqual([])
    expect(options.env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://proxy.test:8317', ANTHROPIC_AUTH_TOKEN: 'proxy-key' })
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
    const locked: ClaudeBotTurn = { authority, cwd: root, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '', ledger: fakeLedger().ledger }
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

  /** One bot turn through the adapter on the owner's entry; what it was started with. */
  async function turnOf(row: { policy: BotSandboxPolicy; proxy?: () => Promise<{ port: number }> }) {
    const dirs = folders()
    const failed: BotSandboxUnavailable[] = []
    const service = { standaloneWorkspace: () => dirs.scratch, chat: vi.fn(async () => 'done'), configured: () => true }
    const adapter = new ClaudeSubscriptionAdapter(() => service as never, () => null, row.proxy ?? (async () => ({ port: 4242 })))
    await adapter.startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read', 'shell'], dirs, sandboxOf(row.policy, failed)) }))
    const turn = (service.chat.mock.calls[0] as unknown as [{ locked: ClaudeBotTurn }])[0].locked
    const options = claudeBotOptions(turn, { env: {}, mousseTools: false })
    const gate = new ClaudeBotGate({ ...turn, ledger: fakeLedger().ledger }, false)
    return { turn, options, sandbox: (options.settings as { sandbox?: Record<string, unknown> }).sandbox, gate, failed, dirs }
  }

  // Every kind of policy: whether Bash is offered, what sandbox it starts with, what the gate says.
  const rows: Array<{ name: string; policy: BotSandboxPolicy; proxy?: () => Promise<{ port: number }>; bash: boolean; network?: Record<string, unknown>; refusal?: (failed: BotSandboxUnavailable[]) => string; reports?: Partial<BotSandboxUnavailable> }> = [
    { name: 'sandbox off', policy: { kind: 'open', revision: 2 }, bash: true },
    { name: 'held, network blocked', policy: HELD_BLOCKED, bash: true, network: { allowedDomains: [], strictAllowlist: true } },
    { name: 'held, network open', policy: HELD_OPEN, bash: true, network: { allowedDomains: [], strictAllowlist: true, httpProxyPort: 4242 } },
    { name: 'held, network open, proxy fails', policy: HELD_OPEN, proxy: async () => { throw new Error('EADDRINUSE') }, bash: false, refusal: (failed) => botSandboxRefusal(failed[0]!, 'Studio'), reports: { reason: 'start_failed', provider: 'Claude Code' } },
    { name: 'unavailable', policy: { kind: 'unavailable', revision: 1, ...MISSING_SOCAT }, bash: false, refusal: () => botSandboxRefusal(MISSING_SOCAT, 'Studio') }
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
    const service = { standaloneWorkspace: () => dirs.scratch, chat: vi.fn(async () => 'done'), configured: () => true }
    const failed: BotSandboxUnavailable[] = []
    await new ClaudeSubscriptionAdapter(() => service as never, () => null, proxy).startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read'], dirs, sandboxOf(HELD_OPEN, failed)) }))
    const turn = (service.chat.mock.calls[0] as unknown as [{ locked: ClaudeBotTurn }])[0].locked
    expect(claudeBotTools(turn, false).tools).toEqual(['Read'])
    expect(new ClaudeBotGate(turn, false).preToolUse('Bash', { command: 'ls' })).toMatchObject({ ok: false })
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
      // Its sandbox's sockets go in `TMPDIR` on Linux, and a socket's path is at most 107 bytes: never the scratch folder.
      if (process.platform === 'linux' && policy.kind === 'held') expect(Buffer.byteLength(join(options.env!.TMPDIR!, `claude-socks-${'0'.repeat(16)}.sock`))).toBeLessThanOrEqual(76)
      else if (process.platform !== 'win32') expect(options.env?.TMPDIR).toBe(join(dirs.scratch, 'tmp'))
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
    const chat = vi.fn(async (_input: { locked: ClaudeBotTurn }) => 'done').mockRejectedValueOnce(startError)
    const service = { standaloneWorkspace: () => dirs.scratch, chat, configured: () => true }
    const result = await new ClaudeSubscriptionAdapter(() => service as never, () => null).startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read', 'shell'], dirs, sandboxOf(HELD_BLOCKED, failed)) }))
    expect(result.text).toBe('done')
    expect(chat).toHaveBeenCalledTimes(2)
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ provider: 'Claude Code', ...(process.platform === 'linux' ? { reason: 'missing_packages', missing: ['socat'] } : { reason: 'start_failed' }) })
    const again = chat.mock.calls[1]![0].locked
    expect(claudeBotTools(again, false).tools).toEqual(['Read'])
    expect(new ClaudeBotGate(again, false).preToolUse('Bash', { command: 'ls' })).toEqual({ ok: false, reason: botSandboxRefusal(failed[0]!, 'Studio') })

    // Any other failure is the turn's own, and is not tried again.
    const other = vi.fn(async () => 'done').mockRejectedValueOnce(new Error('Claude Code process exited with code 1: rate limited'))
    const plain = { ...service, chat: other }
    await expect(new ClaudeSubscriptionAdapter(() => plain as never, () => null).startTurn(turnInput(dirs.root), sink(), control(), host({ bot: shellAuthority(['read', 'shell'], dirs, sandboxOf(HELD_BLOCKED, failed)) }))).rejects.toThrow('rate limited')
    expect(other).toHaveBeenCalledTimes(1)
    expect(failed).toHaveLength(1)
  })
})

describe('Claude bot turn: launch options and grant gate', () => {
  it('loads nothing of the user\'s setup, runs in cwd, and offers exactly the granted built-ins', async () => {
    vi.stubEnv('SOME_USER_TOKEN', 'secret-from-parent')
    const root = temp('claude-bot-root-')
    const scratch = temp('claude-bot-scratch-')
    const { service, captured } = ownerService(async () => {})
    const authority = authorityFor(['read', 'search'], { root, scratch })
    const locked: ClaudeBotTurn = { authority, cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: 'You are a bot.', ledger: fakeLedger().ledger }
    // A relay the bridge offered is never attached to a bot's turn.
    await service.chat({ threadId: 'bot-thread', cwd: scratch, model: 'sonnet', prompt: 'go', permissionMode: 'full', mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer', relay: { url: 'http://127.0.0.1:1/mcp/relay', revision: 'r1' } }, mcpTurnToken: 'tok', locked, onText: vi.fn() })
    const options = captured.find((entry) => entry.hooks)!
    expect(options.systemPrompt).toEqual({ type: 'custom', prompt: 'You are a bot.', snapshot: false })
    expect(options).toMatchObject({
      cwd: scratch,
      settingSources: [],
      strictMcpConfig: true,
      plugins: [],
      extraArgs: { 'thinking-display': 'summarized' },
      permissionMode: 'default',
      maxTurns: CLAUDE_BOT_MAX_TURNS,
      tools: ['Glob', 'Grep', 'Read', 'ToolSearch']
    })
    expect(CLAUDE_BOT_MAX_TURNS).toBe(300)
    for (const name of ['allowDangerouslySkipPermissions', 'additionalDirectories', 'allowedTools', 'sandbox', 'resume']) expect(options, name).not.toHaveProperty(name)
    expect(options.mcpServers).toEqual({})
    expect(registered.get(options)).toEqual({ mousse: expect.objectContaining({ type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer bearer' } }) })
    expect(options.disallowedTools).toEqual(CLAUDE_BUILTIN_TOOLS.filter((name) => !['Glob', 'Grep', 'Read', 'ToolSearch'].includes(name)))
    expect(options.disallowedTools).toEqual(expect.arrayContaining(['Agent', 'Bash', 'Edit', 'Write', 'TodoWrite', 'Skill', 'CronCreate', 'Workflow', 'Monitor']))
    const env = options.env ?? {}
    expect(env.SOME_USER_TOKEN).toBeUndefined()
    expect(env.USER_VARIABLE).toBeUndefined()
    if (process.platform !== 'win32') expect(env.TMPDIR).toBe(join(scratch, 'tmp'))
  })

  it('PreToolUse denies what the grant does not hold and asks for the rest; canUseTool decides again', async () => {
    const root = temp('claude-bot-root-')
    const scratch = temp('claude-bot-scratch-')
    const outside = temp('claude-bot-outside-')
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    const { rows, ledger } = fakeLedger()
    const decisions: Record<string, unknown> = {}
    const { service } = ownerService(async (options) => {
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
    const locked: ClaudeBotTurn = { authority: authorityFor(['read', 'search'], { root, scratch }), ledger, cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '' }
    await service.chat({ threadId: 'bot-thread', cwd: scratch, model: 'sonnet', prompt: 'go', mcp: { url: 'http://127.0.0.1:1/mcp', token: 'bearer' }, mcpTurnToken: 'tok', locked, onText: vi.fn() })
    const denied = (value: unknown) => (value as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision === 'deny'
    const asked = (value: unknown) => (value as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision === 'ask'
    for (const key of ['readOutside', 'grepOutside', 'globOutside', 'globEscape', 'globUp', 'unknown', 'notGranted', 'shell', 'mousseRefused', 'userMcp']) expect(denied(decisions[key]), key).toBe(true)
    for (const key of ['readInside', 'mousse']) expect(asked(decisions[key]), key).toBe(true)
    expect(decisions.mousse).toMatchObject({ hookSpecificOutput: { updatedInput: { limit: 5, _mousse_turn: 'tok' } } })
    expect(decisions.canReadOutside).toMatchObject({ behavior: 'deny' })
    expect(decisions.canReadInside).toMatchObject({ behavior: 'allow' })
    expect(decisions.canUnknown).toMatchObject({ behavior: 'deny' })
    expect(rows.map((row) => row.name)).toEqual(['Read'])
  })

  it('a bot never reaches the person: a call outside the grant is denied, never asked', async () => {
    const root = temp('claude-bot-root-')
    const scratch = temp('claude-bot-scratch-')
    const questions = vi.spyOn(UserQuestionService.prototype, 'requestAnswers')
    const { service } = ownerService(async (options) => {
      await canUse(options, 'Bash', { command: 'rm -rf /' })
      await canUse(options, 'AskUserQuestion', { questions: [{ question: 'ok?' }] })
    })
    await service.chat({ threadId: 'bot-thread', cwd: scratch, model: 'sonnet', prompt: 'go', locked: { authority: authorityFor(['read'], { root, scratch }), cwd: scratch, commands: { kind: 'unavailable', refusal: 'No commands here.' }, temps: [], systemPrompt: '' }, onText: vi.fn() })
    expect(questions).not.toHaveBeenCalled()
  })

  it('runs through the grant gate in its files folder and in Ask without user integrations', async () => {
    const root = temp('claude-bot-root-')
    const scratch = temp('claude-bot-scratch-')
    const files = temp('claude-owner-files-')
    const service = { standaloneWorkspace: () => scratch, chat: vi.fn(async () => 'done'), configured: () => true }
    const integrations = { resolve: vi.fn(async () => ({ mcpServers: { github: {} }, warnings: [] })) }
    const owner = new ClaudeSubscriptionAdapter(() => service as never, () => integrations as never)
    const bot = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1', role: 'activation', sandbox: sandboxOf(),
      permissions: { tools: ['read'], appTools: [], mcp: [], skills: [], workspace: { roots: [root], access: 'read', scratch, files } },
      waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null
    })
    await owner.startTurn(turnInput(root), sink(), control(), host({ bot }))
    const input = (service.chat.mock.calls[0] as unknown as [{ cwd: string; permissionMode: string; locked: ClaudeBotTurn; integrations?: unknown; systemPromptAppend?: string }])[0]
    expect(input.permissionMode).toBe('ask')
    expect(input.locked).toMatchObject({ cwd: files, systemPrompt: 'Mousse instructions' })
    expect(input.locked.authority).toBe(bot)
    expect(input.cwd).toBe(files)
    expect(input.integrations).toBeUndefined()
    expect(integrations.resolve).not.toHaveBeenCalled()
  })
})

describe('Claude bot turn: shell sandbox', () => {
  it('compiles the sandbox: explicit denials, scratch as the only extra write for a read-only grant, no network, no key', () => {
    const sandbox = claudeBotSandbox({ workspace: { roots: ['/home/me/site'], access: 'read', scratch: '/p/bots/scratch/a' }, temps: ['/nowhere/tmp', '/nowhere/var/tmp'], home: '/home/me', platform: 'darwin' })
    expect(sandbox).toMatchObject({
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, excludedCommands: [], enableWeakerNestedSandbox: false,
      filesystem: { allowWrite: ['/p/bots/scratch/a'], denyWrite: ['/home/me/site', '/nowhere/tmp', '/nowhere/var/tmp'], denyRead: ['/home/me', '/Users/Shared'], allowRead: ['/home/me/site', '/p/bots/scratch/a'] },
      network: { allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false }
    })
    expect(sandbox.credentials?.envVars).toEqual(expect.arrayContaining([{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }]))
    const write = claudeBotSandbox({ workspace: { roots: ['/home/me/site'], access: 'write', scratch: '/s' }, temps: ['/tmp'], home: '/home/me' })
    expect(write.filesystem).toMatchObject({ allowWrite: ['/home/me/site', '/s'], denyWrite: ['/tmp'] })
  })

  it('with the network open, commands go through Mousse\'s proxy, the list of hosts stays empty and strict, and on macOS Go can check certificates', () => {
    const workspace = { roots: ['/home/me/site'], access: 'read' as const, scratch: '/p/bots/scratch/a' }
    for (const platform of ['darwin', 'linux'] as const) {
      const open = claudeBotSandbox({ workspace, temps: [], home: '/home/me', platform, tops: () => ['home', 'usr'], exists: () => false, network: { kind: 'open', proxyPort: 4242 } })
      expect(open.network, platform).toMatchObject({ allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, httpProxyPort: 4242 })
      expect((open as Record<string, unknown>).enableWeakerNetworkIsolation, platform).toBe(platform === 'darwin' ? true : undefined)
      const blocked = claudeBotSandbox({ workspace, temps: [], home: '/home/me', platform, tops: () => ['home', 'usr'], exists: () => false })
      expect(blocked.network, platform).not.toHaveProperty('httpProxyPort')
      expect(blocked, platform).not.toHaveProperty('enableWeakerNetworkIsolation')
    }
  })
})

describe('Claude bot turn: the pinned SDK', () => {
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
  return { heartbeat: () => undefined, delivery: noDelivery() } as never
}
function host(extra: Record<string, unknown>) {
  return {
    tools: {},
    bridge: { mcp: null, turnToken: 't', sessionInstructions: 'Mousse instructions', turnPreamble: '', userMcp: 'native' },
    ...extra
  } as never
}
