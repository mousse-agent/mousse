import { accessSync, constants, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AuthState, CredentialKind, InstallOwner, PromptCacheHour } from '../../shared/harness/status'
import type { AddOptionMethod, CustomModel, HarnessCaps, HarnessDriverKind, InstanceConfigPatch, InstanceModel, RemoveInstallResult, RuntimeFacts, TelemetrySetting, BinaryFingerprint } from '../../shared/harness/types'
import type { NeutralTool } from '../../shared/harness/tools'
import type { CodexModelRoute, ModelRouteView } from '../../shared/harness/modelRoute'
import type { PermissionLimits } from '../../shared/permissionMode'
import type { ProviderBackgroundTask } from '../../shared/backgroundWork'
import type { CliProviderConfigPatch, ConfiguredProvider, ProviderLoginResult, ProviderUsage, UseLimitResetResponse, UsageProxyKeyResult } from '../../shared/providerAuth'
import type { LlmModelOption, LlmProviderOption } from '../../shared/settings'
import type { UserQuestionService } from '../orchestrator/UserQuestionService'
import type { AcpSource } from './acp/preset'
import type { LoginSession } from '../providers/LoginSession'
import type { ProviderAdapter } from './adapter'
import type { McpTurnBinding } from '../run/mcp/appTools/registry'
import type { ProviderRef } from '../run/types'
import type { InstanceEnv } from './env'
import type { BotSandboxSupport } from '../bots/sandbox/BotSandboxResolver'
import type { LatestVersionSource } from './latest'
import type { SpendModelFacts } from './policy'
import type { VendorMirror } from './vendorMirror'
import type { OneShotRouteDecision, OneShotTransport } from './oneShot/route'
import type { VendorSettingsView } from '../../shared/harness/vendorSettings'

/** A CLI's own settings file (`HarnessDriver.settingsFile`). Every method throws `SettingsFileError` for a refusal it words. */
export interface DriverSettingsFile {
  /** The file an entry's processes read, from their launch environment; undefined when there is no one file. */
  path(env: NodeJS.ProcessEnv, config: InstanceConfig): string | undefined
  read(path: string, options: { shared: boolean }): VendorSettingsView
  write(path: string, key: string, value: string | null, expectedRevision: string): void
  /**
   * Whether this change, once written, ends a model route an entry reading the file agreed to
   * (removing the provider or its key): the gateway then clears that agreement.
   */
  endsRoute?(key: string, value: string | null): boolean
}

/**
 * A driver is a kind of runtime (Claude Code, Codex, Antigravity, the pi loop). The gateway asks
 * it for one `DriverRuntime` per instance revision and owns everything around it: probes,
 * timeouts, scope, model prefs and the edge cases callers never see. Drivers never retry, and set
 * no timeouts or capability fallbacks of their own. A runtime retries its own provider requests as
 * Mousse configures it (Claude Code's, Codex's and Pi's own retries); the gateway's only retry is
 * the turn retry when no side effect is possible.
 *
 * PR 1 drivers wrap today's provider services and run adapters; each instance gets its own adapter
 * built by the driver's factory.
 */

/** Instance settings kept in the instance's `config` object, decoded leniently. */
/** What Mousse adds to an entry's processes to turn the agent's telemetry off. */
export interface TelemetryLaunch {
  env?: Readonly<Record<string, string>>
  args?: readonly string[]
}

export interface InstanceConfig {
  displayName?: string
  /** The entry's agent telemetry; absent = the default (`telemetryDefault`). */
  telemetry?: TelemetrySetting
  /** Claude Code: the user kept (true) or did not keep (false) the prompt cache for an hour; absent = the automatic default. */
  promptCacheHour?: boolean
  /** `private`: a Mousse-owned home under `<profileHome>/harness/<instanceId>/home`. */
  home: 'default' | 'private'
  loginMethod?: string
  /**
   * Launch settings, kept by every instance (a cleared one is stored as `null` and decodes as
   * absent). Built-in vendor instances also mirror them to their `settings.json` (`vendorMirror`).
   */
  binaryPath?: string
  args?: string[]
  env?: Record<string, string>
  /** Where an ACP agent comes from (the `acp` driver); derived from the fields above when absent. */
  source?: AcpSource
  /**
   * OpenCode: the ACP registry id its managed copy was installed under, when not `opencode` (an entry
   * moved from the ACP list that came from the registry's `opencode-v2` alias).
   */
  registryAgentId?: string
  /** The entry this one moved to (`instances.move`): turned off, and its threads continue there. */
  movedTo?: string
  /**
   * How a driver with several setups runs this entry (Codex: `managed`, Mousse's own download and
   * sign-in, or `existing`, the user's Codex CLI). Chosen when the entry is added; fixed after.
   */
  setup?: 'managed' | 'existing'
  /**
   * Signed out in Mousse (Sign out on the page): the gateway refuses its turns and reports it signed
   * out without asking the runtime, whatever the agent's own sign-in says.
   */
  signedOutInMousse?: boolean
  /**
   * `locked`: the entry runs bots only, in a home of its own, under the locked profile of its driver
   * (Claude Code, PR 6 §3): no user settings, plugins or launch settings, the exact granted tools,
   * Mousse's grant gate on every call. Chosen when the entry is added; absent for every other entry.
   */
  profile?: 'locked'
  /** Codex: the model provider the person chose instead of ChatGPT (docs/plans/codex-own-provider.md); absent = ChatGPT. */
  modelRoute?: CodexModelRoute
}

/** Whether an entry runs in a Mousse-owned home: it must, it may, or it must not. */
export type PrivateHomeRule = 'required' | 'allowed' | 'forbidden'

/** Progress of an install: a line to show, and bytes when a download knows them. */
export interface InstallProgress {
  message: string
  fraction?: number
  receivedBytes?: number
  totalBytes?: number
}

export interface InstallResult {
  config?: Record<string, unknown>
}

export interface ManagedInstall {
  path: string
  version?: string
  /** What the download takes on disk. */
  bytes?: number
  /** Whether the registry gave a checksum for the download. */
  checksum?: 'registry' | 'none'
  /** Why the installed files may not run (they changed since install). */
  broken?: string
  /** Something to tell the user about the install. */
  advisory?: string
  /** The hash of the install's receipt (`agents/receipt.ts`): a reinstall changes it. */
  receiptHash?: string
}

