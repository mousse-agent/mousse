import { join } from 'node:path'
import type { InstallOwner } from '../../../shared/harness/status'
import type { HarnessCaps } from '../../../shared/harness/types'
import { antigravityProviderDir, AntigravityProviderService, type AntigravityEntry } from '../acp/presets/antigravity/AntigravityProviderService'
import { threadWorkspaceFolder } from '../threadWorkspace'
import { manualAntigravityBinary } from '../acp/presets/antigravity/installation'
import { AcpAdapter, type AcpTurnClient } from './acp/adapter'
import { ANTIGRAVITY_CAPABILITIES, ANTIGRAVITY_LABEL } from '../acp/presets/antigravity'
import { decodeInstanceConfig, type AuthReading, type DriverContext, type DriverRuntime, type HarnessDriver } from '../driver'
import { cliNames } from '../env'
import { ACP_NATIVE_TOOLS } from '../acp/botApprovals'
import { ANTIGRAVITY_FACTS } from '../oneShot/routes'
import type { OneShotRouteDecision } from '../oneShot/route'
import type { BotSandboxSupport } from '../../bots/sandbox/BotSandboxResolver'
import { botSandboxOsName, type BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'
import { telemetryOf } from '../telemetry'

const ANTIGRAVITY_ROUTE: OneShotRouteDecision = Object.freeze({ route: Object.freeze({ id: 'acp:antigravity' as const, facts: ANTIGRAVITY_FACTS }) })

/**
 * The account a recorded sign-in stands for. Mousse never reads the Google account itself, so a
 * sign-in or sign-out (which move the account generation on) is what changes it. An entry with a
 * home of its own stands for its own account (`<subject>:<instanceId>`), never "the same account".
 */
const SIGN_IN_SUBJECT = 'mousse-google-sign-in'

/** Antigravity reports how full its context window is while a turn runs (`usage_update`). */
export const ANTIGRAVITY_CAPS: HarnessCaps = Object.freeze({
  ...ANTIGRAVITY_CAPABILITIES,
  contextUsage: 'window',
  // The agent asks Mousse for every tool permission and file write.
  toolControl: 'approval_only',
  botControl: 'approvals',
  autoPermissionMode: false,
  budgets: 'unsupported',
  spendLimits: 'unsupported'
})

/**
 * How Antigravity sandboxes a bot's commands: it can't. With a bot's sandbox on, Mousse's runner holds them instead
 * (`command_run`), and its own are refused (`answerBotPermission`); its chat, reads, edits and MCP tools keep working.
 */
export function antigravityBotSandbox(platform: NodeJS.Platform = process.platform): BotSandboxSupport {
  const none: BotSandboxUnavailable = { reason: 'unsupported_os', provider: 'Antigravity', os: botSandboxOsName(platform), repair: 'none' }
  return {
    runtime: 'antigravity',
    networks: { gives: [], open: 'direct' },
    key: platform,
    unsupported: () => none,
    probe: async () => none,
    // Nothing holds its commands: they reach what the owner's account can.
    reach: () => ({ reads: 3, writes: 2, network: true })
  }
}

/** The turn runtime of Antigravity: the ACP adapter with the preset's name and capabilities. */
export function antigravityAdapter(client: () => AcpTurnClient | null): AcpAdapter {
  return new AcpAdapter(client, { driver: 'antigravity', label: ANTIGRAVITY_LABEL, capabilities: ANTIGRAVITY_CAPABILITIES, contextUsage: ANTIGRAVITY_CAPS.contextUsage })
}

/**
 * The service of an entry added after the first: its settings in its state folder and the agent's folders, Google
 * sign-in included, in its own home (`AntigravityEntry`). Its launch settings are its own config's.
 */
function entryService(context: DriverContext, entry: AntigravityEntry): AntigravityProviderService {
  const service = new AntigravityProviderService(context.profileHome, context.installationHome, context.questions, undefined, {
    entry,
    launch: () => ({
      ...(context.config.binaryPath ? { binaryPath: context.config.binaryPath } : {}),
      ...(context.config.args?.length ? { args: [...context.config.args] } : {}),
      ...(context.config.env && Object.keys(context.config.env).length ? { env: { ...context.config.env } } : {})
    }),
    telemetryArgs: () => telemetryOf(context).args,
    saveLaunch: (patch) => context.saveLaunch(patch)
  })
  service.hooks.changed = () => context.changed()
  return service
}

/**
 * Google's Antigravity, run as `agy acp`: a manual path in Settings, else the user's own `agy`
 * (found on PATH or in Google's install folder), else Mousse's own install of the release Google's
 * update feed names. The first entry's Google sign-in is the one this computer's `agy` keeps; each
 * entry added after it signs in to its own account, kept in its own home.
 */
export function antigravityDriver(options: {
  builtIn: () => AntigravityProviderService
  /** Test seam: the service of an added entry (`entryService` otherwise). */
  entry?: (context: DriverContext, entry: AntigravityEntry) => AntigravityProviderService
}): HarnessDriver {
  return {
    kind: 'antigravity',
    label: 'Google Antigravity',
    // The user's own `agy`; Google's installer folder is searched too (`agyStandalonePaths`).
    binaryNames: cliNames('agy'),
    // The release Google's feed names, while Mousse's own install or the user's own `agy` runs (Update
    // runs `agy update` for the latter). Read on every update check; it starts a feed read when one is due.
    get latestVersion() {
      const version = options.builtIn().latestVersion()
      return version ? { kind: 'pinned' as const, version } : undefined
    },
    // A further entry is another Google account, in a home of its own (`AGY_FILE_TOKEN_ENV`).
    multiInstance: true,
    privateHome: true,
    // The first entry runs on this computer's `agy` sign-in; an added one never moves onto it.
    privateHomeFor: (config) => (config.home === 'private' ? 'required' : 'allowed'),
    canInstall: true,
    // The agent offers the models of the signed-in account only.
    customModels: false,
    methodLabel: 'Google sign-in',
    // ACP updates do not name the MCP server: the bearer is kept only after a turn whose tool calls all completed.
    mcpTurnBinding: 'drained_turn',
    userMcp: 'native',
    // Verified via agy 1.6.1 ACP stdio MCP probe: gemini-helium read a synthetic PNG code verbatim with no text answer.
    mcpImageResults: (modelId) => modelId === 'gemini-helium',
    // The agent's own `session/request_permission` flow decides (when it asks at all).
    relay: { approvals: 'runtime' },
    // The first entry's sign-in is this computer's `agy` one, whichever executable runs; an added one's is in its home.
    sharedSignIn: true,
    // Thread titles, branch names, pull request drafts, commit messages: `acpOneShot` with this preset's launch
    // (`service.oneShotTransport`), best-effort as any ACP agent (`ANTIGRAVITY_FACTS`).
    oneShotRoute: () => ANTIGRAVITY_ROUTE,
    botSandbox: () => antigravityBotSandbox(),
    nativeToolNames: (neutral) => ACP_NATIVE_TOOLS[neutral] ?? [],
    decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: true }),
    computerSignIn: async ({ env, findBinary, signal }) => options.builtIn().computerSignIn({ findUserAgy: findBinary, telemetryArgs: env.enforcedArgs, signal }),
    // The profile's own service (the built-in entry), and an added entry's.
    standaloneWorkspaces: ({ profileHome, stateDir }, threadId) => [antigravityProviderDir(profileHome), stateDir].map((base) => threadWorkspaceFolder(base, threadId)),
    // Listed by `agy acp --help`.
    telemetryOff: () => ({ args: ['--disable-telemetry'] }),
    caps: () => ANTIGRAVITY_CAPS,
    // Google's installer's `agy` replaces itself in place; Mousse's own install updates one-click.
    updateCommand: (owner: InstallOwner) => (owner === 'standalone' ? 'agy update' : undefined),
    create(context: DriverContext): DriverRuntime {
      // Only the gateway's built-in entry runs on the profile's service; every added one has its own.
      const own = context.builtIn === false
      const service = own
        ? (options.entry ?? entryService)(context, { instanceId: context.instanceId, stateDir: context.stateDir, home: context.env.home ?? join(context.stateDir, 'home') })
        : options.builtIn()
      const subject = own ? `${SIGN_IN_SUBJECT}:${context.instanceId}` : SIGN_IN_SUBJECT
      service.useAgyFinder(() => context.findBinary())
      return {
        adapter: antigravityAdapter(() => service),
        configured: () => service.configured(),
        configuredProvider: () => service.configuredProvider(),
        llmProvider: () => service.llmProvider(),
        models: () => service.models(),
        modelsRefreshedAt: () => service.modelsRefreshedAt(),
        validateLaunch: (patch) => service.validateLaunch(patch),
        launchChanged: () => service.launchChanged(),
        // The sign-in the profile recorded. An explicit check (Add, Check again, after install) also
        // asks `agy` whether this computer already has one, by opening a session without signing in.
        // It changes only through a sign-in or sign-out, which move the account generation on.
        auth: async ({ force }): Promise<AuthReading> => {
          // An unreadable settings file is never overwritten; the card says so until it is fixed.
          const problem = service.settingsProblem()
          if (problem) return { state: 'unknown', methodLabel: 'Google sign-in', message: problem }
          const signedIn = service.signedIn() || (force && await service.checkSignedIn())
          const shared = service.isolationProblem()
          // The account's email shows hidden beside the status, so a second entry's account can be told apart.
          const email = signedIn ? service.accountEmail() : undefined
          return signedIn
            ? { state: 'signed_in', methodLabel: 'Google sign-in', subject, ownedByMousse: true, ...(email ? { account: { label: email } } : {}) }
            : { state: 'signed_out', methodLabel: 'Google sign-in', ...(shared ? { message: shared } : {}) }
        },
        // Turn admission reads the recorded sign-in only: it never starts the agent.
        identity: async () => (service.signedIn() ? subject : undefined),
        // The first entry signs in from this computer's keyring, which `agy` outside Mousse can change unseen.
        subjectUnsure: () => !own,
        // The plan limits, read by `agy` itself when the usage page asks; never in the background.
        // A reading names its account, so another device can group it by email as it does Claude's and Codex's.
        usage: async (signal) => {
          // Named only when the same account was signed in before and after the read, so the email is the reader's.
          const before = service.signedIn() ? service.accountEmail() : undefined
          const usage = await service.usage(signal)
          const email = usage.status === 'available' && service.signedIn() ? service.accountEmail() : undefined
          return email && email === before ? { ...usage, signedInAs: { email } } : usage
        },
        usageOnRequest: true,
        refreshModels: async (cwd) => void (await service.refreshModels(cwd)),
        signIn: (session, cwd) => service.login(session, cwd),
        signOut: () => service.logout(),
        // Removing an added entry deletes its own home and the sign-in in it; the first entry's removal deletes nothing.
        ...(own ? { deleteCredentials: () => service.deleteHome() } : {}),
        install: async (onProgress) => void (await service.install((message, fraction, bytes) =>
          onProgress({ message, ...(fraction !== undefined ? { fraction } : {}), ...(bytes ?? {}) }))),
        keptInstall: () => {
          const version = service.keptVersion()
          return version ? { version } : undefined
        },
        restoreInstall: async (onProgress) => void (await service.restore((message, fraction, bytes) =>
          onProgress({ message, ...(fraction !== undefined ? { fraction } : {}), ...(bytes ?? {}) }))),
        cancelInstall: () => service.cancelInstall(),
        installState: () => service.installState(),
        holdExecutable: (held) => service.holdExecutable(held),
        // Mousse's own install, while it is what runs; the user's own `agy` is found as on PATH.
        managed: () => service.managedRuntime(),
        validateOverride: (path) => void manualAntigravityBinary(path),
        commitConversation: (threadId, headEntryId) => service.commitConversation(threadId, headEntryId),
        forgetConversation: (threadId) => service.forgetConversation(threadId),
        oneShotTransport: (spec) => service.oneShotTransport(spec),
        setLiveHost: (host) => service.setLiveHost(host),
        inFlightContinuation: (threadId) => service.inFlightContinuation(threadId),
        hasContinuation: (threadId, id) => service.hasContinuation(threadId, id),
        discardContinuations: (threadId, id) => service.discardContinuations(threadId, id),
        // The profile's service outlives its runtime; an added entry's ends with it.
        stop: () => { if (own) service.stop() }
      }
    }
  }
}
