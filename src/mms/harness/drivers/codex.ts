import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { InstallOwner } from '../../../shared/harness/status'
import type { CodexModelRoute } from '../../../shared/harness/modelRoute'
export { codexModelRouteView } from '../vendors/codex/routeRuntime'
import type { HarnessCaps } from '../../../shared/harness/types'
import type { PermissionLimits } from '../../../shared/permissionMode'
import type { ProviderLoginResult } from '../../../shared/providerAuth'
import { CODEX_INSTANCE_ID } from '../../../shared/providerInstances'
import { cliLaunch, type StoredCliConfig } from '../cliConfig'
import { spawnCodexAppServer, type CodexLaunch, type CodexProcess } from '../vendors/codex/CodexAppServerClient'
import { codexEnvironment, codexProviderDir, CodexProviderService } from '../vendors/codex/CodexProviderService'
import type { LoginSession } from '../../providers/LoginSession'
import { CODEX_CAPABILITIES, CodexAdapter } from './codex/adapter'
import { cliNames, ownedLaunchEnv, ownedUserArgs, ownedUserEnv } from '../env'
import { telemetryOf } from '../telemetry'
import { reportedUsageWindows, snapshotPlan, snapshotResets, usageWindows } from '../vendors/codex/rateLimits'
import { decodeInstanceConfig, packageVersionCommand, realPathOf, type AuthReading, type DriverContext, type DriverRuntime, type HarnessDriver, type InstanceConfig, type RuntimeUsage } from '../driver'
import { createManagedCodexRuntime, managedCodexDir } from '../vendors/codex/managedRuntime'
import { threadWorkspaceFolder } from '../threadWorkspace'
import { codexModelRouteView, ROUTE_METHOD_LABEL, routeAuthReading, routeLimitReset, routeProxyKey, routeUsage, type UsageProxyKeys } from '../vendors/codex/routeRuntime'
import { ownedHomeProblem } from '../ownedHome'
import { ptyAvailable, redactSignIn, runInPty, terminalText, transcriptLinks, type PtyRun, type PtySpawn } from '../pty'
import { recordHarnessSpawn, runHarness } from '../spawn'
import { CODEX_NATIVE_TOOLS } from '../vendors/codex/botApprovals'
import { codexBotSandboxSupport } from '../vendors/codex/botSandbox'
import { CODEX_DIRECT_FACTS } from '../oneShot/routes'
import type { OneShotRouteDecision } from '../oneShot/route'
import { codexSettingsFile } from '../vendors/codex/codexConfigFile'

/** Direct request with no tools (`runCodexDirectOneShot` on OpenAI ChatGPT, `runCodexResponsesOneShot` on managed ChatGPT plan and custom routes). */
const CODEX_DIRECT_ROUTE: OneShotRouteDecision = Object.freeze({ route: Object.freeze({ id: 'codex:direct' as const, facts: CODEX_DIRECT_FACTS }) })

export const CODEX_CAPS: HarnessCaps = Object.freeze({
  ...CODEX_CAPABILITIES,
  contextUsage: 'reported',
  // Codex asks Mousse before each tool under the approval policy Mousse sets.
  toolControl: 'approval_only',
  botControl: 'approvals',
  autoPermissionMode: false,
  budgets: 'unsupported',
  spendLimits: 'unsupported'
})

const SIGN_IN_COMMAND = 'codex login'

/**
 * The terminal command that signs an instance with its own home in, the home passed as `CODEX_HOME`
 * (and `CODEX_SQLITE_HOME`, as Mousse's own processes have it). On Windows it runs through `cmd /c`,
 * which works the same pasted into Command Prompt or PowerShell and leaves the terminal's own
 * environment unchanged; each value is quoted so `&` or `^` in the path stay text. A path with `%`
 * or `"` cannot be quoted for `cmd` (`%` expands inside quotes): there is no command to copy then,
 * and the caller says what to set instead. The terminal's own variables (a key, another route) are
 * not cleaned: Mousse's in-app sign-in is the one that runs on a closed environment.
 */