/** What a runtime says of the account's usage; the gateway adds the instance's id and name. */
export type RuntimeUsage = Pick<ProviderUsage, 'status' | 'windows' | 'message' | 'manageUrl' | 'source' | 'readAt' | 'plan' | 'resets' | 'proxy' | 'accounts' | 'planCredits' | 'signedInAs'>

/** Runtime facts as a runtime reports them; the gateway stamps the instance and its counters. */
export type RuntimeFactsReport = Omit<RuntimeFacts, 'instanceId' | 'configRevision' | 'accountGeneration'>

/** What the driver's sign-in check says, before the gateway adds timing and staleness. */
export interface AuthReading {
  state: AuthState
  /** What the page shows about the account (plan, organization); never identifies it. */
  account?: { label?: string }
  /**
   * The vendor's stable id of the signed-in account (or of the credential it runs with). The
   * gateway only hashes it with a per-profile salt and the home; it is never shown or stored.
   * Absent when the driver cannot establish it: native sessions are then not resumed.
   */
  subject?: string
  methodLabel?: string
  message?: string
  /** The terminal command that signs the instance in, when sign-in happens outside Mousse. */
  signInCommand?: string
  /** A sign-in can start in Mousse now, whatever `state` says (an agent that offers its methods). */
  canSignIn?: boolean
  /** The sign-in is one Mousse made and keeps (it may sign out), beyond the gateway's own rules. */
  ownedByMousse?: boolean
  /** What the instance runs on (`InstanceSnapshot.auth.credential`), from what the driver already knows: never another check. */
  credential?: CredentialKind
}

export interface DriverContext {
  instanceId: string
  builtIn: boolean
  config: InstanceConfig
  env: InstanceEnv
  profileHome: string
  installationHome: string
  /** `<profileHome>/harness/<instanceId>`: state of an added instance. */
  stateDir: string
  questions: UserQuestionService
  /** The binary the gateway resolved for the instance (override, managed or PATH). */
  findBinary(): string | undefined
  /** Clients learn about a change the runtime noticed on its own (sign-in refused, install done). */
  changed(): void
  /** Whether the instance is signed out in Mousse (`InstanceConfig.signedOutInMousse`), read live. */
  signedOut(): boolean
  /**
   * Saves launch settings the runtime learned itself (a path entered at sign-in, a manual path an
   * install replaces) through the gateway's `configure`, so they land in the instance config.
   */
  saveLaunch(patch: CliProviderConfigPatch): Promise<void>
}

/**
 * What a runtime that keeps one live process per thread reports to the host: background work (a
 * helper agent, a shell) starting or ending, a turn the runtime started on its own when that work
 * finished, and a line for the thread's user.
 */
export interface LiveProcessHost {
  backgroundWork?(threadId: string, active: boolean): void
  /**
   * The background tasks the runtime names one by one changed (empty when none are left), so the app can list each
   * by its description. Only for display: `backgroundWork` alone says whether the thread waits on them.
   */
  backgroundTasks?(threadId: string, tasks: ProviderBackgroundTask[]): void
  /** The host runs it as a run of the thread, whose turn names `info.id` as its continuation. */
  continuationStarted?(threadId: string, info: ContinuationInfo): void
  notice?(threadId: string, text: string): void
  /** A task a tool call started (a background agent or shell) ended, possibly after the call's turn settled. */
  taskEnded?(threadId: string, info: ProviderTaskEnd): void
}

/** A turn the runtime started on its own because background tasks finished: the tasks, and what they said. */
export interface ContinuationInfo {
  id: string
  taskIds: string[]
  summaries: string[]
  /** The tasks with the names the runtime gave them; absent from a runtime that does not name them. */
  tasks?: Array<{ taskId: string; description?: string }>
}

/** The end a runtime reported for the task a tool call started (`toolUseId` is the call's id). */
export interface ProviderTaskEnd {
  toolUseId: string
  taskId: string
  /** The runtime's word for the outcome: `completed`, `failed`, `stopped`. */
  status: string
  summary?: string
  durationMs?: number
}

export type NamingOrigin = 'new_thread' | 'send' | 'regenerate'

/**
 * One model request with no tools and no session (a chat title), run by the gateway's `oneShot` on a route's transport.
 * The gateway resolved and admitted the selection and owns the timeout; the driver makes exactly one
 * request and never retries.
 */
export interface OneShotSpec {
  /** The model as selected (a `:effort` suffix included, when the selection had one). */
  model: string
  effort?: string
  /** The user's custom model of that id on this instance, when it is one. */
  customModel?: CustomModel
  system: string
  prompt: string
  /** Bounded inline images, present only when the route and model support vision. */
  images?: readonly import('../../shared/types').ChatImageAttachment[]
  /** Prompt-cache affinity, hashed before it reaches the provider (a thread id). */
  sessionKey?: string
  /** What the request is for, so a refusal can say so; absent reads as `title`. */
  task?: OneShotTask
  /** The action that requested thread naming, when one did. */
  namingOrigin?: NamingOrigin
  /** Called on every event the provider sends; the gateway's inactivity timeout restarts. */
  onActivity(): void
  /** Each new part of the answer as it streams (the runner's streaming cap), where the runtime can report it. */
  onText?(chunk: string): void
  /**
   * Called once, right before the request leaves for the provider, after the runtime's own preparation (a credential
   * read): the runner checks the entry is still the admitted one. A throw stops the request unsent.
   */
  beforeSend?(): void
}

/**
 * What a one-shot writes: a chat title, a pull request draft, a commit message or a worktree branch's name on the title model, or the digest of a
 * bot's chat on the bot's own model.
 */
export type OneShotTask = 'title' | 'pull_request' | 'commit_message' | 'chat_digest' | 'branch_name'

/** What each one-shot task does, for a refusal that names it ("… cannot name chats"). */
export const ONE_SHOT_TASK_TEXT: Readonly<Record<OneShotTask, string>> = {
  title: 'name chats',
  pull_request: 'draft pull requests',
  commit_message: 'write commit messages',
  chat_digest: "summarise a bot's chat",
  branch_name: 'name branches'
}

/** What a driver's `oneShotRoute` reads: the entry, its installed version and the model, all as cached. */
export interface OneShotRouteInput {
  config: InstanceConfig
  installedVersion: string | undefined
  instanceId: string
  model: string
  /** The model as the entry lists it, when it does. */
  listed?: InstanceModel
}

/**
 * A model a runtime can make pictures with in Mousse's own process (#1088, a bot's Images row): its id and name, and
 * USD per token from its catalogue (zeros when the catalogue gives no price).
 */
export interface ImageModelFacts {
  id: string
  label: string
  price: { input: number; output: number }
}

/** One picture asked of an image model: the description, and a shape the model may honour. */
export interface ImageRequestSpec {
  model: string
  prompt: string
  shape?: 'square' | 'landscape' | 'portrait'
}

/** The picture an image model made: its type and base64 data, any words it sent with it, and what it cost. */
export interface GeneratedImage {
  mimeType: string
  data: string
  text?: string
  usage?: { input: number; output: number; usd: number }
}

/** Why an image request made no picture, by kind (`ImageRequestError`); the provider's own words stay in the log. */
export type ImageFailureKind = 'refused' | 'signed_out' | 'no_credit' | 'busy' | 'no_answer' | 'no_image' | 'failed'

/** An image request that made no picture: its kind, and the provider's raw text for the log only. */
export class ImageRequestError extends Error {
  constructor(readonly kind: ImageFailureKind, readonly detail: string) {
    super(`image request failed (${kind})`)
    this.name = 'ImageRequestError'
  }
}

/** What `/compact` asks a runtime: the thread, the history its native session must hold, and an optional focus. */
export interface NativeCompactRequest {
  threadId: string
  /** The thread's canonical history (`nativeAgentHistory`), as the last turn committed it. */
  history: string
  instanceId: string
  /** What the summary should keep, in the user's words. */
  focus?: string
  /**
   * The thread's prompt cache has gone cold (`promptCacheGoneCold`): the compaction reads the whole history uncached
   * anyway, so a runtime may skip writing it back to a cache the summary is about to replace.
   */
  cacheCold?: boolean
  signal: AbortSignal
}