export function codexSignInCommand(home: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!home) return SIGN_IN_COMMAND
  if (platform === 'win32') {
    if (/[%"]/.test(home)) return undefined
    return `cmd /c "set "CODEX_HOME=${home}"&& set "CODEX_SQLITE_HOME=${home}"&& codex login --device-auth"`
  }
  const quoted = `'${home.replace(/'/g, `'\\''`)}'`
  return `CODEX_HOME=${quoted} CODEX_SQLITE_HOME=${quoted} codex login --device-auth`
}

/** The same sign-in as steps, for a home whose path has no command to copy (`codexSignInCommand`). */
export function codexSignInSteps(home: string): string {
  return `set CODEX_HOME and CODEX_SQLITE_HOME to ${home}, then run codex login --device-auth`
}

/** How long a sign-in may take before Mousse ends it: a little after the one-time code expires (15 minutes). */
export const CODEX_SIGN_IN_TIMEOUT_MS = 16 * 60_000

/** How long a terminal that printed its success may take to exit before it is ended (it is writing its files). */
export const CODEX_SUCCESS_GRACE_MS = 5_000

/** The terminal is made wide so a long link is printed on one line. */
const SIGN_IN_COLUMNS = 1000

/** What Mousse tells the user when Codex says it signed in but the home does not hold the sign-in. */
export const CODEX_NOT_STORED_MESSAGE =
  'Codex did not store the sign-in in this account\'s home. If Codex keeps its sign-in in the operating system\'s credential store, set `cli_auth_credentials_store = "file"` in the config.toml of that home, then sign in again.'

/** How long the dialog waits for a code before it says what to do instead (the command to copy). */
export const CODEX_NO_CODE_NOTICE_MS = 30_000

/** What Codex's device sign-in link looks like: the device page, never an update or install notice. */
const DEVICE_LINK = /\/codex\/device\b/i
/** A line that is only a one-time code: letters and digits, hyphenated or with a digit, never a plain word. */
const CODE_LINE = /^(?=.*[-0-9])[A-Za-z0-9-]{4,24}$/

/**
 * The link and one-time code of Codex's device sign-in, read from the terminal's output: the device
 * link under the last "Open this link" and the code under "Enter this one-time code" (on that line or
 * the next one), each only once its line is complete (a half-printed code is never shown). A cursor
 * move counts as a line break, as a terminal that redraws instead of printing lines needs. Only a
 * link to the device page counts, so a notice or an earlier link is never taken for it.
 */
export function codexDeviceCode(transcript: string): { url: string; userCode: string } | undefined {
  const text = terminalText(transcript.replace(/\x1b\[[0-9;]*[HfdEBFG]/g, '\n')).replace(/\r\n?/g, '\n')
  // The last line has no end yet: it may be half printed.
  const lines = text.split('\n').slice(0, -1)
  let step = -1
  lines.forEach((line, index) => {
    if (/open this link/i.test(line)) step = index
  })
  if (step < 0) return undefined
  let url: string | undefined
  let codeAt = -1
  for (let index = step; index < lines.length; index += 1) {
    url ??= transcriptLinks(lines[index]!).find((link) => DEVICE_LINK.test(link))
    if (url && /one-time code/i.test(lines[index]!)) {
      codeAt = index
      break
    }
  }
  if (!url || codeAt < 0) return undefined
  const inline = lines[codeAt]!.replace(/^.*one-time code/i, '').trim()
  if (CODE_LINE.test(inline)) return { url, userCode: inline }
  const next = lines.slice(codeAt + 1).find((line) => line.trim())?.trim()
  return next && CODE_LINE.test(next) ? { url, userCode: next } : undefined
}

/**
 * What Codex cannot enforce. Auto-accept edits needs `untrusted` + read-only to apply a patch after
 * Mousse accepts it while a mutating command still waits for Mousse's answer. That is proven only by
 * a recorded app-server exchange of both halves, and none is recorded yet (capturing one needs a
 * signed-in Codex account), so Codex does not offer the mode: a thread set to it asks about edits
 * as well, and the composer says so. Add the two fixtures, then remove this limit.
 */
export const CODEX_PERMISSION_LIMITS: PermissionLimits = Object.freeze({
  // Full access is Codex's own full-access profile: `never` ask and no sandbox (`codexTurnPolicy`).
  sandboxOffInFull: true,
  unavailable: Object.freeze({ accept_edits: 'Codex cannot auto-accept edits while asking for commands' })
})

/** An added instance with its own home: the command that signs it in, and whether Mousse can do it. */
interface OwnedSignIn {
  /** Absent when the home's path cannot be quoted for a command to copy (`codexSignInCommand`). */
  command: string | undefined
  inApp: boolean
}

function readAuth(service: CodexProviderService, status: Awaited<ReturnType<CodexProviderService['status']>>, owned?: OwnedSignIn): AuthReading {
  if (service.customRoute()) return routeAuthReading(service, status)
  const methodLabel = 'ChatGPT sign-in'
  switch (status.state) {
    case 'connected': {
      const account = service.account()
      return { state: 'signed_in', methodLabel, ...(account?.label ? { account: { label: account.label } } : {}), ...(account?.subject ? { subject: account.subject } : {}) }
    }
    case 'signed_out':
    case 'disconnected':
      // Signed in from Mousse: the Sign in button, with the command to copy kept beside it as the fallback.
      if (owned)
        return {
          state: 'signed_out',
          methodLabel,
          message: owned.inApp
            ? 'Not signed in. Choose Sign in to sign this account in.'
            : owned.command
              ? 'Not signed in. Run the command below in a terminal, then check again.'
              : 'Not signed in. Mousse cannot open a sign-in terminal here, and this account\'s folder name has a character that cannot go in a copied command. Move the Mousse profile to a folder without % or " in its path, or sign in on a computer where Mousse can open a terminal.',
          ...(owned.command ? { signInCommand: owned.command } : {}),
          ...(owned.inApp ? { canSignIn: true } : {})
        }
      // The user's own home: Codex's browser sign-in from Mousse (`service.login`), with `codex login` kept as the fallback.
      // A Codex signed in with an API key keeps saying so: signing in replaces that sign-in with ChatGPT.
      return {
        state: 'signed_out',
        methodLabel,
        message: status.state === 'signed_out' && status.message && /without a ChatGPT account/.test(status.message) ? status.message : 'Not signed in. Choose Sign in to sign in.',
        signInCommand: SIGN_IN_COMMAND,
        canSignIn: true
      }
    default:
      return { state: 'unknown', methodLabel, ...(status.message ? { message: status.message } : {}) }
  }
}

/**
 * The plan's limits as Codex reports them to the user's own sign-in (the same numbers the CLI
 * shows). When Codex cannot be asked now, the last snapshot it sent stands in and says so. An
 * entry on a route reads them through the route's CLIProxyAPI, when it is one (`routeUsage`).
 */
async function readUsage(service: CodexProviderService, signal: AbortSignal, proxyKeys?: UsageProxyKeys): Promise<RuntimeUsage> {
  if (service.customRoute()) return routeUsage(service.agreedRoute()?.baseUrl, proxyKeys, signal)
  if (!service.account()?.email) await service.status().catch(() => undefined)
  const account = service.account()
  const signedInAs = account?.email
    ? { email: account.email, ...(account.workspaceId ? { organization: account.workspaceId } : {}) }
    : undefined
  const limits = await service.rateLimits(signal)
  const windows = limits.live ? usageWindows(limits.snapshot) : reportedUsageWindows(limits.snapshot, Date.now())
  if (!windows.length) return { status: 'unavailable', windows: [], message: 'Codex reported no usage limits for this plan.' }
  return {
    status: 'available',
    windows,
    ...(snapshotPlan(limits.snapshot) ? { plan: snapshotPlan(limits.snapshot) } : {}),
    ...(snapshotResets(limits.snapshot) ? { resets: snapshotResets(limits.snapshot) } : {}),
    ...(signedInAs ? { signedInAs } : {}),
    ...(limits.live ? {} : { message: "Codex couldn't be reached.", staleReason: 'read_failed' as const, readAt: new Date(limits.at).toISOString() })
  }
}

/**
 * Codex's own config: `setup` (absent = `existing`, so the built-in entry is unchanged). A managed
 * entry always runs in its private home. An entry on the user's own Codex CLI may have one (another
 * account, signed in from Mousse); the built-in `codex` entry never does, whatever was stored.
 */
export function decodeCodexConfig(raw: Record<string, unknown> | undefined, instanceId?: string): InstanceConfig {
  const managed = raw?.setup === 'managed'
  const config = decodeInstanceConfig(raw, { privateHome: true })
  const modelRoute = decodeModelRoute(raw?.modelRoute)
  // A managed entry runs in its private home, on its ChatGPT plan or the provider its own config.toml offers.
  if (managed) return { ...config, setup: 'managed', home: 'private', ...(modelRoute ? { modelRoute } : {}) }
  if (instanceId === CODEX_INSTANCE_ID) config.home = 'default'
  return { ...config, ...(raw?.setup === 'existing' ? { setup: 'existing' as const } : {}), ...(modelRoute ? { modelRoute } : {}) }
}

/** A stored model route; anything else is ChatGPT. */
function decodeModelRoute(raw: unknown): CodexModelRoute | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { kind, table, baseUrl } = raw as Record<string, unknown>
  return kind === 'custom' && typeof table === 'string' && table && typeof baseUrl === 'string' && baseUrl ? { kind, table, baseUrl } : undefined
}

/**
 * The command that updates a Codex its owner installed. Homebrew has a cask and a formula both
 * named `codex`: the one the executable comes from is upgraded. Nix and mise pin their versions in
 * the user's own configuration, so Mousse has no command for them.
 */
export function codexUpdateCommand(owner: InstallOwner, _pkg?: string, path?: string): string | undefined {
  switch (owner) {
    // The standalone installer's Codex reinstalls itself from OpenAI's install script.
    case 'standalone':
      return 'codex update'
    case 'npm':
      return 'npm install -g @openai/codex@latest'
    case 'pnpm':
      return 'pnpm add -g @openai/codex@latest'
    case 'yarn':
      return 'yarn global add @openai/codex@latest'
    case 'bun':
      return 'bun add -g @openai/codex@latest'
    case 'volta':
      return 'volta install @openai/codex@latest'
    case 'brew':
      return path && isCask(path) ? 'brew upgrade --cask codex' : 'brew upgrade codex'
    case 'winget':
      return 'winget upgrade --id OpenAI.Codex --exact --source winget --silent --accept-source-agreements --accept-package-agreements --disable-interactivity'
    case 'scoop':
      return 'scoop update codex'
    case 'choco':
      return 'choco upgrade codex -y'
    default:
      return undefined
  }
}

/**
 * The command that installs Codex `version` ("Go back to"): the package managers only. `codex update` takes no
 * version, and Homebrew, WinGet, Scoop and Chocolatey are not offered an older one here.
 */
export function codexInstallVersionCommand(owner: InstallOwner, version: string): string | undefined {
  return packageVersionCommand(owner, '@openai/codex', version)
}

function isCask(path: string): boolean {
  return [path, realPathOf(path)].some((candidate) => candidate?.replace(/\\/g, '/').toLowerCase().includes('/caskroom/'))
}

/**
 * `codex update` updates the standalone install under the CODEX_HOME it reads: the home the
 * executable sits in (`<home>/packages/standalone/...`), never a private home Mousse gave the entry.
 */
export function codexUpdateEnv(owner: InstallOwner, path: string): Record<string, string> | undefined {
  if (owner !== 'standalone') return undefined
  const target = realPathOf(path) ?? path
  const match = /^(.*?)[\\/]packages[\\/]standalone[\\/]/i.exec(target)
  return match?.[1] ? { CODEX_HOME: match[1] } : undefined
}

export interface CodexDriverOptions {
  /** The profile's service for the built-in `codex` instance (shared with usage and Settings). */
  builtIn: () => CodexProviderService
  /** A managed entry's runtime (default: Mousse's own download and ChatGPT sign-in). */
  managed?: (context: DriverContext) => DriverRuntime
  /** Test seam: whether a sign-in terminal runs here, and the terminal it runs in (default: `node-pty`). */
  pty?: { available: () => boolean; spawn?: PtySpawn }
  /** Test seam: how long a sign-in may take (default `CODEX_SIGN_IN_TIMEOUT_MS`). */
  signInTimeoutMs?: number
  /** Test seam: how long the dialog waits for a code before it says what to do instead (default `CODEX_NO_CODE_NOTICE_MS`). */
  noCodeNoticeMs?: number
  /** Test seam: starts the app-server of an added instance (default: the real process). */
  launch?: (launch: CodexLaunch) => CodexProcess
  /** Test seam: the platform the sign-in command is written for (default `process.platform`). */
  platform?: NodeJS.Platform
  /** The proxy management keys saved in Mousse (shared with Claude's usage), for an entry whose route is a CLIProxyAPI. */
  proxyKeys?: () => UsageProxyKeys | undefined
}

/** The service of each added instance and the runtimes using it (`codexDriver`). */
interface OwnedService {
  service: CodexProviderService
  home: string | undefined
  /** Holds the newest runtime's context, which the service reads at every use: replace `current.context`, never the holder. */
  current: { context: DriverContext }
  users: number
}

/**
 * Codex through `codex app-server`. The built-in entry signs in on the user's own home with Codex's
 * app-server browser sign-in (an older Codex: the terminal `codex login`, then a check); a managed
 * entry (`setup: managed`) runs Mousse's pinned Codex in its own home and signs in with ChatGPT in
 * Mousse (`codex/managedRuntime.ts`). Any other added entry runs the user's own Codex CLI: with a
 * home of its own (another account) it signs in and out there from Mousse with Codex's own device
 * sign-in; on the user's home it runs as the built-in does.
 */
/**
 * A reader of the plan's limits through the user's own Codex CLI (the program the built-in entry
 * would run) and its stored sign-in. It ignores the built-in entry's signed-out flag (that entry may
 * be removed while the managed one uses the same account), keeps its settings in the managed entry's
 * state folder, and only ever reads the account and its limits.
 */
export function userCodexLimitsReader(
  context: Pick<DriverContext, 'profileHome' | 'questions' | 'stateDir' | 'instanceId'>,
  program: () => string | undefined,
  launch: (launch: CodexLaunch) => CodexProcess = spawnCodexAppServer
): CodexProviderService {
  return new CodexProviderService(context.profileHome, context.questions, {
    findBinary: program,
    launch: (spec) => {
      recordHarnessSpawn({ instanceId: context.instanceId, purpose: 'usage-limits', command: spec.binary, args: spec.args, env: spec.env })
      return launch(spec)
    }
  }, {
    dir: join(context.stateDir, 'user-codex-limits'),
    launch: () => ({}),
    signedOut: () => false
  })
}

export function codexDriver(options: CodexDriverOptions): HarnessDriver {
  /**
   * A managed entry, which may read its plan's limits through the user's own Codex CLI and its stored
   * sign-in (same ChatGPT account only). Its own Codex has no ChatGPT login to ask, and the profile's
   * built-in entry may be removed or signed out, so a reader of its own does it: it only reads the
   * account and its limits, never runs a turn, and its settings stay in the entry's state folder.
   */
  function managedRuntime(context: DriverContext): DriverRuntime {
    let reader: CodexProviderService | undefined
    const userCodex = () => (reader ??= userCodexLimitsReader(context, () => options.builtIn().programPath()))
    const runtime = createManagedCodexRuntime(context, { userCodex, ...(options.proxyKeys ? { proxyKeys: options.proxyKeys } : {}) })
    return {
      ...runtime,
      stop: async () => {
        const results = await Promise.allSettled([reader?.stop(), runtime.stop?.()])
        const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failed.length) throw new AggregateError(failed.map((result) => result.reason), 'Codex runtimes could not be stopped')
      }
    }
  }

  /**
   * The service of each added instance, kept across the runtimes a config change rebuilds: one
   * service, and so one writer, per instance's settings file, and a sign-in running when its own
   * executable prompt saves a path goes on. It reads the newest runtime's context, and stops when
   * the last runtime using it stops. A new home gets a new service; the old one stops writing.
   */
  const owned = new Map<string, OwnedService>()
  /** The newest runtime's adapter of each entry: the Codex a bot's sandbox probe starts (`botSandbox`). */
  const adapters = new Map<string, CodexAdapter>()
  const platform = options.platform ?? process.platform
  return {
    kind: 'codex',
    label: 'Codex',
    binaryNames: cliNames('codex'),
    latestVersion: { kind: 'npm', package: '@openai/codex' },
    brewName: 'codex',
    multiInstance: true,
    privateHome: true,
    // A managed entry always has a home of its own; an entry on the user's own Codex CLI may (another account).
    privateHomeFor: (config) => (config.setup === 'managed' ? 'required' : 'allowed'),
    canInstall: true,
    customModels: true,
    // Thread titles, branch names, pull request drafts, commit messages (`oneShotTransport`). Every Codex entry runs
    // them as one direct request with no tools: ChatGPT sign-in on OpenAI's provider via `openai-codex-responses`, and
    // managed ChatGPT plan entries or custom model routes via `openai-responses`.
    oneShotRoute: () => CODEX_DIRECT_ROUTE,
    methodLabel: (config) => (config.modelRoute ? ROUTE_METHOD_LABEL : 'ChatGPT sign-in'),
    settingsFile: codexSettingsFile,
    // Codex forks a loaded thread when its bearer changes, so the bearer is kept after turns proven drained.
    mcpTurnBinding: 'drained_turn',
    userMcp: 'native',
    // Codex has no approval request for MCP tools Mousse handles: the relay asks through its cards.
    relay: { approvals: 'mousse' },
    // Codex passes MCP image content to the model; the ChatGPT models it runs read images.
    mcpImageResults: true,
    // Codex's analytics switch, a config override on the command line (the managed runtime's wire
    // test saw nothing sent with it). Never written to the home's config.toml.
    telemetryOff: () => ({ args: ['-c', 'analytics.enabled=false'] }),
    decodeConfig: decodeCodexConfig,
    // `codex login status` reads the sign-in without starting the app-server. Only a ChatGPT one counts: Mousse never
    // runs Codex on its API key. Its words were seen on codex 0.180.0; others leave the answer open.
    computerSignIn: async ({ env, findBinary, signal }) => {
      const launch = cliLaunch(findBinary())
      if (!launch) return 'not_installed'
      const result = await runHarness({ ...env, env: codexEnvironment(env.env) }, 'auth', launch.command, [...launch.args, ...(env.enforcedArgs ?? []), 'login', 'status'], { timeoutMs: 15_000, signal })
      const said = `${result.stdout}\n${result.stderr}`
      if (result.code === 0 && /^Logged in using ChatGPT/m.test(said)) return 'signed_in'
      return /^Not logged in|^API key configured|^Logged in using an API key/m.test(said) ? 'signed_out' : 'unknown'
    },
    // The user's own Codex (the built-in entry), an added entry's service, and a managed entry's.
    standaloneWorkspaces: ({ profileHome, stateDir }, threadId) => [codexProviderDir(profileHome), stateDir, managedCodexDir(stateDir)].map((base) => threadWorkspaceFolder(base, threadId)),
    caps: () => CODEX_CAPS,
    // Its sandbox holds a bot's commands as the owner set it (`codexBotSandbox`): probed through the entry's own Codex
    // and environment, as its runtime would start it now.
    botSandbox: (_config, _env, instanceId) => codexBotSandboxSupport({ platform, program: instanceId ? adapters.get(instanceId)?.botSandboxProgram() : undefined }),
    nativeToolNames: (neutral) => CODEX_NATIVE_TOOLS[neutral] ?? [],
    updateCommand: codexUpdateCommand,
    installVersionCommand: codexInstallVersionCommand,
    updateEnv: codexUpdateEnv,
    create(context: DriverContext): DriverRuntime {
      const runtime = createRuntime(context)
      if (runtime.adapter instanceof CodexAdapter) adapters.set(context.instanceId, runtime.adapter)
      return runtime
    }
  }

  /** A runtime of the entry `context` describes: managed, the built-in one, or another entry on the user's own Codex. */
  function createRuntime(context: DriverContext): DriverRuntime {
    // A managed entry keeps its own runtime and ChatGPT sign-in.
    if (context.config.setup === 'managed') return options.managed ? options.managed(context) : managedRuntime(context)
    if (context.builtIn) {
      const service = options.builtIn()
      return {
        ...serviceRuntime(service),
        validateLaunch: (patch) => service.validateLaunch(patch),
        launchChanged: () => service.launchChanged(),
        auth: async ({ force }) => readAuth(service, await service.status({ force })),
        signIn: (session, cwd) => service.login(session, cwd),
        signOut: () => service.logout(),
        // The profile owns the built-in service and stops it.
        stop: () => {}
      }
    }
    return ownedRuntime(context)
  }

  /** What every Codex runtime does with its service: turns, listings, usage, refresh. */
  function serviceRuntime(service: CodexProviderService): Pick<DriverRuntime, 'adapter' | 'configured' | 'configuredProvider' | 'llmProvider' | 'models' | 'modelsRefreshedAt' | 'usage' | 'useLimitReset' | 'usageProxyKey' | 'permissionLimits' | 'refreshModels' | 'commitConversation' | 'forgetConversation' | 'forgetThread' | 'compactConversation' | 'oneShotTransport' | 'imageModels' | 'generateImage' | 'releaseExecutable' | 'holdExecutable' | 'modelRoute' | 'modelRouteChanged' | 'warm' | 'subjectUnsure'> {
    return {
      // An email names no ChatGPT workspace: Codex could not say which one it uses.
      subjectUnsure: (subject) => /^chatgpt:[^:]*@/.test(subject),
      adapter: new CodexAdapter(() => service),
      configured: () => service.configured(),
      configuredProvider: () => service.configuredProvider(),
      llmProvider: () => service.llmProvider(),
      models: () => service.models(),
      modelsRefreshedAt: () => service.modelsRefreshedAt(),
      usage: (signal) => readUsage(service, signal, options.proxyKeys?.()),
      usageProxyKey: routeProxyKey(() => service.agreedRoute()?.baseUrl, () => options.proxyKeys?.()),
      // The user's own Codex: its reset credits are its own account's; on a route to a CLIProxyAPI, the proxy's ChatGPT sign-in's.
      useLimitReset: (creditId, signal) => (service.customRoute() ? routeLimitReset(service.agreedRoute()?.baseUrl, options.proxyKeys?.(), creditId, signal) : service.consumeResetCredit(creditId, signal)),
      permissionLimits: () => CODEX_PERMISSION_LIMITS,
      refreshModels: async () => {
        await service.status()
        await service.refreshModels()
      },
      commitConversation: (threadId, headEntryId) => service.commitConversation(threadId, headEntryId),
      forgetConversation: (threadId) => service.forgetConversation(threadId),
      forgetThread: (threadId, sessionIds) => service.forgetThread(threadId, sessionIds),
      // Codex compacts with no focus of its own.
      compactConversation: (request) => service.compactConversation(request.threadId, request.headEntryId, request.instanceId, request.signal),
      oneShotTransport: (spec) => service.oneShotTransport(spec),
      imageModels: () => service.imageModels(),
      generateImage: (spec, signal) => service.generateImage(spec, signal),
      // Codex's app-server stays open between turns and holds codex.exe; an update needs it closed.
      releaseExecutable: () => service.stopAll('Codex is being updated.'),
      // No new app-server while the update replaces codex.exe: it would hold the files again.
      holdExecutable: (held) => service.holdExecutable(held),
      modelRoute: () => codexModelRouteView(service.agreedRoute(), service.codexHome()),
      modelRouteChanged: () => service.modelRouteChanged(),
      warm: () => service.warm()
    }
  }

  /**
   * An added entry on the user's own Codex CLI. With a home of its own it is another account: every
   * process of it (status checks, turns, the sign-in and the sign-out) runs with its own
   * `CODEX_HOME` and without any credential from Mousse's environment or its own settings
   * (`ownedLaunchEnv`), and Mousse signs it in with `codex login --device-auth` and out with
   * `codex logout` there. On the user's home it runs as the built-in does, with Codex's browser sign-in.
   */
  function ownedRuntime(context: DriverContext): DriverRuntime {
    const privateHome = context.env.home
    const signInCommand = codexSignInCommand(privateHome, platform)
    const ptyRuns = () => (options.pty ? options.pty.available() : ptyAvailable())
    if (privateHome && !ownedHomeProblem(privateHome, context.profileHome)) mkdirSync(privateHome, { recursive: true, mode: 0o700 })
    let entry = owned.get(context.instanceId)
    if (entry && entry.home !== privateHome) {
      // Another home: the old service keeps running its turns but never writes the file again.
      entry.service.freezeSettings()
      owned.delete(context.instanceId)
      entry = undefined
    }
    // A runtime built for a changed config takes the service over: every read goes to its context from now on.
    if (entry) entry.current.context = context
    else {
      // Every read goes to the newest runtime's context: its config, environment and binary lookup.
      const current = { context }
      const live = () => current.context
      entry = {
        service: new CodexProviderService(context.profileHome, context.questions, {
          findBinary: () => live().findBinary(),
          launch: (spec) => {
            recordHarnessSpawn({ instanceId: context.instanceId, purpose: 'app-server', command: spec.binary, args: spec.args, env: spec.env })
            return (options.launch ?? spawnCodexAppServer)(spec)
          }
        }, {
          dir: context.stateDir,
          // One environment for every process of such an instance: what it configures never moves its home or brings a credential back.
          env: () => environmentOf(live()),
          launch: (): StoredCliConfig => launchOf(live()),
          telemetry: () => telemetryOf(live()),
          signedOut: () => live().signedOut(),
          saveLaunch: (patch) => live().saveLaunch(patch),
          modelRoute: () => live().config.modelRoute,
          ...(privateHome
            ? {
                // Plain `codex login` would sign in the user's own home: every message names this account's sign-in instead.
                ownSignIn: 'Sign this account in from Settings → Providers.',
                // A home that is a link would run another account's sign-in: nothing starts in it.
                prepareLaunch: async () => {
                  const problem = ownedHomeProblem(privateHome, live().profileHome)
                  if (problem) throw new Error(problem)
                  return { args: [], onExit: () => {} }
                }
              }
            : {})
        }),
        home: privateHome,
        current,
        users: 0
      }
      owned.set(context.instanceId, entry)
    }
    entry.users += 1
    const user = entry
    const service = user.service
    let stopped = false
    /** The sign-in terminal that is running, so removing the instance can end it. */
    let activeRun: PtyRun | undefined

    const homeProblem = (): string | undefined => (privateHome ? ownedHomeProblem(privateHome, context.profileHome) : undefined)
    /** The home is the folder the sign-in commands start in: it exists by then (checked just before, so it is no link). */
    const ensureHome = (): void => void (privateHome && mkdirSync(privateHome, { recursive: true, mode: 0o700 }))

    /**
     * `codex login --device-auth` in the instance's home. The link and one-time code go to the page,
     * and the sign-in counts only once Codex in that home says it is signed in. The terminal's output
     * is never logged or stored.
     */
    const signInInTerminal = async (session: LoginSession): Promise<ProviderLoginResult> => {
      const secrets: string[] = []
      const fail = (message: string): ProviderLoginResult => ({ success: false, sessionId: session.sessionId, error: redactSignIn(message, secrets) })
      const cancelled = () => session.abort.signal.aborted
      // Only a folder Mousse owns: a link to another account's folder would sign that account in.
      const problem = homeProblem()
      if (problem) return fail(problem)
      const launch = service.authLaunch()
      if (!launch) return fail('Codex was not found. Install it or set its path in this provider\'s settings, then try again.')
      if (!ptyRuns()) return signInByCommand(session)
      ensureHome()
      let sawSuccess = false
      let timedOut = false
      let shown: string | undefined
      let run: PtyRun | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let grace: ReturnType<typeof setTimeout> | undefined
      let noCode: ReturnType<typeof setTimeout> | undefined
      /** Ends the terminal; one that already printed its success is left to finish writing its files first. */
      const stopRun = () => {
        if (!sawSuccess) run?.cancel()
        else grace ??= setTimeout(() => run?.cancel(), CODEX_SUCCESS_GRACE_MS)
      }
      try {
        // A running app-server keeps the account it started with, and would write its old tokens back over the new sign-in.
        await service.stopAll('Signing in')
        if (cancelled()) return fail('Login cancelled')
        run = runInPty(launch.command, [...launch.args, 'login', '--device-auth'], {
          env: launch.env,
          // The home is the folder Codex starts in: no project settings of Mousse's own folder are read.
          cwd: privateHome!,
          cols: SIGN_IN_COLUMNS,
          ...(options.pty?.spawn ? { spawn: options.pty.spawn } : {}),
          onOutput: (transcript) => {
            const found = codexDeviceCode(transcript)
            if (found && shown !== found.userCode) {
              shown = found.userCode
              secrets.push(found.userCode)
              session.emitEvent({ sessionId: session.sessionId, type: 'device_code', userCode: found.userCode, verificationUri: found.url, expiresInSeconds: 15 * 60 })
            }
            if (/successfully logged in/i.test(terminalText(transcript))) sawSuccess = true
          }
        })
        activeRun = run
        // Output Mousse cannot read leaves the dialog with nothing to copy: it says what to do instead.
        noCode = setTimeout(() => {
          if (shown) return
          const steps = signInCommand ? `run ${signInCommand}` : codexSignInSteps(privateHome!)
          session.emitEvent({ sessionId: session.sessionId, type: 'progress', message: `Codex has not shown a sign-in code yet. If nothing appears, cancel and, in a terminal, ${steps}; then check this account again.` })
        }, options.noCodeNoticeMs ?? CODEX_NO_CODE_NOTICE_MS)
        noCode.unref?.()
        session.abort.signal.addEventListener('abort', stopRun, { once: true })
        timer = setTimeout(() => {
          timedOut = true
          stopRun()
        }, options.signInTimeoutMs ?? CODEX_SIGN_IN_TIMEOUT_MS)
        timer.unref?.()
        let exitCode: number
        try {
          ;({ exitCode } = await run.done)
        } finally {
          clearTimeout(timer)
          clearTimeout(grace)
          clearTimeout(noCode)
          session.abort.signal.removeEventListener('abort', stopRun)
          activeRun = undefined
        }
        // Codex accepted the sign-in and finished before the stop reached it.
        const finished = sawSuccess && exitCode === 0
        if (cancelled()) {
          // The account is signed in in its home all the same: Mousse takes it up, so nothing is half done.
          if (finished) await service.reconnect().catch(() => undefined)
          return fail('Login cancelled')
        }
        if (timedOut && !finished) return fail('Sign-in timed out. Start it again.')
        if (exitCode !== 0) return fail(`codex login exited with code ${exitCode}.`)
        // Only Codex's own check in this home counts.
        const signedIn = await service.reconnect()
        if (cancelled()) return fail('Login cancelled')
        if (!signedIn) return fail(CODEX_NOT_STORED_MESSAGE)
        await service.refreshModels().catch(() => undefined)
        return { success: true, sessionId: session.sessionId }
      } catch (error) {
        return fail(cancelled() ? 'Login cancelled' : error instanceof Error ? error.message : String(error))
      }
    }

    /** No terminal here: the command to copy, with the home in it, and a check after the user ran it. */
    const signInByCommand = async (session: LoginSession): Promise<ProviderLoginResult> => {
      const interaction = session.createAuthCallbacks()
      try {
        for (;;) {
          session.abort.signal.throwIfAborted()
          // Each check starts a new Codex process: one that ran before the sign-in knows nothing of it.
          if (await service.reconnect()) break
          session.abort.signal.throwIfAborted()
          const answer = await interaction.prompt({
            type: 'select',
            message: `Mousse cannot open a sign-in terminal here. In a terminal, ${signInCommand ? `run ${signInCommand}` : codexSignInSteps(privateHome!)}, then choose Check sign-in.`,
            options: [
              { id: 'check', label: 'Check sign-in' },
              { id: 'cancel', label: 'Cancel' }
            ]
          })
          if (answer !== 'check') throw new Error('Codex sign-in cancelled')
        }
        await service.refreshModels().catch(() => undefined)
        return { success: true, sessionId: session.sessionId }
      } catch (error) {
        return { success: false, sessionId: session.sessionId, error: session.abort.signal.aborted ? 'Login cancelled' : redactSignIn(error instanceof Error ? error.message : String(error)) }
      }
    }

    /**
     * `codex logout` in the instance's home, then Mousse's own sign-out. It counts only when Codex in
     * that home then says signed out: a command that did not run or did not work, with the account
     * still signed in, is an error the user sees, and nothing is recorded.
     */
    const signOutOfHome = async (): Promise<void> => {
      const problem = homeProblem()
      if (problem) throw new Error(problem)
      const launch = service.authLaunch()
      if (!launch) throw new Error('Codex was not found, so this account cannot be signed out. Install it or set its path, then try again.')
      // Nothing may hold the sign-in while it is removed: a running app-server would write its cached tokens back.
      await service.stopAll('Signing out')
      ensureHome()
      const result = await runHarness({ ...context.env, env: launch.env }, 'auth', launch.command, [...launch.args, 'logout'], { timeoutMs: 15_000, cwd: privateHome! })
      // Whatever the exit code said (a non-zero one is also how an account that was already signed out answers), the home decides.
      const state = result.timedOut || result.spawnError ? 'unknown' : await service.authState()
      if (state === 'signed_out') return service.logout()
      const why = result.timedOut
        ? 'it did not finish in time'
        : result.spawnError
          ? `it could not start (${result.spawnError})`
          : result.code === 0
            ? 'it ran, but the account still reads signed in'
            : `it exited with code ${result.code}`
      throw new Error(`Codex was not signed out: \`codex logout\` ${why}. ${state === 'signed_in' ? 'The account is still signed in.' : 'Mousse could not confirm the account is signed out.'} Mousse has stopped using it here; sign in again to use it, or run the command in a terminal to finish the sign-out.`)
    }

    return {
      ...serviceRuntime(service),
      // A home that is a link is never used, so the account behind the link is never asked or run as.
      configured: () => !homeProblem() && service.configured(),
      validateLaunch: (patch) => service.validateLaunch(patch),
      launchChanged: () => service.launchChanged(),
      auth: async ({ force }) => {
        const problem = homeProblem()
        if (problem) return { state: 'unknown', methodLabel: 'ChatGPT sign-in', message: problem }
        return readAuth(service, await service.status({ force }), privateHome ? { command: signInCommand, inApp: ptyRuns() } : undefined)
      },
      signIn: privateHome ? signInInTerminal : (session, cwd) => service.login(session, cwd),
      signOut: privateHome ? signOutOfHome : () => service.logout(),
      stop: async () => {
        if (stopped) return
        stopped = true
        user.users -= 1
        // A replacement runtime can take over the service in the same tick.
        await Promise.resolve()
        if (user.users > 0) return
        if (owned.get(context.instanceId) === user) owned.delete(context.instanceId)
        activeRun?.cancel()
        await user.service.stop()
      }
    }
  }
}

/** One environment for every process of an added instance: with a home of its own, the owned one. */
function environmentOf(from: DriverContext): NodeJS.ProcessEnv {
  return codexEnvironment(from.env.home ? ownedLaunchEnv('codex', from.env, from.config.env) : from.env.env)
}

/**
 * The launch settings of an added instance: an entry with its own home never applies variables or
 * `-c` overrides that move its sign-in or state, or send it elsewhere (`env.ts` rules).
 */
function launchOf(from: DriverContext): StoredCliConfig {
  const config = from.config
  const configured = from.env.home ? ownedUserEnv('codex', config.env) : config.env
  const args = from.env.home ? ownedUserArgs('codex', config.args) : config.args
  return {
    ...(config.binaryPath ? { binaryPath: config.binaryPath } : {}),
    ...(args ? { args } : {}),
    ...(configured && Object.keys(configured).length ? { env: configured } : {})
  }
}