export interface DriverRuntime {
  /** The turn runtime of this instance. */
  readonly adapter: ProviderAdapter
  /** Whether this runtime holds a bot to its authority, when that depends on the entry's selected executable. */
  botAuthority?(): boolean
  /** Whether the selected executable supports the driver's telemetry switch. Pass a pending executable change when saving. */
  supportsTelemetry?(binaryPath?: string | null): boolean
  /**
   * The transport of its single-request route (`HarnessDriver.oneShotRoute`): it carries the runner's request once and reports
   * what comes back (`oneShot/runner.ts`). `spec` names the model and what the request is for; its text comes from the
   * runner.
   */
  oneShotTransport?(spec: Omit<OneShotSpec, 'system' | 'prompt' | 'onActivity'>): OneShotTransport
  /** The models this entry can make pictures with in Mousse's own process (#1088); absent or empty: none. */
  imageModels?(): readonly ImageModelFacts[]
  /**
   * One picture on one of `imageModels` (#1088), in Mousse's own process: one request, no retry. Throws
   * `ImageRequestError` when the provider made none; `signal` aborts it.
   */
  generateImage?(spec: ImageRequestSpec, signal: AbortSignal): Promise<GeneratedImage>
  /**
   * What token and spend limits need from `model` (`SpendModelFacts`), read at turn admission only
   * when the policy has such a limit and the caps reserve spend. Absent or undefined refuses them.
   */
  spendModel?(model: string): SpendModelFacts | undefined
  /** Signed in and installed, so its models can be the default. */
  configured(): boolean
  /** The Settings listings of a vendor instance (`providers.listConfigured`, model pickers). */
  configuredProvider?(): ConfiguredProvider | undefined
  llmProvider?(): LlmProviderOption | undefined
  /** Models as the runtime last listed them (or its fallback aliases). */
  models(): LlmModelOption[]
  /**
   * The model a turn on `model` runs, fixed when the turn is bound (a `default` becomes the first
   * listed model), so a retry or recovery runs the same one whatever the listing says later.
   * Undefined when no model is listed. Without it, the binding keeps `model` as selected.
   */
  concreteModel?(model: string): string | undefined
  /**
   * The copy of the instance's launch settings and sign-out flag in the vendor's own `settings.json`
   * (`harness/vendorMirror`), kept so an older Mousse reads what the user set. Only the gateway uses it.
   */
  vendorMirror?: VendorMirror
  /** Checks a launch-settings patch before anything is saved (an executable that cannot run, unsupported args). */
  validateLaunch?(patch: CliProviderConfigPatch): void
  /** The instance's launch settings changed: processes started with the old ones are replaced. */
  launchChanged?(): void
  /**
   * The plan usage of the signed-in account, for the usage page (`HarnessInstances.usage`): the
   * windows the provider reports, or `unavailable` with a link when only its own site has them.
   * Throws when it cannot be read; the gateway reports that as an error entry. Absent: no usage.
   */
  usage?(signal: AbortSignal): Promise<RuntimeUsage>
  /** The usage is read only when someone asks (the usage page), never by the background limit reads (`LimitPoller`). */
  usageOnRequest?: true
  /**
   * Uses one limit-reset credit of the signed-in account (the one named, or the provider's next) and
   * reads the limits again. Absent: the provider has no resets to use.
   */
  useLimitReset?(creditId: string | undefined, signal: AbortSignal): Promise<UseLimitResetResponse>
  /**
   * The management key of the local CLI-to-API proxy the usage is read through (`providers.setUsageProxyKey`):
   * saved for that proxy only after it accepts the key, never returned. Absent: the usage reads no proxy.
   */
  usageProxyKey?: { set(key: string, signal?: AbortSignal): Promise<UsageProxyKeyResult>; clear(): void }
  /** `force` skips the runtime's own cache (Recheck; turn admission without `identity`). */
  auth(options: { force: boolean; signal?: AbortSignal }): Promise<AuthReading>
  /**
   * The account the runtime would run as now (`AuthReading.subject`), read cheaply at every turn
   * admission: no model call, no runtime start. Without it the gateway uses `auth({ force: true })`.
   */
  identity?(signal: AbortSignal): Promise<string | undefined>
  /**
   * What limits the permission modes the runtime can enforce for a turn in `cwd` (Claude Code: the
   * user's settings forbid bypassing permissions). Read at every turn admission and snapshot, never
   * cached: the user may edit their settings at any time. Synchronous, no runtime start.
   */
  permissionLimits?(cwd?: string): PermissionLimits | undefined
  /**
   * Claude Code: whether its turns may keep the prompt cache for an hour (`InstanceSnapshot.promptCacheHour`).
   * Read at every snapshot from what the runtime knows; it may start a background read that fires `changed`.
   */
  promptCacheHour?(): PromptCacheHour | undefined
  refreshModels?(cwd: string): Promise<void>
  /**
   * When the stored model list was last updated from the vendor (ISO time), kept with the list so
   * its age survives a restart; undefined for a fallback list. Without it the gateway knows only
   * the refreshes of this run.
   */
  modelsRefreshedAt?(): string | undefined
  signIn?(session: LoginSession, cwd: string, method?: string): Promise<ProviderLoginResult>
  signOut?(): Promise<void>
  /**
   * Saves the entry's secret (an API key) the way its own sign-in would (`instances.setSecret`).
   * The value is never logged, emitted or put in an error.
   */
  setSecret?(value: string): Promise<void>
  /**
   * The instance's credential changed outside its own sign-in and sign-out (another surface set a
   * key or signed in): a runtime holding credentials in its processes retires them.
   */
  credentialsChanged?(): Promise<void>
  /** The API key this entry runs with, for a move that copies it (model APIs with a saved key). */
  exportApiKey?(): Promise<string | undefined>
  /** Saves `apiKey` as this entry's own credential (a move that copies the old entry's key). */
  adoptApiKey?(apiKey: string): Promise<void>
  /**
   * This runtime's name for a model of a model API that moved here and that it does not list under
   * the same id (Claude Code: `claude-sonnet-4-5` → `sonnet`). Undefined: the agent's default.
   */
  movedModel?(model: string): string | undefined
  /**
   * Installs (or updates) the runtime. A result's `config` is merged into the instance's stored
   * config, which moves its revision on (a registry agent records the install it was made with).
   */
  install?(onProgress: (progress: InstallProgress) => void): Promise<void | InstallResult>
  cancelInstall?(): boolean
  installState?(): { installing: boolean; progress?: string }
  /** A Mousse-managed install and its known version. */
  managed?(): ManagedInstall | undefined
  /**
   * The version of Mousse's own install that the last update replaced, kept on disk for Roll back; undefined when
   * none is kept. Read with every snapshot: no hashing, no process.
   */
  keptInstall?(): { version: string } | undefined
  /**
   * Roll back: makes the kept version the one that runs again, in place and without a download, and keeps the
   * one it replaces (Update returns to it). Throws, saying why, when the kept files are gone or changed.
   */
  restoreInstall?(onProgress: (progress: InstallProgress) => void): Promise<void | InstallResult>
  /**
   * The runtime runs only Mousse's own install, at the version Mousse ships: no binary on PATH is
   * ever used, and an update is a newer version Mousse ships, not the vendor's latest.
   */
  pinned?(): { version: string }
  /**
   * The newest version Mousse's own install would update to (a registry agent's current release),
   * when that is not the driver's `latestVersion`: a managed copy's update follows it instead.
   */
  managedLatestVersion?(): string | undefined
  /** Looks `managedLatestVersion` up again when it is due; true when it changed. */
  refreshManagedLatest?(): Promise<boolean>
  /**
   * Checks every installed file against its install record (Recheck, Add, after install); a
   * mismatch shows through `managed().broken`.
   */
  verifyInstall?(signal: AbortSignal): Promise<void>
  /** Deletes the instance's downloaded files; other entries using them block it unless `force`. */
  removeInstall?(options: { force: boolean }): Promise<RemoveInstallResult>
  /** The instance is being removed: it lets go of shared installs (its files stay unless deleted). */
  release?(): Promise<void>
  /**
   * Closes the processes that keep the CLI's executable open, so its owner's update can replace it
   * (Windows refuses to overwrite a running program). Called only once no turn runs; the next turn
   * starts them again.
   */
  releaseExecutable?(): Promise<void>
  /**
   * Its owner's update is replacing the CLI's executable (`true`), or has ended (`false`). The file
   * can be missing for a moment in between: the runtime keeps the executable it found until then.
   */
  holdExecutable?(held: boolean): void
  /** Codex: the model provider the entry runs on, or the one its config offers (`providers.instances.modelRoute`). */
  modelRoute?(): ModelRouteView
  /** Codex: the entry's model route was changed; every process and token on the old one ends. */
  modelRouteChanged?(): Promise<void>
  /**
   * The instance is being removed: deletes the sign-ins Mousse keeps for it, after stopping
   * everything that used them, and revokes them. It resolves only once nothing in the instance's
   * folder is needed any more; when it throws, the instance is kept so removing it again retries.
   */
  deleteCredentials?(): Promise<void>
  /** Validates an override path beyond "exists and runs" (throws when invalid). */
  validateOverride?(path: string): void
  /** Forget the native session of a thread so its next turn hands history over instead. */
  forgetConversation?(threadId: string): void
  /**
   * The thread was deleted for good (issue #683): forget its native session as `forgetConversation` does, and remove
   * what the agent kept of each of its sessions (`sessionIds`, the ones Mousse recorded for its runs on this instance)
   * in the agent's own session folders, by session id and only inside them (`sessionFiles.ts`). A session another
   * thread names stays. A failure that can clear (a file in use) throws, so the delete tries again. Without it, the
   * gateway only calls `forgetConversation`.
   */
  forgetThread?(threadId: string, sessionIds: readonly string[]): Promise<void>
  /**
   * A turn on this instance is being set up (on `threadId`, when the turn has one): start what its turn will need (a
   * process, a sign-in check) now, while the workspace is prepared. Never waits and never fails; a runtime with
   * nothing to start leaves it out.
   */
  warm?(threadId?: string): void
  /**
   * `/compact`: the runtime's own compaction of the thread's native session, outside a turn. False when no
   * native session holds `history` or the runtime compacted nothing; Mousse then compacts its own copy.
   */
  compactConversation?(request: NativeCompactRequest): Promise<boolean>
  /**
   * Kills the processes serving `ref` (the whole tree). The gateway calls it when a native cancel
   * misses its deadline (`supervise.interruptWithDeadline`); the live turn then ends as interrupted.
   */
  terminate?(ref: ProviderRef): void
  /**
   * What the runtime last learned about itself for this instance (an ACP `initialize`, a
   * `session/new`). The gateway stores it per instance and passes it to `HarnessDriver.caps`.
   */
  runtimeFacts?(): RuntimeFactsReport | undefined
  /**
   * A short start-up check that records fresh facts without opening a model session (ACP:
   * `initialize` only, in a temporary folder, the process tree killed afterwards). Run on Add,
   * Recheck and after install, never on the periodic probe. Throws when the runtime cannot start.
   */
  handshake?(signal: AbortSignal): Promise<void>
  /**
   * A check of the entry finished and found this executable version (absent when it read none), at this fingerprint.
   * Work it starts runs in the background, never on the check's own path (a check of a version it has no record
   * for); `soon` is a check a person asked for (Add, Check again, an install), else the work waits a while.
   * Checks Mousse makes for its own model listings do not report here.
   */
  probed?(installedVersion: string | undefined, info: { fingerprint?: BinaryFingerprint; soon: boolean }): void
  /** A runtime with live processes per thread reports to `host` (null detaches it). */
  setLiveHost?(host: LiveProcessHost | null): void
  /** The turn the thread's live process started itself and is running now, if any. */
  inFlightContinuation?(threadId: string): { id: string; discarded: boolean } | undefined
  /** The thread's live process still holds that turn of its own (any, without `id`). */
  hasContinuation?(threadId: string, id?: string): boolean
  /** Drops the turns of its own the thread's live process holds (only `id`, when given). */
  discardContinuations?(threadId: string, id?: string): void
  /**
   * Ends the runtime (its instance was replaced or removed). A runtime with processes returns a
   * promise that settles once they exited; the gateway deletes a removed instance's files only then
   * (Windows keeps open files locked).
   */
  stop(): void | Promise<void>
}

/** The Move prompt of a retired instance (its card and chats), and the target its errors name. */
export interface RetiredPrompt {
  title: string
  detail: string
  target: string
}

export interface HarnessDriver {
  readonly kind: HarnessDriverKind
  readonly label: string
  /**
   * An incognito chat (`Thread.incognito`) may run on this agent: it keeps the chat's session out of its own storage
   * (`TurnInput.persist`), or what it keeps is removed with the chat (`DriverRuntime.forgetThread`). An agent whose own
   * history Mousse cannot delete session by session leaves it out, and an incognito chat never runs on it
   * (`InstanceSnapshot.incognito`).
   */
  readonly incognito?: true
  /**
   * Every folder a runtime of this driver may have kept for `threadId` as a thread with no project
   * (`ProviderAdapter.standaloneWorkspace`), from the profile home and the instance's state folder alone, whatever its
   * config: the gateway removes them when the thread is deleted for good without building the runtime, so an entry whose
   * config no longer decodes, or whose runtime this build lacks, still loses them (`Harness.releaseStandaloneWorkspaces`).
   */
  standaloneWorkspaces?(paths: { profileHome: string; stateDir: string }, threadId: string): string[]
  /** Executable names searched on PATH; empty for runtimes Mousse hosts itself. */
  readonly binaryNames: readonly string[]
  /** Where the newest published version is known from; none for an agent whose releases Mousse cannot see. */
  readonly latestVersion?: LatestVersionSource
  /**
   * The Homebrew formula or cask of this CLI. A copy Homebrew installed is compared with the version
   * its tap offers (`brew info`), not the npm one, since `brew upgrade` can only reach that.
   */
  readonly brewName?: string
  /**
   * The npm package (owner npm, pnpm or bun) or Homebrew formula (owner brew, named as `brew info`
   * takes it) an executable came from, read from its path, for a CLI published under more than one
   * (OpenCode: `@opencode/cli` and the older `opencode-ai`; `opencode` in homebrew-core and in
   * OpenCode's tap). Such a copy is compared with, and updated within, that package; when this
   * returns undefined, Mousse cannot tell which, so it compares nothing and offers no command.
   */
  packageOf?(path: string, owner: InstallOwner): string | undefined
  /** The driver can run several instances (Add dialog); others have only their built-in one. */
  readonly multiInstance: boolean
  /** Supports a Mousse-owned home (`InstanceConfig.home = private`). */
  readonly privateHome: boolean
  /**
   * Whether an entry with `config` runs in a Mousse-owned home, when that depends on the config
   * (Codex: a managed entry always does, the user's own Codex never). Without it, `privateHome`
   * decides: `allowed` or `forbidden`.
   */
  privateHomeFor?(config: InstanceConfig): PrivateHomeRule
  /**
   * Every instance, built-in ones included, runs with a Mousse-owned home under its state dir,
   * whatever its config says (a runtime Mousse hosts itself and never points at the user's home).
   */
  readonly alwaysPrivateHome?: boolean | ((config: InstanceConfig) => boolean)
  readonly canInstall: boolean
  /** Runs a model the user adds by id (custom models); otherwise only the models it lists. */
  readonly customModels: boolean
  /**
   * How an entry runs a single request with no tools on `model` (a thread title, a draft): its route, or why it
   * cannot now. Read from cached state only, at every admission (`oneShot/admission.ts`). Absent: its runtimes run
   * turns only.
   */
  oneShotRoute?(input: OneShotRouteInput): OneShotRouteDecision
  /**
   * Why the entry's tool control is less than its driver can reach, in words for the user (a launch not yet proven for
   * this version). The card and every refusal of a mode or purpose the entry cannot hold say it.
   */
  toolControlReason?(config: InstanceConfig, installedVersion: string | undefined, instanceId: string): string | undefined
  /**
   * Its caps are proven for one executable (a check per version): every admission stats the executable again, and one that
   * changed since its last check is refused until it is checked again.
   */
  readonly binaryBoundCaps?: boolean
  /** How the driver's instances sign in, for display; per entry when it depends on the entry's config (`methodLabelOf`). */
  readonly methodLabel?: string | ((config: InstanceConfig) => string)
  /**
   * The CLI's own settings file, which Settings → Providers shows and edits (Claude Code's
   * `settings.json`, Codex's `config.toml`). The gateway finds the entry's launch environment and
   * keeps the "also changes your terminal" consent; the driver knows the file and its format.
   */
  readonly settingsFile?: DriverSettingsFile
  /**
   * How the runtime's Mousse MCP calls are tied to the turn that made them (PR 2 §2): `per_call`
   * (every call carries the turn's token), `drained_turn` (the bearer is reused only after a turn
   * proven drained) or `rotate` (a new bearer every turn). A static fact, not a capability: nothing
   * in policy reads it. Every driver whose caps have `mcp: true` declares one (conformance test).
   */
  readonly mcpTurnBinding?: McpTurnBinding
  /** The user's own MCP servers: attached by the runtime itself, or proxied by Mousse (default `native`). */
  readonly userMcp?: 'native' | 'proxy'
  /**
   * The runtime can attach the MCP relay (`mousse-relay`), and who asks the user before a relayed tool
   * runs. `runtime`: the runtime's own permission flow (Claude Code `canUseTool`, an ACP agent's
   * `session/request_permission`); `mousse`: the relay asks through the thread's approval cards.
   * Absent: never attached (pi).
   */
  readonly relay?: { approvals: 'runtime' | 'mousse' }
  /**
   * The runtime hands a Mousse MCP tool result's images to its model, and the models it lists read
   * images (a browser screenshot reaches the model). A custom model's own capabilities win. An ACP
   * agent without it reads images when its `initialize` says so (`promptCapabilities.image`).
   */
  readonly mcpImageResults?: boolean
  /**
   * Its runtimes may keep a copy of their settings in a vendor file (`DriverRuntime.vendorMirror`),
   * reconciled when the gateway starts.
   */
  readonly mirrorsVendorFile?: boolean
  /**
   * The runtime compacts its own session near the model's window and takes only Mousse's compaction
   * on/off, not the Compact context size. Absent: a thread on it compacts at the Compact context size.
   */
  readonly compactsNearWindow?: boolean
  /**
   * Mousse masks a secret's value in the runtime's tool results before the runtime keeps them (Claude Code's
   * `PostToolUse` hook), so its turns may read the thread's secret copies while they run. Absent: the runtime keeps
   * its tools' results as they are, and a turn on it holds the copies off until it settles.
   */
  readonly masksToolResults?: boolean
  /**
   * What turns the agent's own telemetry off, as its vendor documents it: variables, and arguments
   * for the processes that take launch arguments. Set last, over the entry's own launch settings, on
   * every process Mousse starts for an entry whose telemetry is `off` (Settings → Providers). Absent:
   * the agent documents no switch, and Mousse sets nothing. Never a change to the agent's files.
   */
  telemetryOff?(config: InstanceConfig): TelemetryLaunch
  /** The vendor's page on what the agent collects and how to turn it off. */
  readonly telemetryDocs?: string
  /**
   * Mousse holds the sign-in of every instance (its own sign-in flow and saved session), whatever
   * executable runs: a sign-out revokes it, and only a sign-in in Mousse restores it.
   */
  readonly ownsSignIn?: boolean
  /**
   * The agent signs in once per computer, whatever executable runs (OpenCode's XDG folders): Mousse
   * never owns the sign-in, not even of its own managed copy. A sign-out in Mousse leaves it alone,
   * and signing in again only clears Mousse's flag.
   */
  readonly sharedSignIn?: boolean
  /**
   * The fixed id an added entry gets from its add input (`pi`: `pi:<provider>`), or a thrown
   * `unsupported` for an input it cannot add. With it, ids are unique per entry, not per driver
   * (`multiInstance` is not consulted), and adding an existing entry returns it unchanged.
   */
  instanceIdFor?(patch: InstanceConfigPatch): string
  /**
   * Removing an entry also signs it out (`runtime.signOut`): the credential Mousse holds for it is
   * deleted, as the old Remove did. Never set for an agent on the user's own sign-in.
   */
  readonly removeSignsOut?: boolean
  /**
   * Checks and saves the environment's cloud credentials for the entry `patch` would add, before it
   * is added (`AddInstanceInput.signIn: 'ambient'`), so a failed check leaves nothing behind.
   */
  verifyAmbient?(patch: InstanceConfigPatch): Promise<{ success: boolean; error?: string }>
  /** What the driver offers in Add provider (`providers.catalog.addOptions`), without `added`. */
  addOptions?(): DriverAddOption[]
  /**
   * Lenient decoder of an instance's stored `config`: unknown or malformed fields fall back.
   */
  decodeConfig(raw: Record<string, unknown> | undefined, instanceId?: string): InstanceConfig
  /**
   * Once when the gateway starts, before any runtime is built: the driver's own migration of what
   * it keeps for its instances (their stored configs as read).
   */
  upgrade?(input: { profileHome: string; instances: Array<{ instanceId: string; config: Record<string, unknown> | undefined }> }): void
  /**
   * The Move prompt of an instance a Mousse update retired (`pi`: `drivers/pi/retired.ts`), else
   * undefined. A retired instance keeps its record and sign-in, runs nothing, and moves on.
   */
  retired?(instanceId: string): RetiredPrompt | undefined
  /**
   * A kind Mousse no longer runs, and the name of what replaced it (`grok`: Grok Build; `REPLACED_DRIVER_KINDS`). Its
   * entries read as turned off and cannot be turned on; each keeps its record and stored sign-in, runs and checks
   * nothing, and lists no models. Unlike a retired entry it has no Move: a chat on it picks another provider.
   */
  readonly replacedBy?: string
  /**
   * Capabilities for an instance at an installed version. `facts` (when the runtime reported them)
   * refine what a preset cannot know statically: fork, models.
   */
  /** `instanceId`: the entry, for caps that depend on what was read for it (a locked entry's policy). */
  caps(config: InstanceConfig, installedVersion?: string, facts?: RuntimeFacts, instanceId?: string): HarnessCaps
  /**
   * Arguments that make the executable print its version; `null` when it has no such flag (the
   * probe then skips the version check and the handshake decides whether it runs). Default
   * `['--version']`.
   */
  versionArgs?(config: InstanceConfig): string[] | null
  /**
   * The runtime's own names for a neutral built-in tool (PR 6 §2), for an exact allowlist: several
   * when the runtime splits it (`search` is Claude Code's `Glob` and `Grep`). Empty, or absent on
   * the driver, when the runtime has no such tool: a policy that names it is refused.
   */
  nativeToolNames?(neutral: NeutralTool, config: InstanceConfig): readonly string[]
  /**
   * The runtime holds every built-in call of a bot turn to the turn's bot authority
   * (`AdapterHost.bot`) before it runs, so a bot policy's approvals are answered by the host
   * (`approve: 'host'`) and never reach a person. Absent: such a policy is refused.
   */
  botAuthority?(config: InstanceConfig, instanceId?: string): boolean
  /**
   * The runtime holds a bot turn through its approvals (`toolControl: 'approval_only'`): the turn
   * runs in its asking mode, and every approval it raises is answered by the bot's authority, never
   * a person (Claude Code's grant gate, Codex's approval requests). What it runs without asking is
   * not checked. Absent or false: a bot policy there needs `exact` tool control.
   */
  botApprovals?(config: InstanceConfig): boolean
  /**
   * The granted neutral tools a bot turn on the entry would not be offered now (a locked Claude entry withholds `shell`
   * where its sandbox can't run), read with the installed version. Absent or empty: every granted tool is offered.
   */
  botWithheldTools?(config: InstanceConfig, installedVersion?: string, instanceId?: string): readonly NeutralTool[]
  /**
   * How the runtime runs a bot's commands in a sandbox on this computer (docs/plans/bot-sandbox-setting.md): the adapter
   * the bot sandbox resolver probes and reads (`BotSandboxResolver`). `env`: the entry's environment, whose PATH is the
   * command's own. Absent: the runtime has no command sandbox here, so a bot's commands are unavailable while its
   * sandbox is on.
   */
  botSandbox?(config: InstanceConfig, env: InstanceEnv, instanceId?: string): BotSandboxSupport
  /**
   * Reads again, now, what the entry's caps and `botAuthority` depend on beyond its config (a
   * locked Claude entry's organisation policy). The gateway calls it before every bot check point:
   * approval, dispatch and turn admission.
   */
  readPolicyFacts?(config: InstanceConfig, instanceId: string): Promise<void>
  create(context: DriverContext): DriverRuntime
  /**
   * The command that updates a binary installed by `owner`, when there is one. `pkg`: the package
   * or formula the copy came from (`packageOf`), for a driver that reads it. `path`: the executable
   * (a Homebrew cask and formula of one name update differently).
   */
  updateCommand?(owner: InstallOwner, pkg?: string, path?: string): string | undefined
  /**
   * The command that installs `version` (an earlier one that worked: "Go back to") for a binary installed by
   * `owner`, when there is one; arguments as for `updateCommand`. Mousse runs it the way it runs an update.
   * `version` is always a plain version number (`installableVersion`).
   */
  installVersionCommand?(owner: InstallOwner, version: string, pkg?: string, path?: string): string | undefined
  /**
   * Variables the owner's update command needs over the entry's own environment: `codex update`
   * updates the install under the CODEX_HOME it reads, which is not a private home's.
   */
  updateEnv?(owner: InstallOwner, path: string): Record<string, string> | undefined
}

/** A version a command may name: digits and dots, with an optional pre-release or build part (`2.1.3`, `0.5.0-beta.1`). */
export function installableVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)
}

/**
 * The JavaScript package managers' command that installs `pkg` at exactly `version` globally, for
 * `HarnessDriver.installVersionCommand`; undefined for any other owner or a version no command should name.
 */
export function packageVersionCommand(owner: InstallOwner, pkg: string | undefined, version: string): string | undefined {
  if (!pkg || !installableVersion(version)) return undefined
  const spec = `${pkg}@${version}`
  switch (owner) {
    case 'npm':
      return `npm install -g ${spec}`
    case 'pnpm':
      return `pnpm add -g ${spec}`
    case 'yarn':
      return `yarn global add ${spec}`
    case 'bun':
      return `bun add -g ${spec}`
    case 'volta':
      return `volta install ${spec}`
    default:
      return undefined
  }
}

/** The owners whose copies come from a package or formula (`HarnessDriver.packageOf`). */
export function isPackageOwner(owner: InstallOwner | undefined): boolean {
  return owner === 'npm' || owner === 'pnpm' || owner === 'bun' || owner === 'brew'
}

/** The private-home rule of an entry with `config` (see `HarnessDriver.privateHomeFor`). */
export function privateHomeRule(driver: Pick<HarnessDriver, 'privateHome' | 'privateHomeFor'>, config: InstanceConfig): PrivateHomeRule {
  return driver.privateHomeFor?.(config) ?? (driver.privateHome ? 'allowed' : 'forbidden')
}

/** Shared lenient decoder for the fields every driver understands. */
export function decodeInstanceConfig(raw: Record<string, unknown> | undefined, options: { privateHome: boolean }): InstanceConfig {
  const config: InstanceConfig = { home: 'default' }
  if (!raw) return config
  if (typeof raw.displayName === 'string' && raw.displayName.trim()) config.displayName = raw.displayName.trim().slice(0, 80)
  if (options.privateHome && raw.home === 'private') config.home = 'private'
  if (typeof raw.loginMethod === 'string' && raw.loginMethod) config.loginMethod = raw.loginMethod
  if (typeof raw.movedTo === 'string' && raw.movedTo) config.movedTo = raw.movedTo
  if (typeof raw.binaryPath === 'string' && raw.binaryPath.trim()) config.binaryPath = raw.binaryPath.trim()
  if (Array.isArray(raw.args)) config.args = raw.args.filter((arg): arg is string => typeof arg === 'string')
  if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
    const env = Object.fromEntries(Object.entries(raw.env as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    if (Object.keys(env).length) config.env = env
  }
  if (raw.signedOutInMousse === true) config.signedOutInMousse = true
  if (raw.telemetry === 'off' || raw.telemetry === 'agent_setting') config.telemetry = raw.telemetry
  if (typeof raw.promptCacheHour === 'boolean') config.promptCacheHour = raw.promptCacheHour
  // Only an entry with a home of its own can be locked: the user's own setup is never.
  if (raw.profile === 'locked' && config.home === 'private') config.profile = 'locked'
  return config
}

/** Compares dotted versions numerically (`1.10.0` > `1.9.3`); a pre-release counts as its release. */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string) => value.split('-')[0].split('.').map((part) => Number.parseInt(part, 10) || 0)
  const left = parts(a)
  const right = parts(b)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Folders a CLI's own installer writes, whose CLI updates itself (`claude update`, `codex update`,
 * `agy update`): the shared `~/.local` folders, Codex's standalone packages and its Windows folder,
 * and Google's Windows folder for `agy`. Lowercase, with forward slashes.
 */
const STANDALONE_FOLDERS = [
  '/.local/bin/', '/.local/share/', '/.opencode/bin/',
  '/.codex/packages/standalone/', '/appdata/local/programs/openai/codex/',
  '/appdata/local/agy/'
]

/** Any of `folders` in `normalized` (lowercase, forward slashes). */
function under(normalized: string, folders: string[]): boolean {
  return folders.some((folder) => normalized.includes(folder))
}

/**
 * The install owner a binary path proves, from where package managers put their executables. The
 * order matters: a manager that installs npm packages itself (mise, Volta, Yarn) is checked before
 * npm's own folders, npm's global folder before Homebrew's (npm run by Homebrew's Node is npm's),
 * and every package manager before the shared folders an installer writes.
 */
export function installOwner(path: string | undefined, source: 'path' | 'managed' | 'override' | 'bundled'): InstallOwner {
  if (source === 'managed') return 'managed'
  if (!path) return 'unknown'
  const normalized = path.replace(/\\/g, '/').toLowerCase()
  if (under(normalized, ['/nix/store/', '/.nix-profile/', '/nix/var/nix/profiles/'])) return 'nix'
  // npm's global folder under a Node that mise installed is npm's.
  if (under(normalized, ['/mise/installs/', '/mise/shims/']) && !under(normalized, ['/mise/installs/node/', '/mise/installs/nodejs/'])) return 'mise'
  if (under(normalized, ['/.volta/', '/appdata/local/volta/'])) return 'volta'
  if (under(normalized, ['/yarn/global/', '/yarn/data/global/', '/yarn/bin/', '/.yarn/bin/'])) return 'yarn'
  const cellar = under(normalized, ['/cellar/', '/caskroom/'])
  if (normalized.includes('/lib/node_modules/') && !cellar) return 'npm'
  if (cellar || under(normalized, ['/homebrew/', '/linuxbrew/'])) return 'brew'
  if (normalized.includes('/pnpm/')) return 'pnpm'
  if (normalized.includes('/.bun/')) return 'bun'
  // Scoop's own shims and apps; an npm package under Scoop's Node is npm's.
  if (normalized.includes('/scoop/shims/') || (normalized.includes('/scoop/apps/') && !normalized.includes('/node_modules/') && !normalized.endsWith('.cmd'))) return 'scoop'
  if (normalized.includes('/chocolatey/')) return 'choco'
  if (normalized.includes('/node_modules/') || normalized.includes('/npm/') || normalized.endsWith('.cmd')) return 'npm'
  if (normalized.includes('/winget/')) return 'winget'
  if (under(normalized, STANDALONE_FOLDERS)) return 'standalone'
  return 'unknown'
}

/** The executable a link leads to, when it can be read. */
/** How an entry signs in, for display: the driver's label, for that entry's config when it depends on it. */
export function methodLabelOf(driver: Pick<HarnessDriver, 'methodLabel'>, config: InstanceConfig | undefined): string | undefined {
  if (typeof driver.methodLabel !== 'function') return driver.methodLabel
  return config ? driver.methodLabel(config) : undefined
}

export function realPathOf(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/**
 * The install owner of the executable a link on PATH leads to, else of the link itself.
 * `/usr/local/bin/codex` is npm's when it links into `lib/node_modules`; `/opt/homebrew/bin/claude`
 * is Homebrew's cask; `~/.local/bin/claude` is the native installer's. A version manager's shim
 * (mise, Volta, Scoop) is that manager's, though it links to the manager's own program, which
 * Homebrew or an installer may own.
 */
export function installOwnerOf(
  path: string | undefined,
  source: 'path' | 'managed' | 'override' | 'bundled',
  realpath: (path: string) => string | undefined = realPathOf
): InstallOwner {
  if (source === 'managed' || !path) return installOwner(path, source)
  const own = installOwner(path, source)
  if (own === 'mise' || own === 'volta' || own === 'scoop') return own
  const target = realpath(path)
  const owner = target && target !== path ? installOwner(target, source) : 'unknown'
  return owner !== 'unknown' ? owner : installOwner(path, source)
}

/** The folder a package manager writes when it updates the executable at `target`. */
function installRoot(target: string): string {
  const parts = target.split(/[\\/]/)
  for (const marker of ['node_modules', 'Cellar', 'Caskroom']) {
    const at = parts.indexOf(marker)
    if (at > 0) return parts.slice(0, at + 1).join('/') || '/'
  }
  return dirname(target)
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Windows folders only an administrator writes: a machine-wide WinGet, Chocolatey or global Scoop install. */
const WINDOWS_ADMIN_FOLDERS = ['/program files/', '/program files (x86)/', '/programdata/']

/**
 * Updating the executable needs rights this user lacks: the folder of the link on PATH or the
 * package manager's folder is not writable (an npm prefix owned by root). Mousse never runs sudo;
 * such an update is shown to run by hand. Windows folder rights cannot be read this way, so there
 * an install under Program Files or ProgramData (and any Chocolatey install) counts as one.
 */
export function updateNeedsElevation(
  path: string | undefined,
  owner: InstallOwner | undefined,
  options: { platform?: NodeJS.Platform; realpath?: (path: string) => string | undefined; canWrite?: (path: string) => boolean } = {}
): boolean {
  if (!path || !owner || owner === 'managed' || owner === 'unknown') return false
  const target = (options.realpath ?? realPathOf)(path) ?? path
  if ((options.platform ?? process.platform) === 'win32') {
    if (owner === 'choco') return true
    // Where the files really are: nvm-windows links `C:\Program Files\nodejs` to the user's own folder.
    return under(target.replace(/\\/g, '/').toLowerCase(), WINDOWS_ADMIN_FOLDERS)
  }
  const canWrite = options.canWrite ?? writable
  return !canWrite(dirname(path)) || !canWrite(installRoot(target))
}

/** A driver's Add option (`HarnessDriver.addOptions`); the gateway adds whether it is added already. */
export interface DriverAddOption {
  id: string
  label: string
  description?: string
  methods: AddOptionMethod[]
  guidedKey?: true
  ambientInfo?: { label: string; instructions: string[] }
  /** The add input's config (`instances.add({driver, config})`). */
  config: InstanceConfigPatch
  hasSavedKey: boolean
  /** Mousse runs this provider as that agent (`FOLDED_INTO_AGENT`): Add provider offers the agent instead. */
  runsAs?: HarnessDriverKind
}
